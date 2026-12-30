import { ABSENT, CHANGED, EXISTING, googleSignIn } from '../domain/plan/access-review.js';
import { secretEngineKey } from '../domain/plan/engine-resource-keys.js';
import { browserPermissionKey, clientPermission, type PlanReport, type PlanReportAction } from '../domain/plan/plan-report.js';
import type { ReviewedFieldChange } from '../domain/plan/plan-report-fields.js';
import { resolveActionReviewFacts, type ActionReviewFacts, type MonitoringReviewFacts } from '../domain/plan/plan-review-facts.js';
import { gcpServiceIdentityEmail } from '../domain/services/gcp-secret-scope.js';
import { normalizedEngineSecretId } from '../domain/services/engine-secret-id.js';
import { actionTitle, setupResource, humanize, secretReader, databaseLoginScope, isDatabaseHostAccess, providerName } from './plan-report-map.js';
import { bucketGrantTitle, componentEffects, describeCloudChanges } from './plan-cloud-changes.js';
import { isAddedAccessRule, plainActionReason, plainFieldChange } from './plan-plain-words.js';

const resourceNames: Record<string, string> = {
  project: 'project', environment: 'environment', service: 'app service', volume: 'storage volume',
  database: 'database', cache: 'cache', storage: 'file storage', 'retained-resource': 'retained resource',
  domain: 'domain', email: 'email setting', ci: 'build or release step', repo: 'repository setting',
  ios: 'App Store setting', queue: 'queue', secret: 'secret', payment: 'payment setting', maintenance: 'maintenance step',
};
const verbs = { create: 'Create', update: 'Update', replace: 'Replace', destroy: 'Delete', noop: 'Keep' } as const;
const githubPublication = 'repo:github-infrastructure-pr';
const CLOUD_SQL_HOST_ACCOUNT = /^serviceAccount:([a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com)$/;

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
  && action.id === 'queue:' + action.name + ':destroy' && resolveActionReviewFacts(action).queueBackend === 'postgres';

export function changesSendGridSendingKey(action: PlanReportAction): boolean {
  // Accepting an existing value or creating an empty secret slot has no effect on mail delivery.
  return action.kind === 'secret' && action.type === 'update' && action.name === 'SENDGRID_API_KEY'
    && action.id === 'secret:SENDGRID_API_KEY' && resolveActionReviewFacts(action).delegatedSecretInput === true;
}

function generatedSessionKey(action: PlanReportAction, facts: ActionReviewFacts) {
  if (!action.verified || action.kind !== 'secret' || action.name !== 'SESSION_SECRET' || action.id !== 'secret:SESSION_SECRET'
    || (action.type !== 'create' && action.type !== 'update') || !facts.generatedSessionSecret) return;
  return {
    title: 'Generate a key to protect sign-in sessions',
    effect: 'Hypervibe will store the key in ' + facts.generatedSessionSecret.store + '.',
  };
}

function databaseHostPermissions(action: PlanReportAction, facts: ActionReviewFacts, environment: string) {
  const hostAccess = facts.databaseHostAccess;
  if (!action.verified || !isDatabaseHostAccess(action) || !hostAccess || hostAccess.hostProjectId !== action.name) return;
  const grants = new Set<string>(), removals = new Set<string>();
  let account: string | undefined;
  for (const row of hostAccess.grants) {
    const member = CLOUD_SQL_HOST_ACCOUNT.exec(row.member)?.[1];
    const role = row.role === 'roles/cloudsql.client' ? 'client'
      : row.role === 'roles/cloudsql.instanceUser' ? 'instanceUser' : undefined;
    if (!member || !role || (account && member !== account)) return;
    account = member;
    (row.action === 'grant' ? grants : removals).add(role);
  }
  if (!account) return;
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
function googleSecretGrant(action: PlanReportAction, facts: ActionReviewFacts, report?: PlanContext) {
  const grant = facts.secretGrant;
  if (action.provider !== 'gcp' || !action.verified || action.type !== 'create' || !report?.environment
    || report.cloudTarget?.provider !== 'gcp' || !secretReader(action) || !grant || !grant.after || grant.before) return;
  if (!grant.after.startsWith('serviceAccount:') || grant.secretId !== action.name) return;
  const account = grant.after.slice('serviceAccount:'.length);
  if (action.id !== 'secret-runtime-access:' + action.name + ':' + account.split('@')[0]) return;
  const { environment, cloudTarget } = report;
  const service = report.actions?.find(candidate => candidate.provider === 'gcp' && candidate.kind === 'service'
    && candidate.id === 'service:' + candidate.name && gcpServiceIdentityEmail(cloudTarget.projectId, environment, candidate.name) === account);
  if (!service) return;
  const prefix = normalizedEngineSecretId(environment, '');
  const key = action.name.startsWith(prefix) ? action.name.slice(prefix.length) : action.name;
  const secret = humanize(key).replace(/\b(api|aws|url|id)\b/gi, word => word.toUpperCase());
  return { service: service.name, secret, account, resource: grant.resource, title: `Allow the ${service.name} to read “${secret}”` };
}

/** Keep exact IDs in the disclosure. Only use service names tied to a verified account in this plan. */
export function googleAccessCopy(action: PlanReportAction, report?: PlanContext): {
  actor: string; operation: string; title?: string; effect: string;
} | undefined {
  const access = action.setupAccess;
  const target = report?.cloudTarget;
  if (!access || !report || target?.provider !== 'gcp' || action.provider !== 'gcp' || action.type !== 'create' || !action.verified) return;
  if (access.kind === 'operator') {
    return { actor: access.account, operation: 'Use the deployment account', title: 'Allow ' + access.account + ' to deploy',
      effect: 'This Google account can act as ' + access.target + ' with its project permissions.' };
  }
  if (access.kind === 'desktop' || access.kind === 'probe') {
    if (clientPermission(action)?.kind !== access.kind) return;
    const site = access.target + ' in ' + access.region;
    return access.kind === 'desktop'
      ? { actor: access.account, operation: 'Sign in to ' + site, title: 'Allow desktop sign-in',
        effect: 'Confirm ' + access.account + ' is your desktop client for ' + site + '. Users still need Google access.' }
      : { actor: access.account, operation: 'Check ' + access.path, title: 'Allow worker health checks',
        effect: 'This grants access only to ' + access.path + ' on ' + site + ' for every service using ' + access.account + '.' };
  }
  if (access.kind === 'browser') {
    if (!browserPermissionKey(action)) return;
    const multiple = report.actions?.some(other => other !== action && other.type !== 'noop');
    const subject = multiple ? access.account + ' can open “' + access.target + '” in ' + access.region : 'This account can open the site';
    return { actor: access.account, operation: 'Open ' + access.target,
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

function googleSetupGrant(facts: ActionReviewFacts, target?: PlanReport['cloudTarget']) {
  const grant = facts.googleSetupGrant;
  if (!grant || target?.provider !== 'gcp' || grant.projectId !== target.projectId) return;
  const key = `${grant.accountId} ${grant.role}`;
  if (Object.hasOwn(googleSetupGrants, key)) return googleSetupGrants[key as keyof typeof googleSetupGrants];
}

export function isMonitoringSetup(action: PlanReportAction): boolean {
  return action.provider === 'gcp' && action.kind === 'environment' && action.type === 'update' && action.id.startsWith('gcp-monitoring:');
}

function describesMonitoringCost(action: PlanReportAction, facts: ActionReviewFacts): boolean {
  return isMonitoringSetup(action) && Boolean(facts.monitoring?.explainsCost);
}

/** Format structured monitoring facts for either the decision overview or the detailed action row. */
export function formatMonitoringFacts(
  monitoring: MonitoringReviewFacts,
  detailed: boolean,
  extra?: { extraCost?: readonly string[]; extraNotes?: readonly string[] },
): {
  facts: Record<string, string[]>;
  operations: { verb: string; name: string }[];
} {
  const operations = monitoring.operations.map(op => (!detailed && op.verb === 'create' && op.name === 'Enable monitoring.googleapis.com'
    ? { verb: 'enable', name: 'monitoring.googleapis.com' }
    : { verb: op.verb, name: op.name }));
  const setup = [...monitoring.setup];
  if (monitoring.administratorApply) {
    setup.push(detailed
      ? 'Apply the saved Google project setup with administrator access.'
      : 'Hypervibe uses the configured Google account’s existing administrator access to apply these changes.');
  }
  const access = monitoring.access.map(entry => {
    if (entry.kind === 'note') return entry.text;
    if (detailed) return 'Grant ' + entry.account + ' roles/monitoring.viewer so Hypervibe can check alert status (read-only).';
    const repeated = operations.some(op => op.verb === 'create' && op.name === 'serviceAccount:' + entry.account + ' roles/monitoring.viewer');
    return 'Give ' + (repeated ? 'the deployment account' : entry.account) + ' read-only access to Cloud Monitoring so Hypervibe can check alert status.';
  });
  return {
    facts: {
      Monitoring: [...monitoring.summary, ...(extra?.extraNotes ?? [])],
      Cost: [...monitoring.cost, ...(extra?.extraCost ?? [])],
      Setup: setup,
      Access: access,
      'Incident emails': [...monitoring.incidentEmails],
      'HTTP errors': [...monitoring.httpErrors],
      'Worker memory': [...monitoring.workerMemory],
      Resources: [...monitoring.resources],
    },
    operations,
  };
}

export type GroupOperation = 'adopt' | 'adopt-update' | 'cloud-create' | 'create' | 'update';

const isPublication = (action: PlanReportAction, facts: ActionReviewFacts) => action.kind === 'repo' && action.provider === 'github'
  && action.type === 'update' && (action.id === githubPublication || Boolean(facts.repositoryFiles?.length));

function actionLabel(action: PlanReportAction, facts: ActionReviewFacts): string | { title: string; group: GroupOperation } {
  const { id, kind, name, type } = action;
  const setup = setupResource(action);
  const singleAdoption = type === 'update' && action.verified
    && facts.engineOperations?.length === 1 && facts.engineOperations[0]!.operation === 'import'
    ? facts.engineOperations[0] : undefined;
  if (singleAdoption) {
    return {
      group: singleAdoption.updateOnImport ? 'adopt-update' : 'adopt',
      title: 'Bring ' + (setup?.subject ?? actionTitle(action)) + ' under Hypervibe management'
        + (singleAdoption.updateOnImport ? ' and update its settings' : ''),
    };
  }
  if (setup) {
    const verb = setup.operation === 'permission' ? { ...verbs, create: 'Grant', destroy: 'Remove', update: 'Change' } :
      setup.operation === 'api' ? { ...verbs, create: 'Enable', destroy: 'Disable' } : verbs;
    return verb[type] + ' ' + setup.subject;
  }
  if (isMonitoringSetup(action)) return 'Update Google Cloud monitoring';
  if (type === 'update' && kind === 'database' && action.verified) {
    if (id.startsWith('database-credential-aliases:')) return 'Database connection settings';
    if (id.startsWith('database-scope:')) return 'Update Hypervibe’s record of this database';
  }
  if (changesSendGridSendingKey(action)) return 'Update the key the app uses to send email through SendGrid';
  const reader = secretReader(action);
  if (reader) {
    if (type === 'create') return 'Allow ' + reader + ' to read ' + name;
    if (reader !== 'the app') return (type === 'destroy' ? 'Remove' : verbs[type]) + ' permission for ' + reader + ' to read ' + name;
    if (type === 'destroy') return 'Remove the app’s read permission for ' + name;
    return verbs[type] + ' the app’s read permission for ' + name;
  }
  if (isPublication(action, facts)) {
    return 'Open or update a pull request in ' + name;
  }
  if (kind === 'secret' && action.provider === 'github' && (action.githubSecretTarget || id.startsWith('secret:github:'))) {
    return (type === 'create' || type === 'update' ? 'Set' : verbs[type]) + ' the GitHub Actions secret ' + name;
  }
  if (kind === 'database' && action.provider === 'cloudsql' && type === 'update' && id.startsWith('database-import:')) {
    return 'Import a backup into the empty database';
  }
  if (id === 'database-host:rehearse-restore' && kind === 'database' && type === 'create' && action.provider === 'gcp') {
    return 'Test restoring the existing database into a temporary copy';
  }
  if (isQueueDisconnect(action)) return 'Disconnect the “' + name + '” queue from Hypervibe';
  if (kind === 'queue' && id === 'queue:' + name && type === 'create' && facts.queueBackend === 'postgres') {
    return 'Connect the app to its “' + name + '” PostgreSQL queue';
  }
  if (kind === 'service' && id === 'build:image' && (type === 'create' || type === 'update')) return 'Build the app image';
  if (kind === 'service' && id === 'identity:runtime') {
    return isCloudGroup(facts) && type !== 'noop' ? 'Change the app’s account or its permissions' : verbs[type] + ' the account the app runs as';
  }
  if (kind === 'service' && id === 'service:' + name + ':env-remove' && type === 'update') return 'Remove retired settings from the “' + name + '” service';
  if (facts.deployBranch && type !== 'noop') {
    return ({ create: 'Set up', update: 'Update', replace: 'Replace', destroy: 'Remove' } as const)[type] + ' automatic deploys for “' + facts.deployBranch + '”';
  }
  if (facts.dnsRecord && type !== 'noop') {
    return ({ create: 'Add', update: 'Update', replace: 'Replace', destroy: 'Delete' } as const)[type] + ' the ' + facts.dnsRecord.recordType + ' DNS record for ' + facts.dnsRecord.host;
  }
  if (action.provider === 'cloudflare-domain-redirects') {
    const verb = type === 'create' ? 'Configure' : type === 'destroy' ? 'Remove' : type === 'noop' ? 'Keep' : 'Update';
    return `${verb} Cloudflare hostname redirects for ${name}`;
  }
  const noun = Object.hasOwn(resourceNames, kind) ? resourceNames[kind] : 'resource';
  const subject = name.toLowerCase().endsWith(' ' + noun) ? 'the ' + name : 'the “' + name + '” ' + noun;
  // One cloud action can cover several components of a named app resource. A deletion inside
  // that group does not establish that the entire logical resource will disappear.
  if (isCloudGroup(facts) && type !== 'noop') {
    if (type === 'destroy') return 'Remove resources from the cloud configuration for ' + subject;
    if (type === 'replace') return 'Replace part of the cloud setup for ' + subject;
    if (type === 'create') return { group: 'cloud-create', title: 'Add cloud resources for ' + subject };
  }
  const label = verbs[type] + ' ' + subject;
  return type === 'create' || type === 'update' ? { title: label, group: type } : label;
}

function recordedReason(facts: ActionReviewFacts): string | undefined {
  if (facts.databaseAliasRepair) {
    return facts.databaseAliasRepair.readOnlyVerification
      ? 'Check whether the earlier change to the database connection settings took effect. This step only reads the settings.'
      : 'Use the password saved on the database service for the app’s database connection settings.';
  }
  return plainActionReason(facts);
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
  group?: GroupOperation;
  effect?: string;
  singleEffect?: string;
  overviewEffect?: string;
  more?: string[];
  read?: ReturnType<typeof googleSecretGrant>;
  explainsCost?: boolean;
} {
  const reviewFacts = resolveActionReviewFacts(action);
  if (action.type === 'create' && setupResource(action)?.operation === 'zone') {
    const effect = 'Google charges about US$0.20 a month plus queries once the zone is created. Your current provider keeps serving the domain. Removing the app leaves the zone in place.';
    return { title: 'Create an empty DNS zone for ' + action.name, explainsCost: true, effect, singleEffect: effect };
  }
  // Existing saved rename reviews have a verified, name-only change and carry both names in the label.
  const rename = report?.setupPurpose === 'google-project-rename' && action.kind === 'project' && action.provider === 'gcp'
    && action.id === 'project-setup:google_project.hypervibe'
    && action.type === 'update' ? reviewFacts.projectRename : undefined;
  const login = databaseLoginScope(action);
  const consumer = report?.environment ? '“' + report.environment + '”' : 'this environment';
  const grant = googleAccessCopy(action, report) ?? googleSetupGrant(reviewFacts, report?.cloudTarget);
  const read = googleSecretGrant(action, reviewFacts, report);
  const bucketGrant = bucketGrantTitle(action, report?.actions);
  const specific = databaseHostPermissions(action, reviewFacts, consumer) ?? generatedSessionKey(action, reviewFacts) ?? grant;
  const cloud = describeCloudChanges(action);
  const label = login === 'database' ? 'Set up the database and app login for ' + consumer
    : login === 'server' ? (action.type === 'destroy' ? 'Remove' : 'Set up') + ' database logins for ' + consumer
    : rename ? `Rename “${rename.before}” to “${rename.after}”` : bucketGrant ?? read?.title ?? specific?.title ?? cloud?.title ?? actionLabel(action, reviewFacts);
  const facts: DescribedFact[] = [];
  const push = (text: string, flags?: Pick<DescribedFact, 'detailOnly' | 'genericCost'>) => {
    facts.push(flags ? { text, ...flags } : { text });
  };
  if (!specific && !rename && setupResource(action)) {
    push(action.name + '.');
    if (browserPermissionKey(action) && action.type === 'destroy') push('Other permissions may still allow sign-in.');
    if (clientPermission(action)?.kind === 'desktop' && action.type === 'destroy') push('This does not sign users out of Google.');
  }
  const verifiedSingleSecretGrant = Boolean(
    read
    && reviewFacts.engineOperations?.length === 1
    && reviewFacts.engineOperations[0]!.operation === 'create'
    && reviewFacts.engineOperations[0]!.address === 'google_secret_manager_secret_iam_member.' + secretEngineKey(action.id.slice('secret-runtime-access:'.length)),
  );
  const components = verifiedSingleSecretGrant || !cloud ? [] : componentEffects(cloud.components, action);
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
    && !(action.type === 'destroy' && (browserPermissionKey(action) || clientPermission(action)) && isRemovedAccessRule(change))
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
  if (isPublication(action, reviewFacts)) {
    push('The repository files change when the pull request merges.');
  } else if (isQueueDisconnect(action)) {
    push('The app keeps its PostgreSQL tables.');
  } else {
    for (const component of components) push(component);
    const reason = specific?.effect ?? recordedReason(reviewFacts);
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
  const explainsCost = action.billable && (
    Boolean(bucketGrant)
    || describesMonitoringCost(action, reviewFacts)
    || (action.id === 'project-state:setup' && typeof action.reason === 'string' && /charges apply/i.test(action.reason))
  );
  if (action.billable && bucketGrant) push('Storage and requests may incur charges.');
  else if (action.billable && !explainsCost) push('This can incur charges.', { genericCost: true });
  if (!action.verified) push('Hypervibe has not confirmed the current state with ' + providerName(action.provider) + '.');
  const effect = facts.map(item => item.text).join(' ');
  const singleEffect = facts.filter(item => !item.detailOnly).map(item => item.text).join(' ');
  const overviewEffect = facts.filter(item => !item.detailOnly && !item.genericCost).map(item => item.text).join(' ');
  return {
    ...(typeof label === 'string' ? { title: label } : label),
    ...(read && { read }),
    ...(explainsCost && { explainsCost }),
    ...(effect && { effect }),
    ...(singleEffect && { singleEffect }),
    ...(overviewEffect && { overviewEffect }),
    ...(more.length > 0 && { more }),
  };
}
