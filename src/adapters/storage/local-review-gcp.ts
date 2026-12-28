import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { makePlanReport, type PlanReport } from '../../domain/plan/plan-report.js';
import { extractPlanReviewFacts } from '../../domain/plan/plan-review-facts.js';
import type { EngineConfiguration } from '../../domain/ports/infrastructure-engine.port.js';
import { matchingReviewEngineFiles } from './local-review-engine.js';
import { configurationDigest } from '../engine/opentofu/workspace.js';
import { setupAccess, setupReport, setupReportChecksum } from './gcp-setup-report.js';
import { files, nativeId, unreadableReview, reviewRecord, reviewJson, subdirectories, type NativeReviewArtifact } from './local-review-files.js';
import { reviewDigest, setupDataDigest, type readReviewHistory } from './review-authorization.js';

type ReviewHistory = ReturnType<typeof readReviewHistory>;
type Scope = {projectId:string; gcpProjectId:string};
type SavedSetup = Parameters<typeof setupReport>[1] & {
  intent:string; baseline:string; reviewContributionId?:string; requiresPlanId?:boolean; manifest:unknown;
  planned:{ok:boolean; actions:unknown[]; blockers:string[]; segment:{id:string; engine:string; planDigest:string; configurationDigest:string}};
  configuration:EngineConfiguration;
};

function reportArtifact(report: PlanReport, status: string): NativeReviewArtifact {
  return {id:report.planId,planId:report.planId,kind:'plan',title:report.scope,project:report.project,
    createdAt:report.createdAt,status,details:[],aliases:[],report};
}

function originalPreview(raw: Record<string,unknown> | undefined, intent: string): SavedSetup | undefined {
  const planned = reviewRecord(raw?.planned);
  if (raw?.intent !== intent || typeof raw.planId !== 'string' || !raw.planId.startsWith('setup-') || !nativeId.test(raw.planId)
    || typeof raw.baseline !== 'string' || !Array.isArray(planned.actions) || !Array.isArray(planned.blockers)
    || !reviewRecord(raw.configuration).files || !reviewRecord(raw.manifest).contributions) return;
  return raw as unknown as SavedSetup;
}

// Old plans did not name the contribution being previewed. Match the CI grant's
// exact saved intent, since other setup plans may retain an existing CI contribution.
function undisclosedCiRelease(saved: SavedSetup, gcpProjectId: string): boolean {
  if (Array.isArray(saved.ciReleaseAccess) && saved.ciReleaseAccess.length) return false;
  if (saved.reviewContributionId) return saved.reviewContributionId === 'ci-release';
  const configuration = reviewRecord(reviewRecord(saved.manifest).contributions)['ci-release'];
  return Boolean(configuration && saved.intent === setupDataDigest({
    gcpProjectId, contribution: { id: 'ci-release', configuration }, authenticationScope: 'google-project-admin',
    destroy: [], imports: [], existing: [],
  }));
}

function currentSetup(directory: string, saved: SavedSetup): boolean {
  const segment = saved.planned.segment;
  if (!saved.planned.ok || segment?.engine !== 'opentofu' || segment.id !== 'opentofu:'+saved.planId
    || segment.configurationDigest !== configurationDigest(saved.configuration)) return false;
  const manifest = path.join(path.dirname(directory),'setup-manifest.json');
  const existing = fs.lstatSync(manifest,{throwIfNoEntry:false}) ? reviewJson(manifest) : {contributions:{}};
  if (!existing) return false;
  const baseline = setupDataDigest(existing);
  if (saved.baseline !== baseline && !(saved.requiresPlanId && saved.baseline === 'project-recovery-v1:'+baseline)) return false;
  return matchingReviewEngineFiles(directory,saved.planId,segment);
}

/** Older bootstrap previews did not describe the distinct deployment-key operation. */
function bootstrapNeedsDisclosure(saved: SavedSetup, report: PlanReport): boolean {
  if (report.bootstrapConnection || saved.setupPurpose) return false;
  if (saved.reviewContributionId) return saved.reviewContributionId === 'bootstrap';
  if (saved.requiresPlanId) return true;
  const contributions = reviewRecord(reviewRecord(saved.manifest).contributions);
  if (!Object.hasOwn(contributions,'bootstrap')) return false;
  const resources = reviewRecord(reviewRecord(contributions.bootstrap).resources);
  return Object.keys(contributions).length === 1 || report.actions.some(action =>
    action.type !== 'noop' && action.addresses.some(address => Object.hasOwn(resources,address)));
}

