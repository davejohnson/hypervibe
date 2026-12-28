import { ABSENT, CHANGED, EXISTING, googleSignIn } from '../domain/plan/access-review.js';
import { secretEngineKey } from '../domain/plan/engine-resource-keys.js';
import { browserPermissionKey, type PlanReport, type PlanReportAction } from '../domain/plan/plan-report.js';
import type { ReviewedFieldChange } from '../domain/plan/plan-report-fields.js';
import { resolveActionReviewFacts, type ActionReviewFacts } from '../domain/plan/plan-review-facts.js';
import { gcpServiceIdentityEmail } from '../domain/services/gcp-secret-scope.js';
import { normalizedEngineSecretId } from '../domain/services/engine-secret-id.js';
import { actionTitle, humanize, secretReader, databaseLoginScope, isDatabaseHostAccess, providerName } from './plan-report-map.js';
import { bucketGrantTitle, describeCloudChanges } from './plan-cloud-changes.js';
import { isAddedAccessRule, plainFieldChange, plainReason } from './plan-plain-words.js';

const resourceNames: Record<string, string> = {
  project: 'project', environment: 'environment', service: 'app service', volume: 'storage volume',
  database: 'database', cache: 'cache', storage: 'file storage', 'retained-resource': 'retained resource',
  domain: 'domain', email: 'email setting', ci: 'build or release step', repo: 'repository setting',
  ios: 'App Store setting', queue: 'queue', secret: 'secret', payment: 'payment setting', maintenance: 'maintenance step',
};
const verbs = { create: 'Create', update: 'Update', replace: 'Replace', destroy: 'Delete', noop: 'Keep' } as const;
const githubPublication = 'repo:github-infrastructure-pr';

export function routinePlanActions(actions: PlanReportAction[]): boolean {
  return actions.every(action => {
    if (!action.verified || action.billable || action.dataBearing || action.requiresConfirm) return false;
    if (action.kind === 'secret' || action.kind === 'payment' || action.kind === 'maintenance') return false;
    return action.type === 'noop'
      || (action.kind === 'queue' && action.type === 'create' && action.id === 'queue:' + action.name)
      || (action.kind === 'service' && action.type === 'update' && action.fields.length === 1 && action.fields[0] === 'healthCheckPath');
  });
}

const isCloudGroup = (facts: ActionReviewFacts) => facts.isEngineAction;
export const isQueueDisconnect = (action: PlanReportAction) => action.kind === 'queue' && action.type === 'destroy'
  && action.id === 'queue:' + action.name + ':destroy' && action.reason?.endsWith('clearing the binding (postgres tables are app-managed and untouched)');

export function changesSendGridSendingKey(action: PlanReportAction): boolean {
  // Accepting an existing value or creating an empty secret slot has no effect on mail delivery.
  return action.kind === 'secret' && action.type === 'update' && action.name === 'SENDGRID_API_KEY'
    && action.id === 'secret:SENDGRID_API_KEY' && !!action.reason?.startsWith('Converge delegated secret SENDGRID_API_KEY from an explicit plan input owned by ');
}

function generatedSessionKey(action: PlanReportAction) {
  if (!action.verified || action.kind !== 'secret' || action.name !== 'SESSION_SECRET' || action.id !== 'secret:SESSION_SECRET'
    || (action.type !== 'create' && action.type !== 'update')) return;
  const store = /^Hypervibe will generate SESSION_SECRET and store it in (Secret Manager|Parameter Store|Key Vault) \([^()\s]+\)\.$/.exec(action.reason ?? '')?.[1];
  if (!store) return;
  return { title: 'Generate a key to protect sign-in sessions', effect: 'Hypervibe will store the key in ' + store + '.' };
}

