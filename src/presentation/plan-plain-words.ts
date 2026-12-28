// The planner records why each action exists in its own exact terms, for an engineer reading the record.
// The person approving a plan needs the outcome in everyday words. This module turns the commonest records
// into such words, drops the ones that only restate the action, and decides which warnings ask something
// of the reader. Keep the original record for the agent and the audit log.
import { ABSENT, ADDED, CHANGED, EXISTING, googleSignIn } from '../domain/plan/access-review.js';
import { gcpInfrastructureNotes } from '../domain/plan/gcp-infrastructure-notes.js';
import type { ReviewedFieldChange } from '../domain/plan/plan-report-fields.js';

export const secretGrantReason = /^On projects\/\S+, (?:grant|remove) Secret Accessor (?:to|from) serviceAccount:([a-z][a-z0-9-]{5,29})@\S+$/;

/** A record that says no more than the action's own title does. */
const restatesTheTitle = [
  /^(?:In sync|OpenTofu reports no changes|Service configuration differs|Configuration differs)[.!]?$/i,
  /^Service "[^"]+" is not deployed on [\w-]+\.?$/,
  /^No [\w-]+ (?:database|project|cache) exists(?: for this environment)?\.?$/,
  /^Object storage bucket "[^"]+" is not deployed\.?$/,
  /^TestFlight group "[^"]+" does not exist\.?$/,
  /^GitHub Actions deploy workflow \S+ is missing\.?$/,
  secretGrantReason,
  /^Delegated secret \S+ has not been supplied by .+$/,
];

const rewrites: Array<[RegExp, string]> = [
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

/** Keep operations and qualifications from saved plans, without narrating the executor. */
export function approvalWords(text: string) {
  return text.replace(/(^|[.!?]\s+|\n)OpenTofu will ([a-z])/g, (_, start: string, first: string) => start + first.toUpperCase())
    .replace(/^OpenTofu reports no changes\.?$/, 'No changes.');
}

/** The reason to show beside an action, or nothing when it adds nothing. */
export function plainReason(recorded: string | undefined): string | undefined {
  let reason = recorded?.replace(/OpenTofu will [^\n]*?(?:\.(?=\s|$)|$)/, '').replace(/;? ?(?:Service c|C)onfiguration differs\.?$/, '').trim();
  if (!reason || restatesTheTitle.some(pattern => pattern.test(reason!))) return;
  for (const [pattern, words] of rewrites) {
    if (pattern.test(reason)) { reason = reason.replace(pattern, words); break; }
  }
  // A full commit ID is no easier to recognise than its first characters.
  reason = reason.replace(/\b([0-9a-f]{7})[0-9a-f]{5,}\b/g, '$1');
  // Other sentences follow this one.
  return approvalWords(/[.!?]$/.test(reason) ? reason : reason + '.');
}

// The planner's working notes: what it loaded, what it left for a later step, what it could not look at
// for reasons that ask nothing of the reader. They are the most frequent lines on saved plans.
const workingNotes = [
  /^(?:Loaded|Skipped|Ignored|Excluded) \d+ /,
  /^Applied deployment-contract sync is deferred until /,
  /^Managed CI reconciliation is deferred until /,
  /^This plan is limited to managed CI workflow publication\./,
  /^This plan repairs database variable references only\./,
  /^Database consumer [^:]+: .*remain unchecked\.$/,
  /^Delegated secret \S+ has not been supplied by .+ Hypervibe preserved the live value/,
  /^Could not verify delegated secret .+ Hypervibe preserved it/,
  /^Sender verification needs the application’s exact SendGrid credential/,
  /^Hypervibe requires both From and Reply-To to match /,
  /^SPF\/\w+ checks cover /,
  /^\S+ iOS builds use secrets and protection rules from the GitHub environment /,
  /^Maintenance transition for "[^"]+" must complete before unrelated reconciliation\.$/,
  /^The existing Cloud SQL instance keeps its current size and deletion protection /,
  /^AWS [\w-]+, \w+ profile\.$/,
];

/**
 * Whether a warning belongs beside the decision. Only a line recognised as one of the planner's working notes
 * is folded away; it is kept, under its own heading. Anything else stays in view, so a new or unfamiliar
 * warning is never hidden by default.
 */
export function needsAttention(warning: string): boolean {
  const coverage = /^Runtime monitoring has no dedicated health signal for (.+)\.$/.exec(warning);
  if (coverage && coverage[1].split(', ').every(item =>
    /^(?:Google sign-in for [\w-]+|release command|secrets|identities and access grants|the image build and registry|the base network and environment|the source repository)$/.test(item))) return false;
  return !workingNotes.some(pattern => pattern.test(warning));
}

export function isAddedAccessRule(change: ReviewedFieldChange): boolean {
  return change.kind === 'access' && change.from === ABSENT && change.to === ADDED;
}

/** A setting change the review could name or read, told as what it means for the reader. */
export function plainFieldChange(change: ReviewedFieldChange): string {
  if (change.kind !== 'access') return change.description;
  if (change.from === EXISTING && change.to === googleSignIn.enabled) return 'Visitors will need to sign in with an approved Google account.';
  if (change.from === EXISTING && change.to === googleSignIn.disabled) return 'Google will no longer check visitors before they reach the app.';
  if (change.from === ABSENT && change.to === googleSignIn.agent) return 'Google’s sign-in service receives this permission.';
  if (change.from === ABSENT && change.to === 'permission to invoke this service') return 'The account can send requests to this service.';
  if (change.from === EXISTING && change.to === CHANGED) return 'Changes an access rule. The permission details are incomplete.';
  if (isAddedAccessRule(change)) return 'Adds an access rule. The permission details are incomplete.';
  return change.description;
}

/** A plan saved by an earlier build keeps the words of its day. The page shows them in today's. */
export function plainNotice(recorded: string): string {
  let text = recorded
    .replace(gcpInfrastructureNotes.release, 'Releasing the app is a separate step.')
    .replace(gcpInfrastructureNotes.database, 'Connecting the app to the database needs a separate review.')
    .replace(gcpInfrastructureNotes.monitoring, 'Monitoring needs a separate review.')
    .replace(/^Runtime monitoring has no dedicated health signal for /, 'No separate alerts for ')
    .replace(/^New service "([^"]+)" will receive the managed database contract through (\w+)\. .*$/s,
      'The new service "$1" gets its database address as $2. If the app reads a different name, add it to databaseEnvAliases for this service.')
    .replace(/The rest of "[^"]+" cannot be planned until that exists\. After this plan is applied, a second plan covers (.+?); it is shown for approval before anything in it is created\./,
      'A second plan then covers $1, for you to approve separately.')
    .replace(/ That second plan needs values for (.+?)\. This one does not\./, ' It needs values for $1; this one does not.');
  // Several actions on one resource were once listed as several resources.
  for (let before = ''; before !== text;) {
    before = text;
    text = text.replace(/(the [\w ]+ "[^"]+"), \1(?=,| and )/g, '$1');
  }
  return approvalWords(text);
}