function historicalSetupReport(scope: Scope, value: PlanReport): PlanReport {
  const connection = reviewRecord(value.bootstrapConnection);
  return makePlanReport({
    planId:value.planId, project:value.project, scope:'Google Cloud project setup', target:scope.gcpProjectId,
    cloudTarget:{provider:'gcp',projectId:scope.gcpProjectId}, approval:'whole-plan',
    createdAt:typeof value.createdAt === 'string' ? value.createdAt : undefined,
    setupPurpose:value.setupPurpose, warnings:value.warnings, blocked:value.blocked, bootstrapCapabilityAccess:value.bootstrapCapabilityAccess, ciReleaseAccess:value.ciReleaseAccess, runtimeObservationAccess:value.runtimeObservationAccess,
    billingAccount:typeof value.billingAccount === 'string' && /^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/.test(value.billingAccount) ? value.billingAccount : undefined,
    bootstrapConnection:typeof connection.scope === 'string' && typeof connection.deploymentAccount === 'string'
      ? {scope:connection.scope,deploymentAccount:connection.deploymentAccount} : undefined,
    actions:value.actions.map(action => ({
      id:action.id,type:action.type,verified:action.verified,reason:action.reason,billable:action.billable,dataBearing:action.dataBearing,
      resource:{kind:action.kind,name:action.name,provider:action.provider}, dependsOn:action.dependsOn,
      diff:action.fields?.map(field => ({field})),metadata:{engineSegment:{addresses:action.addresses}},
    })),
  });
}

