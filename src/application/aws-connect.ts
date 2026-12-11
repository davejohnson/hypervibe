import { environmentDomains } from '../domain/services/infrastructure-engine-selection.js';
import { federatedAwsOutboundAudiences } from '../domain/services/workload-identity-federation.js';
import type { EngineConnectStep } from './cloud-engines.js';
import { AwsEngineCredentialsSchema, type AwsEngineCredentials } from '../adapters/providers/aws/aws-engine.adapter.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { ProjectRepository } from '../adapters/db/repositories/project.repository.js';
import { projectStateBindingSchema } from '../domain/spec/project-engine-state.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { type Connection, normalizeConnectionScope } from '../domain/entities/connection.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { OrgPolicyPreflightReport } from '../domain/ports/org-policy.port.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { saveConnection, verifyConnection } from '../domain/services/connection-ops.service.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { discardAwsSignInSession, signInToAws, type AwsSignInSession } from './aws-sign-in.js';
import { browserAccessPreview, reviewChatSetup, runReviewedAccess } from '../adapters/storage/review-authorization.js';
import { escapeHtml } from './local-paste-page.js';
import { ACCOUNT_DEPLOY_ROLE, AwsSetupReviewError, applyAwsSetup, awsAccessCurrent, awsDeploymentKeyUserId, awsCertificateAccessReview, planAwsSetup, retireProjectRoles, type AwsSetupChange, type AwsSetupPlan } from '../adapters/providers/aws/aws-setup.client.js';
import { awsEngineAuthentication } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import { redactExactValues } from '../utils/redact-exact-values.js';

/** Closest AWS region to the app's other environments; us-east-1 otherwise (newest services launch there first). */
export function chooseAwsRegion(spec?: ProjectSpec): string {
  const regions = Object.values(spec?.environments ?? {}).map((environment) => (environment as { hosting?: { region?: string } }).hosting?.region ?? '');
  const near: Array<[RegExp, string]> = [
    [/^(europe-west[0-9]*|eu-west-)/, 'eu-west-1'], [/^(europe-north|europe-central|eu-central|eu-north)/, 'eu-central-1'],
    [/^(asia-northeast1|ap-northeast-1)/, 'ap-northeast-1'], [/^(asia-southeast|ap-southeast-1)/, 'ap-southeast-1'], [/^(australia|ap-southeast-2)/, 'ap-southeast-2'],
    [/^(us-west|northamerica-northeast2)/, 'us-west-2'],
  ];
  for (const region of regions) for (const [pattern, aws] of near) if (pattern.test(region)) return aws;
  return 'us-east-1';
}

export type AwsConnectResult =
  | { status: 'waiting'; url: string; message: string }
  | { status: 'failed'; message: string }
  | { status: 'needs_approval'; setupPreviewId: string; accountId: string; region: string; signedInAs: string; changes: Array<Pick<AwsSetupChange, 'id' | 'change' | 'state'>>; orgPolicyPreflight?: OrgPolicyPreflightReport; message: string }
  | { status: 'connected'; accountId: string; region: string; roleArn: string; message: string };

function accessDisplay(project: Project, session: AwsSignInSession, plan: AwsSetupPlan, visible: AwsSetupChange[]) {
  const display = redactExactValues({
    project: project.name, accountId: plan.accountId, region: plan.region, signedInAs: plan.signedInAs,
    note: awsCertificateAccessReview(plan.customDomains), changes: visible.map(({ id, change, state }) => ({ id, change, state })),
  }, [session.accessKeyId, session.secretAccessKey, session.sessionToken].filter(Boolean));
  return { ...display, target: 'AWS account ' + display.accountId };
}

/**
 * One-time AWS setup for a project: sign in once, preview the exact access
 * Hypervibe will create, and (with the approved accountId) create it, store
 * the local key encrypted and verify the deploy role works.
 */
interface AwsConnectParams {
  project: Project;
  spec?: ProjectSpec;
  /** The exact account from a chat preview; present only after the person approves there. */
  approveAccountId?: string;
  setupPreviewId?: string;
  waitMs?: number;
  openBrowser?: (url: string) => void;
}