function databaseHostPermissions(action: PlanReportAction, environment: string) {
  if (!action.verified || !isDatabaseHostAccess(action)) return;
  const scope = /^Change Google IAM access only to Cloud SQL instance ([a-z0-9-]+):[a-z0-9-]+:[a-z0-9-]+\. (.+)\.$/.exec(action.reason ?? '');
  if (!scope || scope[1] !== action.name) return;
  const grants = new Set<string>(), removals = new Set<string>();
  let account: string | undefined;
  for (const clause of scope[2].split('. ')) {
    const row = /^(Grant|Remove) roles\/cloudsql\.(client|instanceUser) for serviceAccount:([a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com)$/.exec(clause);
    if (!row || (account && row[3] !== account)) return;
    account = row[3];
    (row[1] === 'Grant' ? grants : removals).add(row[2]);
  }
  const effects: string[] = [];
  for (const [verb, roles] of [['gains', grants], ['loses', removals]] as const) {
    if (!roles.size) continue;
    const connect = roles.has('client');
    const permission = [connect && 'connect to the shared server', roles.has('instanceUser')
      && (connect ? 'sign in with its Google account' : 'sign in to the shared server with its Google account')].filter(Boolean).join(' and ');
    effects.push('The app ' + verb + ' permission to ' + permission + '.');
  }
  const verb = grants.size && removals.size ? 'Change' : grants.size ? 'Allow' : 'Remove';
  return { title: verb + ' database access for ' + environment, effect: effects.join(' ') };
}

const googleSetupGrants = {
  'hypervibe-deploy roles/workflows.editor': {
    title: 'Let Hypervibe manage workflows in this Google Cloud project',
    effect: 'Hypervibe can create, change, and delete workflows in this project. It uses them to start workers when jobs arrive.',
  },
  'hypervibe-runtime roles/workflows.invoker': {
    title: 'Let the app run Google Cloud workflows',
    effect: 'The app can run workflows in this project, including the one that starts a worker when a job is waiting.',
  },
  'hypervibe-runtime roles/cloudsql.instanceUser': {
    title: 'Let the app sign in to Cloud SQL with its Google account',
    effect: 'This lets the background worker sign in to check for jobs. Its database login controls which tables it can read.',
  },
  'hypervibe-deploy roles/storage.admin': {
    title: 'Let Hypervibe manage storage in this Google Cloud project',
    effect: 'Hypervibe can create and delete buckets, manage access, and read or change files so it can set up the app’s storage.',
  },
  'hypervibe-runtime roles/storage.objectUser': {
    title: 'Let the app manage files in Cloud Storage',
    effect: 'The app can read, add, change, and delete files in this project’s buckets so it can save and retrieve uploads.',
  },
};

type PlanContext = Pick<PlanReport, 'setupPurpose' | 'environment' | 'cloudTarget'> & Partial<Pick<PlanReport, 'actions'>>;

// The account slug can truncate a service name. Match the complete, project-bound identity instead.
function googleSecretGrant(action: PlanReportAction, report?: PlanContext) {
  if (action.provider !== 'gcp' || !action.verified || action.type !== 'create' || !report?.environment
    || report.cloudTarget?.provider !== 'gcp' || !secretReader(action)) return;
  const { environment, cloudTarget } = report;
  const match = /^On (projects\/[^/\s]+\/secrets\/([a-z0-9-]+)), grant Secret Accessor to serviceAccount:([^\s]+)\.$/.exec(action.reason ?? '');
  if (!match || match[2] !== action.name || action.id !== 'secret-runtime-access:' + action.name + ':' + match[3].split('@')[0]) return;
  const service = report.actions?.find(candidate => candidate.provider === 'gcp' && candidate.kind === 'service'
    && candidate.id === 'service:' + candidate.name && gcpServiceIdentityEmail(cloudTarget.projectId, environment, candidate.name) === match[3]);
  if (!service) return;
  const prefix = normalizedEngineSecretId(environment, '');
  const key = action.name.startsWith(prefix) ? action.name.slice(prefix.length) : action.name;
  const secret = humanize(key).replace(/\b(api|aws|url|id)\b/gi, word => word.toUpperCase());
  return { service: service.name, secret, account: match[3], resource: match[1], title: `Allow the ${service.name} to read “${secret}”` };
}

/** Keep exact IDs in the disclosure. Only use service names tied to a verified account in this plan. */
export function googleAccessCopy(action: PlanReportAction, report?: PlanContext) {
  const access = action.setupAccess;
  const target = report?.cloudTarget;
  if (!access || !report || target?.provider !== 'gcp' || action.provider !== 'gcp' || action.type !== 'create' || !action.verified) return;
  if (access.kind === 'browser') {
    if (!browserPermissionKey(action)) return;
    const multiple = report.actions?.some(other => other !== action && other.type !== 'noop');
    const subject = multiple ? access.account + ' can open “' + access.target + '” in ' + access.region : 'This account can open the site';
    return { actor: access.account, operation: 'Open ' + access.target, title: 'Grant browser access',
      effect: subject + ' with Google. The app’s own sign-in still applies.' };
  }
  const suffix = '@' + target.projectId + '.iam.gserviceaccount.com';
  if (!access.account.endsWith(suffix) || (access.kind === 'service' && !access.target.endsWith(suffix))) return;
  const label = (email: string) => {
    const id = email.slice(0, -suffix.length);
    if (id === 'hypervibe-deploy') return 'Hypervibe';
    if (id === 'hypervibe-release') return 'GitHub releases';
    if (id === 'hypervibe-runtime') return 'the shared app account';
    const account = report.actions?.find(a => a.setupAccess?.kind === 'account' && a.setupAccess.account === email)?.setupAccess;
    return account?.kind === 'account' ? 'the ' + account.service + ' account' : id;
  };
  if (access.kind === 'account') return { actor: access.service, operation: 'Create a dedicated service account',
    title: `Create a service account for ${access.service}`, effect: `This account is for ${access.environment}. Switching the running service is a separate step.` };
  const actor = label(access.account);
  if (access.kind === 'project') {
    if (access.role === 'roles/browser' && access.condition) return { actor, operation: 'Read project permissions',
      title: `Let ${actor} read project permissions`, effect: 'This shows who has access to the project. It gives no access to secret values.' };
    if (access.role === 'roles/cloudsql.client' && !access.condition) return { actor, operation: 'Connect to all Cloud SQL instances in this project',
      title: `Let ${actor} connect to Cloud SQL`, effect: 'This covers all instances in this project. Database sign-in still requires separate access.' };
    return;
  }
  const subject = label(access.target);
  if (access.role === 'roles/iam.serviceAccountViewer') return { actor, operation: `Check who can use ${subject}`,
    title: `Let ${actor} inspect ${subject}`, effect: 'This grants read-only access to account details and permissions.' };
  if (access.role === 'roles/iam.serviceAccountUser') return { actor, operation: `Use ${subject} for deployments`,
    title: `Let ${actor} deploy as ${subject}`, effect: 'Code deployed with this account can use its permissions.' };
}

function googleSetupGrant(action: PlanReportAction, target?: PlanReport['cloudTarget']) {
  if (target?.provider !== 'gcp' || action.provider !== 'gcp' || action.kind !== 'project' || !action.verified || action.type !== 'create'
    || !action.id.startsWith('project-setup:google_project_iam_member:') || action.addresses.length !== 1
    || !action.addresses[0]!.startsWith('google_project_iam_member.')) return;
  const grant = /^serviceAccount:([a-z0-9-]+)@([a-z0-9-]+)\.iam\.gserviceaccount\.com (roles\/[\w.]+)$/.exec(action.name);
  if (!grant || grant[2] !== target.projectId) return;
  const key = `${grant[1]} ${grant[3]}`;
  if (Object.hasOwn(googleSetupGrants, key)) return googleSetupGrants[key as keyof typeof googleSetupGrants];
}

export function isMonitoringSetup(action: PlanReportAction): boolean {
  return action.provider === 'gcp' && action.kind === 'environment' && action.type === 'update' && action.id.startsWith('gcp-monitoring:');
}

function describesMonitoringCost(action: PlanReportAction): boolean {
  return isMonitoringSetup(action) && Boolean(action.reason?.endsWith('Operating native alert policies may incur charges.'));
}

// Saved plans flatten permissions, notifications and native operations into one reason.
// Keep unfamiliar text visible alongside the overview.
export function monitoringFacts(lines: string[], detailed: boolean) {
  // Native operations start with lower-case verbs, so they aren't sentence
  // boundaries. Keep their original order, including removals and replacements.
  const facts: Record<string, string[]> = {
    Monitoring: [], Cost: [], Setup: [], Access: [], 'Incident emails': [], 'HTTP errors': [], 'Worker memory': [], Resources: [],
  };
  const operations: { verb: string; name: string }[] = [];
  for (const line of lines.flatMap(text => text.split(/(?<=\.)\s+(?=(?:create|update|destroy|replace) )/))) {
    const operation = /^(create|update|destroy|replace) (.+)\.$/.exec(line);
    if (operation) {
      const [, verb, name] = operation;
      if (!detailed && verb === 'create' && name === 'Enable monitoring.googleapis.com') {
        operations.push({ verb: 'enable', name: 'monitoring.googleapis.com' });
      } else {
        operations.push({ verb, name });
      }
      continue;
    }
    if (!detailed && line === 'Apply the saved Google project setup with administrator access.') {
      facts.Setup.push('Hypervibe uses the configured Google account’s existing administrator access to apply these changes.');
      continue;
    }
    const label = /^(Operating native alert policies |This can incur charges)/.test(line) ? 'Cost'
      : line.startsWith('Apply the saved ') ? 'Setup'
      : /^(Grant |Revoke |Remove the read-only |Disable the dedicated )/.test(line) ? 'Access'
      : /^(Google Cloud will email |No incident emails )/.test(line) ? 'Incident emails'
      : line.startsWith('HTTP alerts ') ? 'HTTP errors'
      : /^(Monitor out-of-memory |Repeat events |No closing email )/.test(line) ? 'Worker memory'
      : /^(Monitor |Its server CPU )/.test(line) ? 'Resources' : 'Monitoring';
    facts[label].push(line);
  }
  facts.Access = facts.Access.map(line => {
    const grant = /^Grant (\S+) roles\/monitoring\.viewer, read-only, so hv_status can read the state of these alert policies\.$/.exec(line);
    if (!grant) return line;
    if (detailed) return 'Grant ' + grant[1] + ' roles/monitoring.viewer so Hypervibe can check alert status (read-only).';
    const repeated = operations.some(op => op.verb === 'create' && op.name === 'serviceAccount:' + grant[1] + ' roles/monitoring.viewer');
    return 'Give ' + (repeated ? 'the deployment account' : grant[1]) + ' read-only access to Cloud Monitoring so Hypervibe can check alert status.';
  });
  return { facts, operations };
}

export type ActionOverviewGroupKind = 'adopt' | 'adopt-update' | 'add-cloud-resources';

function actionLabel(action: PlanReportAction, facts: ActionReviewFacts): { label: string; groupKind?: ActionOverviewGroupKind } {
  const { id, kind, name, type } = action;
  if (browserPermissionKey(action)) {
    return {
      label: ({
        create: 'Grant browser access', destroy: 'Remove browser access', update: 'Change browser access',
        replace: 'Replace browser access', noop: 'Keep browser access',
      })[type],
    };
  }
  if (isMonitoringSetup(action)) return { label: 'Update Google Cloud monitoring' };
  if (type === 'update' && kind === 'database' && action.verified) {
    if (id.startsWith('database-credential-aliases:')) return { label: 'Database connection settings' };
    if (id.startsWith('database-scope:')) return { label: 'Update Hypervibe’s record of this database' };
  }
  if (changesSendGridSendingKey(action)) return { label: 'Update the key the app uses to send email through SendGrid' };
  const reader = secretReader(action);
  if (reader) {
    if (type === 'create') return { label: 'Allow ' + reader + ' to read ' + name };
    if (reader !== 'the app') return { label: (type === 'destroy' ? 'Remove' : verbs[type]) + ' permission for ' + reader + ' to read ' + name };
    if (type === 'destroy') return { label: 'Remove the app’s read permission for ' + name };
    return { label: verbs[type] + ' the app’s read permission for ' + name };
  }
  if (kind === 'repo' && action.provider === 'github' && type === 'update' && (id === githubPublication || facts.repositoryFiles?.length)) {
    return { label: 'Open or update a pull request in ' + name };
  }
  if (kind === 'secret' && action.provider === 'github' && (action.githubSecretTarget || id.startsWith('secret:github:'))) {
    return { label: (type === 'create' || type === 'update' ? 'Set' : verbs[type]) + ' the GitHub Actions secret ' + name };
  }
  if (id === 'database-host:rehearse-restore' && kind === 'database' && type === 'create' && action.provider === 'gcp') {
    return { label: 'Test restoring the existing database into a temporary copy' };
  }
  if (isQueueDisconnect(action)) return { label: 'Disconnect the “' + name + '” queue from Hypervibe' };
  if (kind === 'queue' && id === 'queue:' + name && type === 'create' && action.reason?.includes('hypervibe wires env vars only; tables are app-managed')) {
    return { label: 'Connect the app to its “' + name + '” PostgreSQL queue' };
  }
  if (kind === 'service' && id === 'build:image' && (type === 'create' || type === 'update')) return { label: 'Build the app image' };
  if (kind === 'service' && id === 'identity:runtime') {
    return { label: isCloudGroup(facts) && type !== 'noop' ? 'Change the app’s account or its permissions' : verbs[type] + ' the account the app runs as' };
  }
  if (kind === 'service' && id === 'service:' + name + ':env-remove' && type === 'update') return { label: 'Remove retired settings from the “' + name + '” service' };
  // The planner's own names for a deploy pipeline and a DNS record are identifiers, not descriptions.
  const branch = kind === 'ci' ? /^deploy-branch:(.+)$/.exec(name) : null;
  if (branch && type !== 'noop') {
    return { label: ({ create: 'Set up', update: 'Update', replace: 'Replace', destroy: 'Remove' } as const)[type] + ' automatic deploys for “' + branch[1] + '”' };
  }
  const record = kind === 'domain' ? /^(\S+?)\.? (TXT|CNAME|A|AAAA|MX|NS|CAA)$/.exec(name) : null;
  if (record && type !== 'noop') {
    return { label: ({ create: 'Add', update: 'Update', replace: 'Replace', destroy: 'Delete' } as const)[type] + ' the ' + record[2] + ' DNS record for ' + record[1] };
  }
  const title = actionTitle(action);
  const singleAdoption = type === 'update' && action.verified
    && facts.engineOperations?.length === 1 && facts.engineOperations[0]!.operation === 'import'
    ? facts.engineOperations[0] : undefined;
  if (singleAdoption) {
    return {
      label: 'Bring ' + title + ' under Hypervibe management' + (singleAdoption.updateOnImport ? ' and update its settings' : ''),
      groupKind: singleAdoption.updateOnImport ? 'adopt-update' : 'adopt',
    };
  }
  if (kind === 'project' && /^Enable [a-z0-9-]+\.googleapis\.com$/i.test(name)) {
    return { label: (type === 'create' ? 'Enable' : type === 'destroy' ? 'Disable' : verbs[type]) + ' the ' + title };
  }
  if (title !== name && name.startsWith('serviceAccount:')) {
    return { label: (type === 'create' ? 'Grant' : type === 'destroy' ? 'Remove' : verbs[type]) + ' the “' + title + '” permission' };
  }
  if (kind === 'project' && action.provider === 'gcp' && type === 'create' && action.addresses.length === 1) {
    if (action.addresses[0]?.startsWith('google_project_iam_member.')) return { label: 'Grant access in this Google project' };
    if (action.addresses[0]?.startsWith('google_service_account_iam_member.')) return { label: 'Grant access to a Google service account' };
    if (action.addresses[0]?.startsWith('google_service_account.')) return { label: 'Create a Google service account' };
  }
  if (action.provider === 'cloudflare-domain-redirects') {
    const verb = type === 'create' ? 'Configure' : type === 'destroy' ? 'Remove' : type === 'noop' ? 'Keep' : 'Update';
    return { label: `${verb} Cloudflare hostname redirects for ${name}` };
  }
  const noun = Object.hasOwn(resourceNames, kind) ? resourceNames[kind] : 'resource';
  const subject = name.toLowerCase().endsWith(' ' + noun) ? 'the ' + name : 'the “' + name + '” ' + noun;
  // One cloud action can cover several components of a named app resource. A deletion inside
  // that group does not establish that the entire logical resource will disappear.
  if (isCloudGroup(facts) && type !== 'noop') {
    if (type === 'destroy') return { label: 'Remove resources from the cloud configuration for ' + subject };
    if (type === 'replace') return { label: 'Replace part of the cloud setup for ' + subject };
    if (type === 'create') return { label: 'Add cloud resources for ' + subject, groupKind: 'add-cloud-resources' };
  }
  return { label: verbs[type] + ' ' + subject };
}

function recordedReason(action: PlanReportAction): string | undefined {
  // The provider operation list and the exact record stay in the disclosure. Any cost, migration,
  // cutover or data warning the record carries is kept, in the reader's words where they are known.
  // Older saved plans predate the planner naming the affected settings.
  if (action.verified && action.kind === 'database' && action.type === 'update' && action.id.startsWith('database-credential-aliases:')) {
    if (action.reason === 'Make database connection aliases reference the existing issuer password without changing SQL authentication or deploying.') {
      return 'Use the password saved on the database service for the app’s database connection settings.';
    }
    if (action.reason === 'Verify the original database alias repair without repeating an uncertain write.') {
      return 'Check whether the earlier change to the database connection settings took effect. This step only reads the settings.';
    }
  }
  return plainReason(action.reason);
}

interface DescribedFact {
  text: string;
  detailOnly?: boolean;
  genericCost?: boolean;
}

function isRemovedAccessRule(change: ReviewedFieldChange): boolean {
  return change.kind === 'access' && change.from === EXISTING && change.to === ABSENT;
}

/** The title names the proposed operation. Only the saved plan can supply a reason or changed values. */
export function describePlanAction(action: PlanReportAction, lightTone = false, report?: PlanContext): {
  title: string;
  effect?: string;
  singleEffect?: string;
  overviewEffect?: string;
  groupKind?: ActionOverviewGroupKind;
  more?: string[];
  read?: ReturnType<typeof googleSecretGrant>;
  explainsCost?: boolean;
} {
  const reviewFacts = resolveActionReviewFacts(action);
  // Existing saved rename reviews have a verified, name-only change and carry both names in the label.
  const rename = report?.setupPurpose === 'google-project-rename' && action.kind === 'project' && action.provider === 'gcp'
    && action.id === 'project-setup:google_project.hypervibe'
    && action.type === 'update' && action.name.match(/^Rename Google project [1-9][0-9]* from (“[^”]+”) to (“[^”]+”)$/);
  const login = databaseLoginScope(action);
  const consumer = report?.environment ? '“' + report.environment + '”' : 'this environment';
  const grant = googleAccessCopy(action, report) ?? googleSetupGrant(action, report?.cloudTarget);
  const read = googleSecretGrant(action, report);
  const bucketGrant = bucketGrantTitle(action, report?.actions);
  const specific = databaseHostPermissions(action, consumer) ?? generatedSessionKey(action) ?? grant;
  const cloud = describeCloudChanges(action);
  const fallbackLabel = actionLabel(action, reviewFacts);
  const explicitTitle = login === 'database' ? 'Set up the database and app login for ' + consumer
    : login === 'server' ? (action.type === 'destroy' ? 'Remove' : 'Set up') + ' database logins for ' + consumer
    : rename ? `Rename ${rename[1]} to ${rename[2]}` : bucketGrant ?? read?.title ?? specific?.title ?? cloud?.title;
  const title = explicitTitle ?? fallbackLabel.label;
  const groupKind = explicitTitle ? undefined : fallbackLabel.groupKind;
  const facts: DescribedFact[] = [];
  const push = (text: string, flags?: Pick<DescribedFact, 'detailOnly' | 'genericCost'>) => {
    facts.push(flags ? { text, ...flags } : { text });
  };
  if (!grant && browserPermissionKey(action)) {
    push(action.name + '.');
    if (action.type === 'destroy') push('Other permissions may still allow sign-in.');
  }
  const verifiedSingleSecretGrant = Boolean(
    read
    && reviewFacts.engineOperations?.length === 1
    && reviewFacts.engineOperations[0]!.operation === 'create'
    && reviewFacts.engineOperations[0]!.address === 'google_secret_manager_secret_iam_member.' + secretEngineKey(action.id.slice('secret-runtime-access:'.length)),
  );
  const components = verifiedSingleSecretGrant ? [] : cloud?.effects ?? [];
  // An abandoned cloud login leaves management. A generic engine access diff describes
  // its state in the plan and cannot establish that the database revoked access.
  const describedChanges = components.length > 0
    ? reviewFacts.fieldChanges.filter(change => !isRemovedAccessRule(change))
    : reviewFacts.fieldChanges;
  const hasGoogleSignInAgent = describedChanges.some(change =>
    change.kind === 'access' && change.from === ABSENT && change.to === googleSignIn.agent);
  const hasInvokePermission = describedChanges.some(change =>
    change.kind === 'access' && change.from === ABSENT && change.to === 'permission to invoke this service');
  const routine = lightTone && action.verified && !action.billable && !action.dataBearing && !action.requiresConfirm;
  const keptChanges = describedChanges.filter(change => !(grant && isAddedAccessRule(change))
    && !(action.type === 'destroy' && browserPermissionKey(action) && isRemovedAccessRule(change))
    && !(hasGoogleSignInAgent && change.kind === 'access' && change.from === ABSENT && change.to === 'permission to invoke this service')
    && !(read && change.kind === 'access' && change.from === ABSENT && change.to === 'permission to read this secret'));
  const formatChange = (change: ReviewedFieldChange, applyPlain: boolean): DescribedFact => {
    if (change.kind === 'access' && change.from === ABSENT && change.to === googleSignIn.agent && hasInvokePermission) {
      return { text: 'Google’s sign-in service can forward requests to this app. This grants no one browser access.' };
    }
    if (cloud?.title && change.kind === 'access' && change.from === EXISTING && change.to === CHANGED
      && (change.attribute === 'iap_enabled' || action.fields.some(field => /^google_cloud_run_v2_service\.\w+\.iap_enabled$/.test(field)))) {
      return { text: 'The plan does not say whether sign-in will be required.' };
    }
    if (change.kind === 'access' && change.from === ABSENT && change.to === 'unknown' && action.provider === 'gcp'
      && ((change.resourceType === 'google_cloud_run_v2_service_iam_member' && change.attribute === 'member')
        || action.fields.some(field => /^google_cloud_run_v2_service_iam_member\.\w+\.member$/.test(field)))) {
      return { text: 'The plan does not identify the account receiving access.' };
    }
    if (bucketGrant && change.kind === 'access' && change.from === ABSENT && change.to === 'permission to read and write objects') {
      return { text: 'This allows the account to read, create, update and delete files.' };
    }
    if (bucketGrant && change.kind === 'access' && change.from === ABSENT && change.to === 'unknown') {
      return { text: 'The review does not identify the Google account.' };
    }
    if (applyPlain && routine && change.kind === 'setting' && change.settingKey === 'healthCheckPath') {
      return { text: 'Change the address the host uses for its “still there?” check.' };
    }
    return {
      text: applyPlain ? plainFieldChange(change) : change.description,
      ...(change.kind === 'other' ? { detailOnly: true } : {}),
    };
  };
  const more = keptChanges.slice(3).map(change => formatChange(change, false).text);
  if (action.dataBearing && (action.type === 'destroy' || action.type === 'replace')) {
    push(isCloudGroup(reviewFacts) ? 'Hypervibe flags this step because it touches stored data.'
      : action.kind === 'database' && action.type === 'destroy' ? 'Deleting this database can erase its data.'
      : 'Removing the old resource can erase stored data.');
  } else if (action.type === 'replace' && !isCloudGroup(reviewFacts)) {
    push('Replacement removes the old resource.');
  }
  if (action.githubSecretTarget) push('The secret is scoped to ' + action.githubSecretTarget + '.');
  if (title.startsWith('Open or update a pull request in ')) {
    push('The repository files change when the pull request merges.');
  } else if (isQueueDisconnect(action)) {
    push('The app keeps its PostgreSQL tables.');
  } else {
    for (const component of components) push(component);
    const reason = specific?.effect ?? recordedReason(action);
    if (reason) push(reason);
    for (const change of keptChanges.slice(0, 3)) {
      if (rename && change.kind === 'other' && !change.hasDescribedChanges) continue;
      facts.push(formatChange(change, true));
    }
    if (more.length) push(`The full action lists ${more.length} more setting change${more.length === 1 ? '' : 's'}.`);
    if (action.verified && action.type === 'create' && action.kind === 'queue' && action.id === 'queue:' + action.name) {
      push(routine ? 'Background jobs can take a number here and wait for a worker.' : 'Background jobs wait here until a worker is ready.');
    }
    if (!rename && !facts.length && action.type === 'update' && !action.githubSecretTarget) {
      push(isCloudGroup(reviewFacts) ? 'The detailed action lists the individual cloud resources.' : 'The plan gives no further detail about this update.',
        { detailOnly: true });
    }
  }
  const explainsCost = action.billable && (Boolean(bucketGrant) || describesMonitoringCost(action));
  if (action.billable && bucketGrant) push('Storage and requests may incur charges.');
  else if (action.billable && !explainsCost) push('This can incur charges.', { genericCost: true });
  if (!action.verified) push('Hypervibe has not confirmed the current state with ' + providerName(action.provider) + '.');
  const effect = facts.map(item => item.text).join(' ');
  const singleEffect = facts.filter(item => !item.detailOnly).map(item => item.text).join(' ');
  const overviewEffect = facts.filter(item => !item.detailOnly && !item.genericCost).map(item => item.text).join(' ');
  return {
    title,
    ...(groupKind && { groupKind }),
    ...(read && { read }),
    ...(explainsCost && { explainsCost }),
    ...(effect && { effect }),
    ...(singleEffect && { singleEffect }),
    ...(overviewEffect && { overviewEffect }),
    ...(more.length > 0 && { more }),
  };
}