function setupReviews(directory: string, scope: Scope, history: ReviewHistory, wanted?: string): NativeReviewArtifact[] {
  const entries = files(directory).filter(entry => entry.isFile());
  const previews = new Map<string,SavedSetup>();
  for (const entry of entries) {
    const intent = /^setup-([a-f0-9]{64})\.json$/.exec(entry.name)?.[1];
    if (!intent) continue;
    const saved = originalPreview(reviewJson(path.join(directory,entry.name)),intent);
    if (saved && (!wanted || saved.planId === wanted)) previews.set(saved.planId,saved);
  }
  const reportIds = entries.filter(entry => entry.name.endsWith('.report.json')).map(entry => entry.name.slice(0,-12))
    .filter(id => nativeId.test(id) && id.startsWith('setup-') && (!wanted || wanted === id));
  const result: NativeReviewArtifact[] = [];
  for (const id of new Set([...previews.keys(), ...reportIds])) {
    try {
      const saved = previews.get(id);
      const reportFile = path.join(directory,id+'.report.json');
      const snapshot = reviewJson(reportFile);
      if (!snapshot && fs.lstatSync(reportFile,{throwIfNoEntry:false})) {
        result.push(unreadableReview(id));
        continue;
      }
      const original = saved && setupReport(scope,saved);
      const nativeDigest = saved && reviewDigest('setup',scope.projectId,scope.gcpProjectId,id,saved);
      const record = history.setups.find(row => row.projectId === scope.projectId && row.targetId === scope.gcpProjectId && row.planId === id
        && (!saved || row.digest === nativeDigest));
      let approvedArchiveDigest: string | undefined;
      let report = original;
      if (snapshot) {
        const value = snapshot.report as PlanReport | undefined;
        if (snapshot.projectId !== scope.projectId || value?.planId !== id || value.target !== scope.gcpProjectId ||
            typeof value.project !== 'string' || snapshot.checksum !== setupReportChecksum(scope.projectId,value) || !Array.isArray(value.actions) || !Array.isArray(value.blocked)) continue;
        if (original && !isDeepStrictEqual(original,value)) {
          result.push(unreadableReview(id));
          continue;
        }
        if (!original) {
          // An archived snapshot can reproduce the exact display a person previously approved.
          // Older approvals need an execution record identifying the owner and target.
          const displayDigest = setupDataDigest(value);
          const approval = history.approvals.find(row => row.planId === id && (record
            ? row.digest === record.digest
            : row.ownerId === scope.projectId && row.displayDigest === displayDigest));
          if (approval && (approval.displayDigest !== displayDigest || (approval.ownerId && approval.ownerId !== scope.projectId))) {
            result.push(unreadableReview(id));
            continue;
          }
          approvedArchiveDigest = approval?.digest;
          report = approvedArchiveDigest ? value : historicalSetupReport(scope,value);
        }
      }
      if (!report) continue;
      const item = reportArtifact(report,'Historical plan');
      if (saved && saved.planned.segment?.configurationDigest === configurationDigest(saved.configuration)) {
        item.setupAccess = setupAccess(report, saved.configuration);
      }
      if (saved) item.reviewFacts = extractPlanReviewFacts(saved.planned.actions);
      item.ownerId = scope.projectId;
      item.originalDigest = nativeDigest ?? record?.digest ?? approvedArchiveDigest;
      item.archivedSetup = !saved && !record;
      if (record) {
        item.previouslyApproved = true;
        item.status = {running:'Running',applied:'Applied',failed:'Failed'}[record.status];
        item.details.push('Approved for this project setup. Last recorded update '+record.updatedAt+'.');
      } else if (saved && original && currentSetup(directory,saved) &&
          !report.blocked.length && (report.bootstrapConnection || report.setupPurpose === 'google-project-rename' || report.actions.some(a => a.type !== 'noop')) && report.actions.every(a => a.verified || a.type === 'noop')) {
        item.status = 'Awaiting approval';
        item.approval = {digest:item.originalDigest!};
      } else item.details.push('This saved setup has no confirmed execution outcome in the local journal.');
      if (report.bootstrapCapabilityAccess) item.details.push(...report.bootstrapCapabilityAccess);
      if (report.runtimeObservationAccess) item.details.push(...report.runtimeObservationAccess);
      if (report.ciReleaseAccess) item.details.push(...report.ciReleaseAccess);
      if (item.approval && saved && undisclosedCiRelease(saved,scope.gcpProjectId)) {
        delete item.approval;
        item.status = 'Review only';
        item.details.push('Preview GitHub release access again to review the exact workflows, branches, environments and triggers.');
      }
      const connection = reviewRecord(reviewRecord(report).bootstrapConnection);
      if (typeof connection.deploymentAccount === 'string' && typeof connection.scope === 'string') {
        item.details.push('Approval also lets Hypervibe reuse the deployment key for '+connection.deploymentAccount
          +' or create one, verify it with Cloud Run and Cloud SQL, and save the connections encrypted on this computer for '+connection.scope+'.');
      }
      if (item.approval && saved && bootstrapNeedsDisclosure(saved,report)) {
        delete item.approval;
        item.status = 'Review only';
        item.details.push('Preview project setup again to review and approve the deployment key and its connection scope.');
      }
      result.push(item);
    } catch { result.push(unreadableReview(id)); }
  }
  return result;
}

export function gcpReviewPlans(root: string, history: ReviewHistory, wanted?: string): NativeReviewArtifact[] {
  if (wanted && !wanted.startsWith('setup-')) return [];
  const result: NativeReviewArtifact[] = [];
  const engine = path.join(root,'engine');
  for (const gcp of subdirectories(engine,/^(gcp|google-recaptcha)$/)) {
    for (const project of subdirectories(gcp,/^[a-z0-9_-]{1,128}$/i)) {
      for (const target of subdirectories(project,/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/)) {
        const shared = path.join(target,'project-shared');
        const directory = path.join(shared,'plans');
        if (!fs.lstatSync(shared,{throwIfNoEntry:false})?.isDirectory() || !fs.lstatSync(directory,{throwIfNoEntry:false})?.isDirectory()) continue;
        const scope = {projectId:path.basename(project),gcpProjectId:path.basename(target)};
        result.push(...setupReviews(directory,scope,history,wanted));
      }
    }
  }
  return result;
}