function setupFailure(error: unknown): { status: 'failed'; message: string } {
  if (error instanceof AwsSetupReviewError) return { status: 'failed', message: error.message };
  throw error;
}

export async function connectAws(params: AwsConnectParams): Promise<AwsConnectResult> {
  return connectAccount(params).catch(setupFailure);
}

function savedCredentials(connection: Connection): AwsEngineCredentials | undefined {
  try { return AwsEngineCredentialsSchema.parse(getSecretStore().decryptObject(connection.credentialsEncrypted)); }
  catch { return undefined; }
}

/** The connection can be shared by a GitHub owner's projects. Keep their deployed account on reconnect. */
function boundAwsTargets(scope: string | null, currentProjectId: string) {
  const environments = new EnvironmentRepository();
  const targets: Array<{ account: unknown; region: unknown }> = [];
  for (const project of new ProjectRepository().findAll()) {
    const repo = parseGitHubRepoFromRemote(project.gitRemoteUrl);
    if (project.id !== currentProjectId && normalizeConnectionScope(awsConnectionScope(project, repo ?? undefined)) !== scope) continue;
    for (const { platformBindings: binding } of environments.findByProjectId(project.id)) {
      if (binding.provider === 'aws') targets.push({ account: binding.projectId, region: binding.environmentId });
      if (binding.projectState !== undefined) {
        const state = projectStateBindingSchema.parse(binding.projectState);
        if (state.store.provider === 'aws') targets.push(state.store);
      }
    }
  }
  return targets;
}

type ConnectionPlan = AwsSetupPlan & { replacingLocalConnection?: string };

