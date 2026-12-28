import { describe, expect, it } from 'vitest';
import { setupReportChecksum } from '../../../adapters/storage/gcp-setup-report.js';
import { setupDataDigest } from '../../../adapters/storage/review-authorization.js';
import { renderPlanNotices, renderPlanReportHtml } from '../../../presentation/plan-report-html.js';
import { reviewDetail } from '../../../presentation/local-review.js';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import { planRunDocumentSchema } from '../converge.executor.js';
import { gcpInfrastructureNotes } from '../gcp-infrastructure-notes.js';
import {
  ciRollbackNotice,
  costNotice,
  extractPlanReviewNotices,
  fileOwnershipNotice,
  gcpNextPrerequisiteNotice,
  gcpReleaseStepNotice,
  nextStepNotice,
  noServicesDeclaredNotice,
  partialObservationNotice,
  sharedEnvFallbackNotice,
  stagedBackgroundNotice,
  stagedPlanNotice,
  suppressNotice,
  technicalNotice,
  type PlanNotice,
} from '../plan-notices.js';
import { makePlanReport } from '../plan-report.js';
import { extractPlanReviewFacts, hydratePlanReport } from '../plan-review-facts.js';
import { runtimeMonitoringCoverageNotice } from '../runtime-monitoring-coverage.js';

