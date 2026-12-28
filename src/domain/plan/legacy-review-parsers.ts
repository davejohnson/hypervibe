import type {
  ActionReasonSummary,
  DatabaseHostAccessReviewFact,
  DnsRecordFact,
  GoogleIamLabelFact,
  GoogleSetupGrantFact,
  MonitoringAccessFact,
  MonitoringOperationFact,
  MonitoringReviewFacts,
  ProjectRenameReviewFact,
  SecretGrantReviewFact,
  SecretStoreLabel,
} from './plan-review-facts.js';

/**
 * Isolated legacy compatibility parsers for pre-upgrade saved plans and bare report fixtures.
 * New plans carry structured facts from their producers and bypass these parsers completely.
 */

const legacySentences = new Intl.Segmenter('en', { granularity: 'sentence' });

export function parseLegacyMonitoringFacts(reason: string): MonitoringReviewFacts {
  const lines = Array.from(legacySentences.segment(reason), part => part.segment.trim()).filter(Boolean);
  const summary: string[] = [];
  const cost: string[] = [];
  const setup: string[] = [];
  const access: MonitoringAccessFact[] = [];
  const incidentEmails: string[] = [];
  const httpErrors: string[] = [];
  const workerMemory: string[] = [];
  const resources: string[] = [];
  const operations: MonitoringOperationFact[] = [];
  let administratorApply = false;
  let explainsCost = reason.endsWith('Operating native alert policies may incur charges.');

  for (const line of lines.flatMap(text => text.split(/(?<=\.)\s+(?=(?:create|update|destroy|replace) )/))) {
    const operation = /^(create|update|destroy|replace) (.+)\.$/.exec(line);
    if (operation) {
      operations.push({ verb: operation[1] as MonitoringOperationFact['verb'], name: operation[2]! });
      continue;
    }
    if (line === 'Apply the saved Google project setup with administrator access.') {
      administratorApply = true;
      continue;
    }
    if (/^(Operating native alert policies |This can incur charges)/.test(line)) {
      if (line === 'Operating native alert policies may incur charges.') explainsCost = true;
      cost.push(line);
      continue;
    }
    if (line.startsWith('Apply the saved ')) {
      setup.push(line);
      continue;
    }
    if (/^(Grant |Revoke |Remove the read-only |Disable the dedicated )/.test(line)) {
      const grant = /^Grant (\S+) roles\/monitoring\.viewer, read-only, so hv_status can read the state of these alert policies\.$/.exec(line);
      access.push(grant ? { kind: 'viewer-grant', account: grant[1]! } : { kind: 'note', text: line });
      continue;
    }
    if (/^(Google Cloud will email |No incident emails )/.test(line)) {
      incidentEmails.push(line);
      continue;
    }
    if (line.startsWith('HTTP alerts ')) {
      httpErrors.push(line);
      continue;
    }
    if (/^(Monitor out-of-memory |Repeat events |No closing email )/.test(line)) {
      workerMemory.push(line);
      continue;
    }
    if (/^(Monitor |Its server CPU )/.test(line)) {
      resources.push(line);
      continue;
    }
    summary.push(line);
  }
  return {
    summary,
    setup,
    access,
    incidentEmails,
    httpErrors,
    workerMemory,
    resources,
    cost,
    operations,
    ...(administratorApply ? { administratorApply: true } : {}),
    ...(explainsCost ? { explainsCost: true } : {}),
  };
}

export function parseLegacyDatabaseHostAccess(
  reason: string | undefined,
): DatabaseHostAccessReviewFact | undefined {
  if (!reason) return undefined;
  const scope = /^Change Google IAM access only to Cloud SQL instance ([a-z0-9-]+):([a-z0-9-]+):([a-z0-9-]+)\. (.+)\.$/.exec(reason);
  if (!scope) return undefined;
  const grants: Array<{ action: 'grant' | 'remove'; role: string; member: string }> = [];
  for (const clause of scope[4]!.split('. ')) {
    const row = /^(Grant|Remove) (roles\/[a-zA-Z0-9.]+) for (serviceAccount:\S+)$/.exec(clause);
    if (!row) return undefined;
    grants.push({
      action: row[1] === 'Grant' ? 'grant' : 'remove',
      role: row[2]!,
      member: row[3]!,
    });
  }
  if (!grants.length) return undefined;
  return {
    hostProjectId: scope[1]!,
    region: scope[2]!,
    instanceName: scope[3]!,
    grants,
  };
}

const LEGACY_SECRET_GRANT_REASON = /^On (projects\/[^/\s]+\/secrets\/([a-z0-9-]+)), (grant|remove) Secret Accessor (?:to|from) (serviceAccount:[^\s]+?)\.?$/;

export function parseLegacySecretGrant(reason: string | undefined): SecretGrantReviewFact | undefined {
  if (!reason) return undefined;
  const match = LEGACY_SECRET_GRANT_REASON.exec(reason);
  if (!match) return undefined;
  const [, resource, secretId, verb, member] = match;
  return {
    resource: resource!,
    secretId: secretId!,
    ...(verb === 'grant' ? { after: member! } : { before: member! }),
  };
}