async function connectAccount(params: AwsConnectParams): Promise<AwsConnectResult> {
  const repo = parseGitHubRepoFromRemote(params.project.gitRemoteUrl ?? params.spec?.gitRemoteUrl) ?? undefined;
  const scope = normalizeConnectionScope(awsConnectionScope(params.project, repo));
  const installed = new ConnectionRepository().findAllByProvider('aws').find(row => row.scope === scope);
  const access = installed && savedCredentials(installed);
  const regions = installed && !access ? [...new Set(boundAwsTargets(scope, params.project.id).map(target => target.region))] : [];
  const boundRegion = regions.length === 1 ? AwsEngineCredentialsSchema.shape.region.safeParse(regions[0]).data : undefined;
  const region = access?.region ?? boundRegion ?? chooseAwsRegion(params.spec);
  // Access is per account: a new project reuses it without signing in, unless it needs an update.
  const spendWarnings = Object.values(params.spec?.environments ?? {}).some(env => env.hosting.provider === 'aws' && env.spendWarning);
  const customDomains = Object.values(params.spec?.environments ?? {}).some(env => env.hosting.provider === 'aws' && environmentDomains(env).length > 0);
  const outboundWebIdentity = Boolean(params.spec && Object.entries(params.spec.environments)
    .some(([name, env]) => env.hosting.provider === 'aws' && Boolean(federatedAwsOutboundAudiences(params.spec!, name))));
  const reused = await reuseAccountAccess(params.project, repo, false, spendWarnings, customDomains, outboundWebIdentity);
  if (reused) return reused;
  const planFor = async (session: AwsSignInSession): Promise<ConnectionPlan> => {
    const saved = savedAccountKeys(scope, session, params.project.id);
    const plan = await planAwsSetup(session, { project: params.project.name, region, savedKeys: saved.keys,
      ...(saved.unreadable && { recoverUnreadableConnection: true }),
      ...(spendWarnings && { spendWarnings }), ...(customDomains && { customDomains }),
      ...(params.spec && { spec: params.spec }),
      ...(repo && { repository: repo }) });
    if (!saved.unreadable) return plan;
    plan.changes.push({ id: 'recover-local-connection', state: 'update',
      change: `Replace the unreadable AWS connection for ${scope} on this computer with access to account ${session.accountId}.` });
    return { ...plan, ready: false, replacingLocalConnection: saved.unreadable };
  };
  let finished: AwsConnectResult | undefined;
  const signedIn = await signInToAws({
    region, ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}), ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    context: { project: params.project.name, ...(repo ? { repository: repo } : {}), purpose: `set up Hypervibe on your AWS account for ${params.project.name}` },
    // One sign-in, one click: the person approves the exact changes on the page right after signing in.
    review: async (session) => {
      const plan = await planFor(session);
      const pending = plan.changes.filter((change) => change.state !== 'ok');
      const visible = pending.length ? pending : plan.changes;
      const display = accessDisplay(params.project, session, plan, visible);
      const reviewId = browserAccessPreview('aws', display);
      return {
        // The person knows their app, not AWS region codes: the app leads, the region is a small aside.
        titleHtml: `Set up Hypervibe for ${escapeHtml(display.project)}`,
        leadHtml: `Hypervibe creates its own limited access in ${escapeHtml(display.target)} and stops using this sign-in. Setup costs nothing. ${escapeHtml(display.note)} `
          + `<span class="muted small nowrap" title="The AWS region (a group of data centers) where Hypervibe runs this app. Hypervibe picked it; there is nothing to choose.">Region: ${escapeHtml(display.region)}</span>`,
        items: [
          ...(plan.orgPolicyPreflight?.findings ?? []).map((f) => escapeHtml(`Pre-flight warning (${f.policy}): ${f.summary} ${f.remediation}`)),
          ...display.changes.map((change) => escapeHtml(change.change)),
        ],
        approveLabel: pending.length ? `Approve and set up (${pending.length} change${pending.length === 1 ? '' : 's'})` : 'Confirm and save access',
        apply: async () => {
          try {
            finished = await runReviewedAccess('browser', reviewId, () => finishSetup(params.project, session, plan, repo));
          } catch (error) {
            const message = redactExactValues(error instanceof Error ? error.message : 'AWS setup failed.', [session.secretAccessKey, session.sessionToken].filter(Boolean));
            finished = { status: 'failed', message };
          }
          return { ok: finished.status === 'connected', message: finished.message };
        },
      };
    },
  });
  if (signedIn.status !== 'signed_in') return signedIn;
  if (finished) return finished;
  if (signedIn.applied && !signedIn.applied.ok) {
    return { status: 'failed', message: redactExactValues(signedIn.applied.message, [signedIn.session.secretAccessKey, signedIn.session.sessionToken].filter(Boolean)) };
  }
  const plan = await planFor(signedIn.session);
  const display = accessDisplay(params.project, signedIn.session, plan, plan.changes);
  // Exclude advisory pre-flight state from the approval fingerprint so transient API/order shifts never block confirmation.
  const { orgPolicyPreflight: _preflight, ...approvalPlan } = plan;
  const approval = reviewChatSetup(params.project, 'aws', approvalPlan, display, params.approveAccountId === plan.accountId ? params.setupPreviewId : undefined);
  if (approval.approved) return runReviewedAccess('chat', approval.setupPreviewId, () => finishSetup(params.project, signedIn.session, plan, repo));
  return {
    status: 'needs_approval', setupPreviewId: approval.setupPreviewId, accountId: display.accountId, region: display.region, signedInAs: display.signedInAs,
    changes: display.changes,
    ...(plan.orgPolicyPreflight ? { orgPolicyPreflight: plan.orgPolicyPreflight } : {}),
    message: (params.approveAccountId ? 'Please review the current setup before approving it. ' : '') + `Signed in to ${display.target}. Approve these ${plan.changes.filter((change) => change.state !== 'ok').length} changes to set up Hypervibe's access (they cost nothing). ${display.note}`,
  };
}

/** The scope a connection is saved under: every repository of the GitHub owner, or the project when it has no remote. */
export function awsConnectionScope(project: Pick<Project, 'name'>, repo?: string): string {
  return repo ? `${repo.split('/')[0]}/*` : project.name;
}

/**
 * Reuses the account-wide deploy role for another project: no sign-in, no AWS
 * change. Only when exactly one AWS account is connected (otherwise the person
 * picks by signing in to it) and its access is current for this Hypervibe.
 */
