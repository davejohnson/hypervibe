import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { browserPermissionKey, clientPermission, makePlanReport, type PlanReport, type SetupAccess } from '../../domain/plan/plan-report.js';
import { z } from 'zod';
import { extractPlanReviewFacts, hydratePlanReport } from '../../domain/plan/plan-review-facts.js';
import { iapAccessKey } from '../providers/gcp/google-private-browser.js';
import { redactExactValues } from '../../utils/redact-exact-values.js';
import { engineStatePaths } from '../engine/opentofu/workspace.js';
import { getDataDir, hardenPrivateFile, PRIVATE_FILE_MODE } from './paths.js';
import { safeProjectCloudAccount } from './project-cloud-account.js';
import { writePlanReport } from './write-plan-report.js';

const setupId = /^setup-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const intentFile = /^setup-([a-f0-9]{64})\.json$/;

type SetupScope = { projectId: string; gcpProjectId: string; projectName?: string; dataDir?: string; provider?: 'gcp' | 'google-recaptcha' };
interface ReportSource {
  planId: string;
  setupPurpose?: PlanReport['setupPurpose'];
  bootstrapConnection?: PlanReport['bootstrapConnection'];
  bootstrapCapabilityAccess?: PlanReport['bootstrapCapabilityAccess'];
  ciReleaseAccess?: PlanReport['ciReleaseAccess'];
  runtimeObservationAccess?: PlanReport['runtimeObservationAccess'];
  projectName?: string;
  createdAt?: string;
  planned: { actions: unknown; blockers?: unknown };
  configuration: unknown;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function userEmail(member: unknown) {
  return typeof member === 'string' && /^user:([a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+)$/.exec(member)?.[1];
}

const signInSettings = z.object({
  name: z.string().regex(/^projects\/\d+\/iap_web\/cloud_run-[a-z]+-[a-z0-9]+[0-9]\/services\/[a-z][a-z0-9-]{0,61}[a-z0-9]$/),
  access_settings: z.tuple([z.object({ oauth_settings: z.tuple([z.object({
    programmatic_clients: z.tuple([z.string().regex(/^\d+-[a-z0-9-]+\.apps\.googleusercontent\.com$/)]),
  }).strict()]) }).strict()]),
}).strict();
const healthGrant = z.object({
  project: z.string(), location: z.string(), cloud_run_service_name: z.string(),
  role: z.literal('roles/iap.httpsResourceAccessor'), member: z.string().startsWith('serviceAccount:'),
  condition: z.tuple([z.object({ title: z.literal('HypervibeHealthCheck'),
    expression: z.string().regex(/^request\.path == "\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*"$/) }).strict()]),
}).strict();

/** Join the reviewed addresses to their actual grants. A resource label alone is not evidence of access. */
export function setupAccess(report: PlanReport, configuration: unknown): Map<string, SetupAccess> {
  const details = new Map<string, SetupAccess>();
  const project = report.cloudTarget?.provider === 'gcp' && report.cloudTarget.projectId;
  if (!project || report.target !== project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) return details;
  const files = record(record(configuration).files);
  const file = record(files['project-setup.tf.json']);
  const resources = record(file.resource);
  const mappings = record(record(configuration).resources);
  const suffix = '@' + project + '.iam.gserviceaccount.com';
  const localAccount = (email: string) => /^[a-z][a-z0-9-]{4,28}[a-z0-9]@/.test(email) && email.slice(email.indexOf('@')) === suffix;
  const account = (key: string) => {
    const resource = record(record(resources.google_service_account)[key]);
    const id = resource.account_id;
    if (resource.project !== project || typeof id !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(id)) return;
    return id + suffix;
  };
  for (const action of report.actions) {
    const [address] = action.addresses;
    if (!action.verified || action.provider !== 'gcp' || action.kind !== 'project' || action.type !== 'create'
      || action.addresses.length !== 1 || !address) continue;
    const mapping = record(mappings[address]);
    if (mapping.actionId !== action.id || mapping.name !== action.name || mapping.kind !== action.kind) continue;
    const client = clientPermission(action);
    if (client) {
      const setting = signInSettings.safeParse(record(resources.google_iap_settings)[client.key]);
      const permission = healthGrant.safeParse(record(resources.google_iap_web_cloud_run_service_iam_member)[client.key]);
      if (!setting.success || !permission.success) continue;
      const { project: owner, location: region, cloud_run_service_name: target, member, condition, role } = permission.data;
      const account = member.slice('serviceAccount:'.length);
      const id = setting.data.access_settings[0].oauth_settings[0].programmatic_clients[0];
      if (owner !== project || !localAccount(account) ||
          setting.data.name !== 'projects/' + id.split('-')[0] + '/iap_web/cloud_run-' + region + '/services/' + target) continue;
      details.set(action.id, client.kind === 'desktop' ? { kind: 'desktop', account: id, target, region }
        : { kind: 'probe', account, target, region, role, path: condition[0].expression.split('"')[1] });
      continue;
    }
    const browser = browserPermissionKey(action);
    if (browser) {
      const google = record(record(files['provider.tf.json']).provider).google;
      if (!Array.isArray(google) || google.length !== 1 || record(google[0]).project !== project) continue;
      const grant = record(record(resources.google_iap_web_cloud_run_service_iam_member)[browser]);
      const { member, role, location, cloud_run_service_name: service } = grant;
      const email = userEmail(member);
      if (email && grant.project === project && role === 'roles/iap.httpsResourceAccessor' && grant.condition === undefined
        && typeof service === 'string' && /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(service)
        && typeof location === 'string' && /^[a-z]+-[a-z0-9]+[0-9]$/.test(location) && iapAccessKey(location, service) === browser
        && action.name === 'Browser access for ' + email + ' to ' + service + ' through Google sign-in'
        && action.reason === 'OpenTofu will create ' + address + '.') {
        details.set(action.id, { kind: 'browser', account: email, role, target: service, region: location });
      }
      continue;
    }
    const match = /^(google_service_account|google_project_iam_member|google_service_account_iam_member)\.([a-z0-9_]+)$/.exec(address);
    if (!match || action.id !== 'project-setup:' + address.replace('.', ':')) continue;
    const [, type, key] = match;
    const resource = record(record(resources[type])[key]);
    if (type === 'google_service_account') {
      const email = account(key);
      const names = /^Identity for ([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/.exec(action.name);
      if (email && names && resource.display_name === ('Hypervibe ' + names[1] + '/' + names[2]).slice(0, 100)) {
        details.set(action.id, { kind: 'account', account: email, environment: names[1], service: names[2] });
      }
      continue;
    }
    const { member, role, condition, service_account_id: target } = resource;
    // Both the build identity and the human connecting Google can create tokens.
    // Only the user grant on this connection's deployment account identifies the person.
    if (report.bootstrapConnection && type === 'google_service_account_iam_member'
      && role === 'roles/iam.serviceAccountTokenCreator' && condition === undefined) {
      const deployment = report.bootstrapConnection.deploymentAccount;
      const user = userEmail(member);
      if (user && !user.toLowerCase().endsWith('.gserviceaccount.com') && localAccount(deployment)
        && target === 'projects/' + project + '/serviceAccounts/' + deployment) {
        details.set(action.id, { kind: 'operator', account: user, role, target: deployment });
        continue;
      }
    }
    if (typeof member !== 'string' || !member.startsWith('serviceAccount:') ||
      typeof role !== 'string' || !/^roles\/[a-zA-Z0-9.]+$/.test(role)) continue;
    const email = member.slice('serviceAccount:'.length);
    if (!localAccount(email)) continue;
    if (type === 'google_project_iam_member' && resource.project === project) {
      const expression = Array.isArray(condition) && condition.length === 1 && record(condition[0]).expression;
      if (condition === undefined && action.name === member + ' ' + role) {
        details.set(action.id, { kind: 'project', account: email, role });
      } else if (key === 'secret_scope_policy_reader' && role === 'roles/browser'
        && expression === 'resource.type == "cloudresourcemanager.googleapis.com/Project"') {
        details.set(action.id, { kind: 'project', account: email, role, condition: expression });
      }
    } else if (type === 'google_service_account_iam_member' && condition === undefined && typeof target === 'string') {
      const ref = /^\$\{google_service_account\.([a-z0-9_]+)\.name\}$/.exec(target);
      const prefix = 'projects/' + project + '/serviceAccounts/';
      const resolved = ref ? account(ref[1]) : target.startsWith(prefix) && target.slice(prefix.length);
      if (resolved && localAccount(resolved) && (action.name === member + ' ' + role + ' on ' + resolved ||
        (ref && role === 'roles/iam.serviceAccountViewer' && key === ref[1] + '_policy_reader'))) {
        details.set(action.id, { kind: 'service', account: email, role, target: resolved });
      }
    }
  }
  return details;
}

/** Check every directory inside the configured data root before reading, writing or creating setup files. */
export function setupPlansDirectory({ projectId, gcpProjectId, dataDir = getDataDir(), provider = 'gcp' }: SetupScope): string {
  const base = path.resolve(dataDir);
  const { plans } = engineStatePaths({ provider, projectId, environmentId: gcpProjectId, partition: 'project-shared' }, base);
  let current = base;
  for (const component of ['', ...path.relative(base, plans).split(path.sep)]) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Google Cloud setup reports require a regular private state directory.');
  }
  return plans;
}

export function setupReport(scope: SetupScope, source: ReportSource): PlanReport {
  if (!setupId.test(source.planId) || !Array.isArray(source.planned?.actions)) {
    throw new Error('The saved Google Cloud setup plan is incomplete.');
  }
  const report = makePlanReport({
    planId: source.planId, project: source.projectName ?? scope.projectName ?? scope.projectId,
    target: scope.gcpProjectId, cloudTarget: { provider: 'gcp', projectId: scope.gcpProjectId },
    scope: 'Google Cloud project setup', createdAt: source.createdAt,
    actions: source.planned.actions, blocked: source.planned.blockers, approval: 'whole-plan',
    setupPurpose: source.setupPurpose, bootstrapConnection: source.bootstrapConnection, bootstrapCapabilityAccess: source.bootstrapCapabilityAccess, ciReleaseAccess: source.ciReleaseAccess, runtimeObservationAccess: source.runtimeObservationAccess,
  });
  if (report.actions.length !== source.planned.actions.length) throw new Error('The saved Google Cloud setup actions could not be read.');

  const changed = new Map(report.actions.filter(action => action.type !== 'noop')
    .flatMap(action => action.addresses.map(address => [address, action] as const)));
  const documents = Object.values(record(record(source.configuration).files));
  for (const document of documents) {
    const resources = record(record(document).resource);
    const project = record(record(resources.google_project).hypervibe);
    const ignored = record(project.lifecycle).ignore_changes;
    // A retained project can have a different live payer from the one used at creation.
    if (ignored !== 'all' && !(Array.isArray(ignored) && ignored.includes('billing_account'))
      && project.project_id === scope.gcpProjectId && typeof project.billing_account === 'string'
      && /^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/.test(project.billing_account)) {
      report.billingAccount = project.billing_account;
    }
    for (const [address, action] of changed) {
      const match = /^(google_[a-z0-9_]+)\.([A-Za-z0-9_-]+)$/.exec(address);
      if (!match || action.type === 'destroy') continue;
      const resource = record(record(resources[match[1]])[match[2]]);
      const prerequisites = new Set<string>(Array.isArray(resource.depends_on)
        ? resource.depends_on.filter((entry): entry is string => typeof entry === 'string') : []);
      // Setup emits a few whole-attribute references, including the build bucket's name.
      // Only a literal template traversal of a resource attribute proves this edge.
      for (const field of ['bucket', 'project', 'service_account_id', 'workload_identity_pool_id']) {
        const value = resource[field];
        const reference = typeof value === 'string' && /^\$\{(google_[a-z0-9_]+\.[A-Za-z0-9_-]+)\.[a-z_]+\}$/.exec(value);
        if (reference) prerequisites.add(reference[1]);
      }
      for (const prerequisite of prerequisites) {
        const parent = changed.get(prerequisite);
        if (parent && parent.type !== 'destroy' && parent.id !== action.id && !action.dependsOn.includes(parent.id)) {
          action.dependsOn.push(parent.id);
        }
      }
    }
  }
  return report;
}

// A checksum binds the saved display model to its local owner. It detects damaged or
// misplaced reports; confirmation always reads the engine's original intent manifest.
export function setupReportChecksum(projectId: string, report: PlanReport): string {
  return createHash('sha256').update(JSON.stringify([projectId, report])).digest('hex');
}

export function saveSetupReport(scope: SetupScope, source: ReportSource, redact: string[] = []): { htmlPath: string } {
  const directory = setupPlansDirectory(scope);
  const report = redactExactValues(setupReport(scope, source), redact);
  const file = path.join(directory, `${source.planId}.report.json`);
  hardenPrivateFile(file);
  const access = setupAccess(report, source.configuration);
  const facts = extractPlanReviewFacts(source.planned.actions);
  const redactedAccess = new Map([...access].map(([id, entry]) => [id, redactExactValues(entry, redact)]));
  const redactedFacts = new Map([...facts].map(([id, entry]) => [id, redactExactValues(entry, redact)]));
  const cloudAccount = report.cloudTarget
    ? safeProjectCloudAccount(scope.dataDir ?? getDataDir(), scope.projectId, report.cloudTarget)
    : undefined;
  const redactedCloudAccount = cloudAccount ? redactExactValues(cloudAccount, redact) : undefined;
  const rendered = writePlanReport(directory, hydratePlanReport(report, {
    setupAccess: redactedAccess,
    reviewFacts: redactedFacts,
    ...(redactedCloudAccount ? { cloudAccount: redactedCloudAccount } : {}),
  }));
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ projectId: scope.projectId, checksum: setupReportChecksum(scope.projectId, report), report }),
      { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return rendered;
}

function readStoredJson(file: string): Record<string, unknown> | undefined {
  if (!hardenPrivateFile(file)) return;
  const content = fs.readFileSync(file, 'utf8');
  // A JSON syntax error can include bytes from a private configuration.
  try { return record(JSON.parse(content)); } catch { return; }
}

function storedReport(directory: string, scope: SetupScope, planId: string): PlanReport | undefined {
  if (!setupId.test(planId)) return;
  const snapshot = readStoredJson(path.join(directory, `${planId}.report.json`));
  const report = snapshot?.report as PlanReport | undefined;
  if (snapshot?.projectId === scope.projectId && report?.planId === planId && report.target === scope.gcpProjectId
    && snapshot.checksum === setupReportChecksum(scope.projectId, report)) return report;
}

/** Preserve display data before a new preview replaces the previous intent manifest. */
export function preserveSetupReport(scope: SetupScope, source: ReportSource, redact: string[]): void {
  if (!storedReport(setupPlansDirectory(scope), scope, source.planId)) saveSetupReport(scope, source, redact);
}

export function findSavedSetupReport(projectId: string, gcpProjectId: string, planId: string, projectName?: string, dataDir?: string): { htmlPath: string } | undefined {
  if (!setupId.test(planId) || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(gcpProjectId)) return;
  const scope = { projectId, gcpProjectId, projectName, dataDir };
  const directory = setupPlansDirectory(scope);
  const report = storedReport(directory, scope, planId);
  if (report) {
    const cloudTarget = { provider: 'gcp' as const, projectId: gcpProjectId };
    const cloudAccount = safeProjectCloudAccount(dataDir ?? getDataDir(), projectId, cloudTarget);
    return writePlanReport(directory, hydratePlanReport({ ...report, approval: 'whole-plan',
      cloudTarget,
      actions: report.actions.map(action => ({ ...action, requiresConfirm: false })) },
      cloudAccount ? { cloudAccount } : {}));
  }

  // Older releases keyed their current approval by intent. Search only those
  // manifests in this exact state partition, never a latest plan or another project.
  for (const entry of fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true }) : []) {
    const intent = intentFile.exec(entry.name)?.[1];
    if (!intent || !entry.isFile()) continue;
    const file = path.join(directory, entry.name);
    const saved = readStoredJson(file);
    if (saved?.planId !== planId || saved.intent !== intent) continue;
    const connection = record(saved.bootstrapConnection);
    return saveSetupReport(scope, {
      planId, planned: { actions: record(saved.planned).actions, blockers: record(saved.planned).blockers },
      setupPurpose: saved.setupPurpose === 'google-project-rename' ? saved.setupPurpose : undefined,
      bootstrapConnection: typeof connection.scope === 'string' && typeof connection.deploymentAccount === 'string'
        ? { scope: connection.scope, deploymentAccount: connection.deploymentAccount } : undefined,
      bootstrapCapabilityAccess: Array.isArray(saved.bootstrapCapabilityAccess) ? saved.bootstrapCapabilityAccess.filter((grant): grant is string => typeof grant === 'string') : undefined,
      runtimeObservationAccess: Array.isArray(saved.runtimeObservationAccess) ? saved.runtimeObservationAccess.filter((grant): grant is string => typeof grant === 'string') : undefined,
      ciReleaseAccess: Array.isArray(saved.ciReleaseAccess) ? saved.ciReleaseAccess.filter((grant): grant is string => typeof grant === 'string') : undefined,
      configuration: saved.configuration, projectName: typeof saved.projectName === 'string' ? saved.projectName : undefined,
      createdAt: typeof saved.createdAt === 'string' ? saved.createdAt : fs.statSync(file).mtime.toISOString(),
    });
  }
  const recaptchaDirectory = setupPlansDirectory({ ...scope, provider: 'google-recaptcha' });
  const recaptchaReport = storedReport(recaptchaDirectory, scope, planId);
  if (recaptchaReport) return writePlanReport(recaptchaDirectory, recaptchaReport);
}