export function parseLegacyGeneratedSessionSecret(
  reason: string | undefined,
): { readonly store: SecretStoreLabel } | undefined {
  const store = /^Hypervibe will generate SESSION_SECRET and store it in (Secret Manager|Parameter Store|Key Vault) \([^()\s]+\)\.$/.exec(reason ?? '')?.[1];
  return store ? { store: store as SecretStoreLabel } : undefined;
}

export function parseLegacyProjectRename(name: string): ProjectRenameReviewFact | undefined {
  const match = /^Rename Google project [1-9][0-9]* from “([^”]+)” to “([^”]+)”$/.exec(name);
  if (!match) return undefined;
  return { before: match[1]!, after: match[2]! };
}

export function parseLegacyQueueBackend(
  action: { id: string; kind: string; name: string; type: string; reason?: string },
): 'postgres' | undefined {
  if (action.kind !== 'queue') return undefined;
  if (action.type === 'destroy' && action.id === 'queue:' + action.name + ':destroy'
    && action.reason?.endsWith('clearing the binding (postgres tables are app-managed and untouched)')) {
    return 'postgres';
  }
  if (action.type === 'create' && action.id === 'queue:' + action.name
    && action.reason?.includes('hypervibe wires env vars only; tables are app-managed')) {
    return 'postgres';
  }
  return undefined;
}

export function parseLegacyDelegatedSecretInput(
  action: { id: string; kind: string; name: string; type: string; reason?: string },
): boolean {
  return action.kind === 'secret' && action.type === 'update'
    && action.id === 'secret:' + action.name
    && Boolean(action.reason?.startsWith(`Converge delegated secret ${action.name} from an explicit plan input owned by `));
}

export function parseLegacyRollbackRestart(
  action: { id: string; reason?: string },
): { readonly commitSha?: string } | undefined {
  const redeploy = /^Redeploy the verified [\w-]+ release (\S+) that is already running\.?$/.exec(action.reason ?? '');
  if (redeploy) return { commitSha: redeploy[1]! };
  if (action.id.endsWith(':rollback') && action.reason?.startsWith('Redeploy the verified ')) {
    return {};
  }
  return undefined;
}

export function parseLegacyDatabaseAliasRepair(
  action: { id: string; kind: string; type: string; verified: boolean; reason?: string },
): { readonly readOnlyVerification: boolean } | undefined {
  if (!action.verified || action.kind !== 'database' || action.type !== 'update'
    || !action.id.startsWith('database-credential-aliases:')) {
    return undefined;
  }
  if (action.reason === 'Make database connection aliases reference the existing issuer password without changing SQL authentication or deploying.') {
    return { readOnlyVerification: false };
  }
  if (action.reason === 'Verify the original database alias repair without repeating an uncertain write.') {
    return { readOnlyVerification: true };
  }
  return undefined;
}

const LEGACY_RESTATES_TITLE: readonly RegExp[] = [
  /^(?:In sync|OpenTofu reports no changes|Service configuration differs|Configuration differs)[.!]?$/i,
  /^Service "[^"]+" is not deployed on [\w-]+\.?$/,
  /^No [\w-]+ (?:database|project|cache) exists(?: for this environment)?\.?$/,
  /^Object storage bucket "[^"]+" is not deployed\.?$/,
  /^TestFlight group "[^"]+" does not exist\.?$/,
  /^GitHub Actions deploy workflow \S+ is missing\.?$/,
  /^On projects\/\S+, (?:grant|remove) Secret Accessor (?:to|from) serviceAccount:[a-z][a-z0-9-]{5,29}@\S+$/,
  /^Delegated secret \S+ has not been supplied by .+$/,
];