describe('structured plan notices contract', () => {
  it('hydrates typed notices without mutating persisted PlanReport digests and routes sections without regex heuristics', () => {
    const notices: PlanNotice[] = [
      suppressNotice('Agent-only prompt hidden from approval'),
      costNotice('Custom raw cost warning', '1 vCPU, 3.75 GB, about US$50 a month plus storage.'),
      gcpReleaseStepNotice(),
      gcpNextPrerequisiteNotice('database'),
      technicalNotice('Internal planner note without working-note prefix', 'Folded technical summary.'),
      nextStepNotice('Raw next step mentioning billing', 'A follow-up step that mentions billing words only.', false),
    ];
    const warnings = notices.map(entry => entry.text);
    const report = makePlanReport({
      planId: 'plan-notices-1',
      project: 'Example',
      environment: 'staging',
      scope: 'infrastructure-engine',
      actions: [{
        id: 'service:web',
        type: 'create',
        verified: true,
        resource: { kind: 'service', name: 'web', provider: 'gcp' },
      }],
      warnings,
    });
    const serializedBefore = JSON.stringify(report);
    const digestBefore = setupDataDigest(report);
    const checksumBefore = setupReportChecksum('project-1', report);

    const extracted = extractPlanReviewNotices({ reviewNotices: notices }, report);
    expect(extracted).toHaveLength(notices.length);
    const hydrated = hydratePlanReport(report, { reviewNotices: extracted });

    expect(JSON.stringify(report)).toBe(serializedBefore);
    expect(setupDataDigest(report)).toBe(digestBefore);
    expect(setupReportChecksum('project-1', report)).toBe(checksumBefore);

    const rendered = renderPlanNotices(hydrated);
    expect(rendered.decision).not.toContain('Agent-only prompt hidden from approval');
    expect(rendered.decision).toContain('Database cost and protection');
    expect(rendered.decision).toContain('1 vCPU, 3.75 GB');
    // Explicit affectsCost: false keeps the next step in followUp even though its wording contains "billing".
    expect(rendered.decision).not.toContain('What happens next');
    expect(rendered.followUp).toContain('A follow-up step that mentions billing words only.');
    expect(rendered.followUp).toContain('Folded technical summary.');
    expect(rendered.followUp).toContain('connect your app to the database');

    // Explicit affectsCost: true moves "What happens next" into decision even without "cost/charge/bill" keywords.
    const paidNext = nextStepNotice('Follow-up paid step', 'Provision the second tier immediately afterward.', true);
    const paidReport = makePlanReport({
      planId: 'plan-notices-2',
      project: 'Example',
      scope: 'full',
      actions: [{ id: 'service:web', type: 'create', verified: true, resource: { kind: 'service', name: 'web', provider: 'railway' } }],
      warnings: [paidNext.text],
    });
    const paidHydrated = hydratePlanReport(paidReport, { reviewNotices: extractPlanReviewNotices({ reviewNotices: [paidNext] }, paidReport) });
    const paidRendered = renderPlanNotices(paidHydrated);
    expect(paidRendered.decision).toContain('What happens next');
    expect(paidRendered.decision).toContain('Provision the second tier immediately afterward.');
    expect(paidRendered.followUp).not.toContain('Provision the second tier immediately afterward.');
  });

  it('fails closed when a warning string is qualified or altered beyond its exact structured notice', () => {
    const baseCost = costNotice(
      'Database: shared CPU, 0.6 GB, about US$10 a month plus storage.',
      'shared CPU, 0.6 GB, about US$10 a month plus storage.',
    );
    const qualified = `${baseCost.text} Backup verification failed.`;
    const report = makePlanReport({
      planId: 'plan-qualified',
      project: 'Example',
      scope: 'infrastructure-engine',
      actions: [{ id: 'service:web', type: 'create', verified: true, resource: { kind: 'service', name: 'web', provider: 'gcp' } }],
      warnings: [gcpInfrastructureNotes.release, qualified],
    });
    const extracted = extractPlanReviewNotices({ reviewNotices: [gcpReleaseStepNotice(), baseCost] }, report);
    const hydrated = hydratePlanReport(report, { reviewNotices: extracted });
    const rendered = renderPlanNotices(hydrated);
    expect(rendered.decision).toContain('Check before you approve');
    expect(rendered.decision).toContain(qualified);
    expect(rendered.decision).not.toContain('Database cost and protection');
  });

  it('folds staged-background and partial-observation notices only when a staged-plan notice is present', () => {
    const staged = stagedPlanNotice({
      environmentName: 'staging',
      inThisPlan: [],
      later: [{ id: 'service:web', type: 'create', verified: true, reason: 'Create web', resource: { kind: 'service', name: 'web', provider: 'railway' } }],
      laterSecretInputs: ['API_KEY'],
    })!;
    const bg = stagedBackgroundNotice('Expected not-yet-created lookup message');
    const partial = partialObservationNotice();

    const stagedReport = makePlanReport({
      planId: 'plan-staged',
      project: 'Example',
      environment: 'staging',
      scope: 'hosting-bindings',
      actions: [{ id: 'environment:staging', type: 'create', verified: true, resource: { kind: 'environment', name: 'staging', provider: 'railway' } }],
      warnings: [staged.text, bg.text, partial.text],
    });
    const stagedHydrated = hydratePlanReport(stagedReport, {
      reviewNotices: extractPlanReviewNotices({ reviewNotices: [staged, bg, partial] }, stagedReport),
    });
    const stagedRendered = renderPlanNotices(stagedHydrated);
    expect(stagedRendered.decision).toBe('');
    expect(stagedRendered.followUp).toContain('Not checked yet, because this is the first step');
    expect(stagedRendered.followUp).toContain(bg.text);
    expect(stagedRendered.followUp).toContain(partial.text);

    // Without staged-plan, both notices stay visible in decision warnings.
    const fullReport = makePlanReport({
      planId: 'plan-full',
      project: 'Example',
      environment: 'staging',
      scope: 'full',
      actions: [{ id: 'service:web', type: 'create', verified: true, resource: { kind: 'service', name: 'web', provider: 'railway' } }],
      warnings: [bg.text, partial.text],
    });
    const fullHydrated = hydratePlanReport(fullReport, {
      reviewNotices: extractPlanReviewNotices({ reviewNotices: [bg, partial] }, fullReport),
    });
    const fullRendered = renderPlanNotices(fullHydrated);
    expect(fullRendered.decision).toContain('Check before you approve');
    expect(fullRendered.decision).toContain(bg.text);
    expect(fullRendered.decision).toContain('could only check part of this environment');
  });

  it('renders typed decision warnings and structured rollback restart state without regex parsing', () => {
    const rollbackAction = {
      id: 'ci:github-actions:prod:rollback',
      type: 'update' as const,
      verified: true,
      resource: { kind: 'ci', name: 'deploy-branch:prod', provider: 'github' },
      reason: 'Custom restart wording without legacy prefix',
      metadata: { operation: 'githubActionsRollback', selection: 'current', targetSha: '1234567890abcdef1234567890abcdef12345678' },
    };
    const notices: PlanNotice[] = [
      ciRollbackNotice(),
      sharedEnvFallbackNotice(['API_KEY'], 'prod', '.env.prod'),
      noServicesDeclaredNotice(),
      fileOwnershipNotice('.github/workflows/hypervibe-deploy.yml'),
    ];
    const report = makePlanReport({
      planId: 'plan-decision',
      project: 'Example',
      environment: 'prod',
      scope: 'full',
      actions: [rollbackAction],
      warnings: notices.map(entry => entry.text),
    });
    const hydrated = hydratePlanReport(report, {
      reviewFacts: extractPlanReviewFacts([rollbackAction]),
      reviewNotices: extractPlanReviewNotices({ reviewNotices: notices }, report),
    });
    const html = reviewDetail({
      id: report.planId,
      kind: 'plan',
      title: 'Deployment plan',
      project: report.project,
      report,
      reviewFacts: extractPlanReviewFacts([rollbackAction]),
      reviewNotices: extractPlanReviewNotices({ reviewNotices: notices }, report),
      details: [],
      aliases: [],
      status: 'Awaiting approval',
      approval: { digest: 'd'.repeat(64) },
    }, '/v/', '/v/r/plan-decision', [], 'csrf');

    expect(html).toContain('This restarts the current release.');
    expect(html).toContain('“prod” will use the shared setting for API_KEY.');
    expect(html).toContain('Websites served here will go offline');
    expect(html).toContain('Hypervibe doesn’t manage Deploy yet');
    expect(renderPlanReportHtml(hydrated)).toContain('1234567');
  });

  it('classifies monitoring coverage gaps natively at plan time and validates reviewNotices in planRunDocumentSchema', () => {
    const routineSpec = projectSpecSchema.parse({
      version: 1,
      project: 'demo',
      environments: {
        prod: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          alarms: true,
          services: { web: {} },
        },
      },
    });
    const routineNotice = runtimeMonitoringCoverageNotice(routineSpec, 'prod', [
      { id: 'secret:API_KEY', type: 'create', verified: true, reason: 'store', resource: { kind: 'secret', name: 'API_KEY', provider: 'gcp' } },
      { id: 'iap-invoker:web', type: 'create', verified: true, reason: 'iap', resource: { kind: 'service', name: 'Google sign-in for web', provider: 'gcp' } },
    ]);
    expect(routineNotice).toMatchObject({ kind: 'technical' });

    const backupSpec = projectSpecSchema.parse({
      version: 1,
      project: 'demo',
      environments: {
        prod: {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          alarms: true,
          database: { engine: 'postgres', automatedBackups: true },
          services: { web: {} },
        },
      },
    });
    const backupNotice = runtimeMonitoringCoverageNotice(backupSpec, 'prod', []);
    expect(backupNotice).toMatchObject({ kind: 'decision' });
    expect(backupNotice?.text).toContain('backup completion');

    const validRepoDoc = {
      kind: 'hv_plan',
      scope: 'repository',
      environmentName: 'repository',
      specRevision: 1,
      observedFingerprint: null,
      actions: [],
      unmanaged: [],
      warnings: [fileOwnershipNotice('.github/workflows/ci.yml').text],
      reviewNotices: [fileOwnershipNotice('.github/workflows/ci.yml')],
    };
    expect(planRunDocumentSchema.safeParse(validRepoDoc).success).toBe(true);
    expect(planRunDocumentSchema.safeParse({
      ...validRepoDoc,
      reviewNotices: [{ kind: 'unknown-kind', text: 'bad' }],
    }).success).toBe(false);
  });
});