async function reuseAccountAccess(project: Project, repo?: string, runtimeObservation = false, spendWarnings = false, customDomains = false, outboundWebIdentity = false): Promise<AwsConnectResult | undefined> {
  const repository = new ConnectionRepository();
  const saved = repository.findAllByProvider('aws').filter(entry => entry.status === 'verified').flatMap(connection => {
    const credentials = savedCredentials(connection);
    return credentials ? [{ connection, credentials }] : [];
  });
  const accounts = [...new Set(saved.map((entry) => entry.credentials.accountId))];
  if (accounts.length !== 1) return undefined;
  const accountId = accounts[0]!;
  // The local key is account-wide; the account role replaces per-project ones once setup has created it.
  const scope = normalizeConnectionScope(awsConnectionScope(project, repo));
  const target = saved.find(entry => entry.connection.scope === scope);
  if (!target && repository.findByProviderAndScope('aws', scope)) return;
  const base = (target ?? saved[0]!).credentials;
  if (!await awsDeploymentKeyUserId(base, accountId, base.region)) return;
  const credentials: AwsEngineCredentials = { ...base, roleArn: `arn:aws:iam::${accountId}:role/hypervibe/${ACCOUNT_DEPLOY_ROLE}` };
  let auth;
  try { auth = await awsEngineAuthentication(credentials); } catch { return undefined; }
  const access = await awsAccessCurrent({ accessKeyId: auth.env.AWS_ACCESS_KEY_ID!, secretAccessKey: auth.env.AWS_SECRET_ACCESS_KEY!, sessionToken: auth.env.AWS_SESSION_TOKEN! }, accountId, runtimeObservation, spendWarnings, customDomains, outboundWebIdentity);
  if (access !== 'current') return undefined;
  // Save this project's access, and move any project still on a per-project role.
  const targets = [...new Set([scope ?? '', ...saved.filter((entry) => entry.credentials.roleArn !== credentials.roleArn).map((entry) => entry.connection.scope ?? '')])];
  for (const target of targets) {
    const current = saved.find((entry) => (entry.connection.scope ?? '') === target);
    if (current?.credentials.roleArn === credentials.roleArn) continue;
    const written = await saveConnection('aws', { ...credentials, region: current?.credentials.region ?? credentials.region }, target || undefined, { credentialsSource: 'aws-setup' });
    if (!written.success) return { status: 'failed', message: `Hypervibe could not save AWS access on this computer: ${written.error}` };
    const verified = await verifyConnection('aws', target || undefined);
    if (verified.kind !== 'verified') return undefined;
  }
  return { status: 'connected', accountId, region: credentials.region, roleArn: credentials.roleArn,
    message: `Hypervibe already has access to AWS account ${accountId} (${credentials.region}) and uses it for ${project.name}; no sign-in needed.` };
}

function savedAccountKeys(scope: string | null, session: AwsSignInSession, projectId: string) {
  const { accountId } = session;
  const keys: AwsEngineCredentials[] = [];
  let unreadable: string | undefined;
  for (const connection of new ConnectionRepository().findAllByProvider('aws')) {
    const credentials = savedCredentials(connection);
    if (!credentials) {
      if (connection.scope === scope) {
        if (boundAwsTargets(scope, projectId).some(target => target.account !== accountId)) {
          discardAwsSignInSession(session);
          throw new AwsSetupReviewError('Sign in to the AWS account recorded for the deployed environments that use this connection.');
        }
        unreadable = canonicalJsonSha256([connection.id, connection.credentialsEncrypted]);
      }
      continue;
    }
    if (connection.scope === scope && credentials.accountId !== accountId) {
      discardAwsSignInSession(session);
      throw new AwsSetupReviewError(`This connection belongs to AWS account ${credentials.accountId}. Sign in to that account to reconnect it.`);
    }
    if (credentials.accountId !== accountId) continue;
    if (!credentials.roleArn.startsWith(`arn:aws:iam::${accountId}:role/`)) throw new AwsSetupReviewError('The saved deployment role and account disagree. Verify the existing connection before reconnecting.');
    if (connection.scope === scope) keys.unshift(credentials); else keys.push(credentials);
  }
  return { keys, unreadable };
}