const LEGACY_REWRITES: ReadonlyArray<[RegExp, string]> = [
  [/^Create [^()]+? for this tenant on (.+?) \([^)]+\)\. The owner application keeps its existing logins\./,
    'This environment gets its own logins on the database server shared with “$1”.'],
  [/^Remove [^()]+? for this tenant on (.+?) \([^)]+\)\. The owner application keeps its existing logins\./,
    'Apps using the removed logins will lose access to the database server shared with “$1”.'],
  [/^Hypervibe will create .+?'s database \S+ on Aurora cluster \S+ with the app's login and store that login in Parameter Store, before any service starts\./,
    'The app gets its own database on the Aurora server. AWS saves its login in Parameter Store before the app starts.'],
  [/^Hypervibe will create .+?'s database and login on [\w-]+(, and a read-only login for the worker's scale rule)?, and store DATABASE_URL in Key Vault\. The server stays closed to the internet: the step runs as a short job inside the project's private network\./,
    'Azure creates the database and app login$1. It saves the connection details in Key Vault. The server stays private.'],
  [/^Create only this environment's empty .+? instance under accepted service \S+; preserve other environments\.?/, 'Starts empty, in this environment only.'],
  [/^Converge delegated secret \S+ from an explicit plan input owned by .+$/, 'Saves the new value for this environment’s app services.'],
  [/^Sync GitHub Actions secret \S+ from explicit plan input$/, 'Makes the new value available to GitHub Actions workflows.'],
  [/^Generate and sync Hypervibe-managed \S+$/, 'Hypervibe generates this value.'],
  [/^Record the reconciled [\w-]+ deployment contract in GitHub Actions$/, 'Saves the current deploy settings so automatic deploys use them.'],
  [/^GitHub Actions deploy workflow \S+ differs from desired content$/, 'Updates the workflow file that deploys this environment.'],
  [/^GitHub Actions deploy workflow inputs changed for \S+$/, 'Updates the settings the deploy workflow uses.'],
  [/^GitHub Actions deploy workflow \S+ exists but provider secrets need syncing$/, 'Updates the secrets the deploy workflow uses.'],
  [/^Service "[^"]+" has no image deployed yet — expected until the first CI deploy succeeds[^;]*(?:; .*)?$/, 'No code is deployed yet. That is expected until the first deploy.'],
  [/^Service "[^"]+" exists on [\w-]+ but has no code deployed \(no source connected\)(?:; .*)?$/, 'No code is deployed yet.'],
  [/^Service "[^"]+" is still running on ([\w-]+) \(abandoned by the switch to [\w-]+\)\. Confirm to delete it there\.$/, 'It is still running, and billed, on $1 from before the move.'],
  [/^Wire storage "([^"]+)" to service "([^"]+)"$/, 'Gives “$2” access to the “$1” file storage.'],
  [/^(?:Build|Release commit) (\S+)(?: \(\S+\))? (?:and release it )?to \S+; only the running image changes\.$/, 'Releases new code ($1). Settings stay the same.'],
  [/^Redeploy the verified [\w-]+ release (\S+) that is already running\.?$/, 'Restarts the app on the code it is already running ($1).'],
];

export function parseLegacyReasonSummary(recorded: string | undefined): ActionReasonSummary | undefined {
  if (!recorded) return undefined;
  let reason = recorded
    .replace(/OpenTofu will [^\n]*?(?:\.(?=\s|$)|$)/, '')
    .replace(/;? ?(?:Service c|C)onfiguration differs\.?$/, '')
    .trim();
  if (!reason || LEGACY_RESTATES_TITLE.some(pattern => pattern.test(reason))) {
    return { kind: 'omit' };
  }
  for (const [pattern, words] of LEGACY_REWRITES) {
    if (pattern.test(reason)) {
      reason = reason.replace(pattern, words);
      break;
    }
  }
  reason = reason.replace(/\b([0-9a-f]{7})[0-9a-f]{5,}\b/g, '$1');
  return { kind: 'text', text: /[.!?]$/.test(reason) ? reason : reason + '.' };
}

export function parseActionNameFacts(action: {
  id: string;
  kind: string;
  name: string;
  provider: string;
  type: string;
  verified: boolean;
  addresses: readonly string[];
}): {
  deployBranch?: string;
  dnsRecord?: DnsRecordFact;
  googleSetupGrant?: GoogleSetupGrantFact;
  googleApiService?: string;
  googleIamLabel?: GoogleIamLabelFact;
} {
  const result: {
    deployBranch?: string;
    dnsRecord?: DnsRecordFact;
    googleSetupGrant?: GoogleSetupGrantFact;
    googleApiService?: string;
    googleIamLabel?: GoogleIamLabelFact;
  } = {};
  if (action.kind === 'ci') {
    const branch = /^deploy-branch:(.+)$/.exec(action.name);
    if (branch) result.deployBranch = branch[1]!;
  }
  if (action.kind === 'domain') {
    const record = /^(\S+?)\.? (TXT|CNAME|A|AAAA|MX|NS|CAA)$/.exec(action.name);
    if (record) {
      result.dnsRecord = { host: record[1]!, recordType: record[2] as DnsRecordFact['recordType'] };
    }
  }
  const api = /^Enable ([a-z0-9-]+)\.googleapis\.com$/i.exec(action.name);
  if (api) result.googleApiService = api[1]!;
  const roleLabel = /^serviceAccount:\S+ roles\/(\w+)\.([\w.]+)(?: on \S+)?$/.exec(action.name);
  if (roleLabel) result.googleIamLabel = { product: roleLabel[1]!, roleName: roleLabel[2]! };
  if (action.provider === 'gcp' && action.kind === 'project' && action.verified && action.type === 'create'
    && action.id.startsWith('project-setup:google_project_iam_member:') && action.addresses.length === 1
    && action.addresses[0]!.startsWith('google_project_iam_member.')) {
    const grant = /^serviceAccount:([a-z0-9-]+)@([a-z0-9-]+)\.iam\.gserviceaccount\.com (roles\/[\w.]+)$/.exec(action.name);
    if (grant) {
      result.googleSetupGrant = { accountId: grant[1]!, projectId: grant[2]!, role: grant[3]! };
    }
  }
  return result;
}