async function finishSetup(project: Project, session: AwsSignInSession, plan: ConnectionPlan, repo?: string): Promise<AwsConnectResult> {
  // Re-read the saved account keys for the approved review, including other projects on the same IAM user.
  const scope = normalizeConnectionScope(awsConnectionScope(project, repo));
  const snapshot = new ConnectionRepository().findAllByProvider('aws');
  const applied = await applyAwsSetup(session, plan, { savedKeys: () => {
    const saved = savedAccountKeys(scope, session, project.id);
    if (saved.unreadable !== plan.replacingLocalConnection) throw new AwsSetupReviewError('The local AWS connection changed. Preview setup again.');
    return saved.keys;
  } }).catch(setupFailure);
  if ('status' in applied) return applied;
  const key = applied.key;
  const saved = await saveConnection('aws', { ...key, roleArn: applied.roleArn, accountId: plan.accountId, region: plan.region }, scope ?? undefined,
    { credentialsSource: 'aws-setup', expectedConnection: snapshot.find(row => row.scope === scope) ?? null });
  if (!saved.success) return { status: 'failed', message: `Hypervibe could not save the deployment key on this computer. ${saved.error} Review the deployment user's keys in AWS before retrying.` };
  const verified = await verifyConnection('aws', scope ?? undefined);
  if (verified.kind !== 'verified') return { status: 'failed', message: 'AWS access was created and saved, but the deploy role could not be used yet. Run setup again in a minute.' };
  // Every other project on this account moves to the account role, then the per-project roles go.
  for (const connection of snapshot) {
    if (connection.scope === scope) continue;
    const credentials = savedCredentials(connection);
    if (credentials?.accountId !== plan.accountId) continue;
    const replaceKey = applied.revoked?.includes(credentials.accessKeyId);
    if (credentials.roleArn === applied.roleArn && !replaceKey) continue;
    const moved = await saveConnection('aws', { ...credentials, ...(replaceKey && key), roleArn: applied.roleArn }, connection.scope ?? undefined,
      { credentialsSource: 'aws-setup', expectedConnection: connection });
    if (!moved.success) return { status: 'failed', message: 'AWS access was updated, but another project\'s saved access could not be moved to it. Run setup again.' };
  }
  if (plan.retiringRoles.length) await retireProjectRoles(session, plan);
  return { status: 'connected', accountId: plan.accountId, region: plan.region, roleArn: applied.roleArn,
    message: `Hypervibe can now deploy ${project.name} to AWS account ${plan.accountId} (${plan.region}). The sign-in is no longer used.` };
}

/** AWS's guided connection as one engine step; `input.awsAccountId` approves the previewed account. */
export async function connectAwsStep(params: { project: Project; spec?: ProjectSpec; input: Record<string, unknown> }): Promise<EngineConnectStep> {
  const accountId = typeof params.input.awsAccountId === 'string' ? params.input.awsAccountId : undefined;
  const setupPreviewId = typeof params.input.setupPreviewId === 'string' ? params.input.setupPreviewId : undefined;
  const result = await connectAws({ project: params.project, ...(setupPreviewId && { setupPreviewId }), ...(params.spec ? { spec: params.spec } : {}), ...(accountId ? { approveAccountId: accountId } : {}) });
  if (result.status === 'needs_approval') {
    return { status: 'needs_approval', result,
      hint: 'Show the account, region, what the role can do to existing resources, and each change before asking for approval. On approval call again with awsAccountId and setupPreviewId from this preview.',
      ask: `Ask the user to approve setting up Hypervibe in AWS account ${result.accountId}.` };
  }
  if (result.status === 'waiting') {
    return { status: 'waiting', result, hint: 'Tell the user an AWS sign-in page is open in their browser (give the link). Call action="connect" again after they sign in.',
      ask: 'Ask the user to sign in to AWS in the browser tab that opened, then continue.' };
  }
  return result.status === 'connected' ? { status: 'connected', result, next: ['hv_launch', 'hv_plan'] } : { status: 'failed', result, message: result.message };
}
