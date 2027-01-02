import { z } from 'zod';
import { setTimeout as sleep } from 'node:timers/promises';
import { GcpBootstrapClient } from '../adapters/providers/gcp/gcp-bootstrap.client.js';
import { inspectGoogleDnsZone } from '../adapters/dns-observation/discover-zone.js';
import { dnsHostnameSchema } from '../domain/spec/dns.schema.js';
import { awsName, savedSignInName } from './saved-sign-ins.js';
import { gcpEnvironmentBindingConflict, recordedGcpProjectId } from '../domain/services/gcp-environment-target.js';
import { getCloudPreparation } from '../domain/services/cloud-prepare.js';
import { getGcpProjectSetupContribution } from '../domain/services/gcp-project-setup.service.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import type { CommandContext } from './context.js';
import type { LocalCloudLogin } from '../adapters/providers/local-cloud-login.js';

// Interfaces reach the machine's logins through the application layer, never a provider adapter.
export { readLocalCloudAccounts } from '../adapters/providers/local-cloud-login.js';
import { readLocalCloudLogin as observeLogin, machineLogins } from '../adapters/providers/local-cloud-login.js';
import { currentGoogleLogin, savedGoogleLogin } from '../adapters/providers/gcp/google-operator-login.js';
import { operatorLogin, type LoginProvider } from '../lib/operator-login.js';
import { savedAwsLogin } from './aws-sign-in.js';
import { savedAzureLogin } from './azure-sign-in.js';
import type { ReportCloudTarget } from '../domain/plan/plan-report.js';
import { redactSensitiveString } from '../utils/redact-sensitive-string.js';
import { HvError, type CommandEnvelope } from './results.js';

export type CloudLoginReader = (target: ReportCloudTarget) => Promise<LocalCloudLogin>;

export function googleAccessTarget(ctx: CommandContext, project: string, environment: string) {
  const owner = ctx.resolveProject({ project, readOnly: true });
  if (!owner) throw new HvError('NOT_FOUND', 'Check the project name.');
  const declared = new SpecStore().getForInspection(owner)?.spec.environments[environment];
  const hosting = declared?.hosting;
  const selected = ctx.repos.environments.findByProjectAndName(owner.id, environment);
  const projectId = hosting?.gcpProjectId ?? recordedGcpProjectId(selected?.platformBindings);
  if (hosting?.provider !== 'cloudrun' || !projectId) {
    throw new HvError('VALIDATION', 'Select an environment with a recorded Google Cloud project.');
  }
  const conflict = gcpEnvironmentBindingConflict(selected?.platformBindings, projectId, hosting.region ?? 'us-central1');
  if (conflict) throw new HvError('VALIDATION', conflict);
  return { owner, projectId, declared, selected };
}

export async function googleSetupOperator(ctx: CommandContext, project: string, environment: string, service: string) {
  const { owner, projectId, declared, selected } = googleAccessTarget(ctx, project, environment);
  const deploy = getCloudPreparation(owner, 'cloudrun', projectId)?.deployServiceAccountEmail;
  if (!selected || declared?.hosting.gcpProjectId !== projectId || !deploy ||
      !getGcpProjectSetupContribution(owner.id, projectId, 'bootstrap')?.resources['google_project.hypervibe']) {
    throw new HvError('VALIDATION', 'Select an environment with its original Hypervibe Google project setup.');
  }
  const login = operatorLogin('cloudrun', owner.name);
  if (!login?.googleToken || !login.identity) throw new HvError('VALIDATION', 'Sign in to Google for this project first.');
  const token = await login.googleToken(false);
  const client = new GcpBootstrapClient({ accessToken: token, sleep,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }) });
  const account = await client.getAuthenticatedUserEmail(login.identity);
  const target = await client.getProject(projectId);
  if (!account || target?.state !== 'ACTIVE' || target.projectId !== projectId) {
    throw new HvError('VALIDATION', 'Google could not verify the selected account and active project.');
  }
  const verifyTarget = () => {
    const current = googleAccessTarget(ctx, project, environment);
    if (!login.isCurrent?.() || currentGoogleLogin(login)?.token !== token || current.owner.id !== owner.id ||
        current.selected?.id !== selected.id || current.projectId !== projectId || current.declared?.hosting.gcpProjectId !== projectId) {
      throw new HvError('VALIDATION', 'The Google sign-in or project changed. Review access again.');
    }
    return current;
  };
  const setup = { projectId: owner.id, projectName: owner.name, gcpProjectId: projectId,
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: projectId }, redact: [token] },
    authorizationPolicy: 'browser_only' as const };
  const identity = { operator: login.identity, project: target.name, environment: selected.id, service };
  return { identity, setup, token, projectId, deploy, declared, client, verifyTarget };
}

/** Project checks use the selected person, never machine or deployment credentials. */
async function readGoogleTarget<T>(ctx: CommandContext, ref: string, environment: string, unavailable: string,
  read: (client: GcpBootstrapClient, projectId: string, identity: string, token: string) => Promise<T | undefined>) {
  const { owner, projectId } = googleAccessTarget(ctx, ref, environment);
  const project = owner.name;
  const target = { project, environment, projectId };
  const signIn = { ...target, status: 'blocked', reason: 'sign_in_needed',
    message: `Sign in with hv_connections action="login" provider="cloudrun" project=${JSON.stringify(project)} before checking access.` };
  const unknown = { ...target, status: 'blocked', reason: 'unverified', message: unavailable };
  const login = operatorLogin('cloudrun', project);
  if (!login?.identity || !login.googleToken) return signIn;
  let result;
  try {
    const accessToken = await login.googleToken(false);
    const client = new GcpBootstrapClient({ accessToken, sleep,
      fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }) });
    result = await read(client, projectId, login.identity, accessToken);
    if (!result || !login.isCurrent?.() || currentGoogleLogin(login)?.token !== accessToken) return unknown;
  } catch {
    return savedSignInName('cloudrun', login.identity) || currentGoogleLogin(login) ? unknown : signIn;
  }
  const current = googleAccessTarget(ctx, ref, environment);
  if (current.owner.id !== owner.id || current.projectId !== projectId) {
    throw new HvError('VALIDATION', 'The selected project changed during the check. Check the current project again.');
  }
  return { ...target, ...result };
}

export async function readGoogleProjectAccess(ctx: CommandContext, ref: string, environment: string) {
  return readGoogleTarget(ctx, ref, environment, 'Could not verify the selected Google account and its permissions. Keep existing access in place.',
    async (client, projectId, identity) => {
      const access = await client.readProjectAccess(projectId, identity);
      if (!access) return;
      if (access.missing.length) return { ...access, status: 'blocked', reason: 'missing_permissions',
        message: 'The selected Google account lacks permissions to manage project access. Keep existing access in place.' };
      return { ...access, status: 'can_manage_access',
        message: 'Google confirmed this account can read and change the project access policy.' };
    });
}

export async function readGoogleDnsZone(ctx: CommandContext, ref: string, environment: string, scope: string) {
  const domain = dnsHostnameSchema.safeParse(scope);
  if (!domain.success) throw new HvError('VALIDATION', 'Enter the exact domain name for the Google Cloud DNS zone.');
  const result = await readGoogleTarget(ctx, ref, environment, 'Could not verify this Google Cloud DNS zone. Check the account and its access to this project.',
    async (client, projectId, identity, token) => {
      if (!await client.getAuthenticatedUserEmail(identity) || (await client.getProject(projectId))?.state !== 'ACTIVE') return;
      try {
        return await inspectGoogleDnsZone(projectId, domain.data, token);
      } catch (error) {
        if (await client.getServiceState(projectId, 'dns.googleapis.com') !== 'DISABLED') throw error;
        return { status: 'blocked', reason: 'api_disabled',
          message: 'Cloud DNS is turned off in this project. Review enabling it with hv_connections provider="gcp-dns" action="prepare" using the same project and environment.' } as const;
      }
    });
  return { ...result, zoneName: domain.data };
}

const CLOUD_LOGIN_TIMEOUT_MS = 8000;

async function withTimeout<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The sign-in check timed out.')), timeoutMs);
  });
  try { return await Promise.race([work(), late]); }
  finally { clearTimeout(timer); }
}

function safeLoginErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (!raw || /secret-key|sqlite|ENOENT|EACCES|EPERM|decrypt/i.test(raw)) {
    return 'Could not check your saved sign-in.';
  }
  return redactSensitiveString(raw).slice(0, 200);
}

// Plan decoration must never prompt for credentials or substitute a different machine login.
export const readLocalCloudLogin: CloudLoginReader = async target => {
  const provider: LoginProvider = target.provider === 'gcp' ? 'cloudrun' : target.provider;
  let login;
  try { login = operatorLogin(provider); }
  catch { return { status: 'unknown', reason: 'Could not read the local account choice. Choose your account for this project again.' }; }
  if (!login) return observeLogin(target);
  const preserveAccount = (result: LocalCloudLogin, account?: string): LocalCloudLogin =>
    result.status === 'unknown' && account && !result.account ? { ...result, account } : result;
  const startedAt = Date.now();
  const remainingMs = () => Math.max(1, CLOUD_LOGIN_TIMEOUT_MS - (Date.now() - startedAt));
  try {
    if (target.provider === 'gcp') {
      const google = await withTimeout(() => savedGoogleLogin(login), remainingMs());
      if (google) {
        return preserveAccount(
          await observeLogin(target, { ...machineLogins, googleLogin: async () => google }, remainingMs()),
          google.email,
        );
      }
    } else if (target.provider === 'aws') {
      const aws = await withTimeout(() => savedAwsLogin(login), remainingMs());
      if (aws) {
        return preserveAccount(
          await observeLogin(target, { ...machineLogins, awsCaller: async () => ({ Arn: aws.identityArn, Account: aws.accountId }) }, remainingMs()),
          awsName(aws.identityArn),
        );
      }
    } else {
      const azure = await withTimeout(() => savedAzureLogin(login), remainingMs());
      if (azure) {
        return preserveAccount(
          await observeLogin(target, { ...machineLogins, azureToken: async () => ({ token: azure.accessToken, user: azure.username }) }, remainingMs()),
          azure.username,
        );
      }
    }
  } catch (error) {
    const account = (login.identity ? savedSignInName(provider, login.identity) : undefined) ?? login.account;
    return {
      status: 'unknown',
      reason: safeLoginErrorReason(error),
      ...(account ? { account } : {}),
    };
  }
  if (login.identity) {
    const account = login.account;
    return { status: 'not_signed_in', ...(account ? { account } : {}) };
  }
  return observeLogin(target);
};

/** Bounded ambient login lookup used by the local review daemon when a project has no saved login choice. */
export const readReviewCloudLogin: CloudLoginReader = target => observeLogin(target, undefined, 2500);

const cloudTarget: z.ZodType<ReportCloudTarget> = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('gcp'), projectId: z.string() }),
  z.object({ provider: z.literal('aws'), accountId: z.string(), region: z.string().optional(), partition: z.string().optional() }),
  z.object({ provider: z.literal('azure'), subscriptionId: z.string(), resourceGroup: z.string().optional(), tenantId: z.string().optional() }),
]);

/** Adds who is signed in on this machine to any result that names the cloud account it changes. */
export async function withCloudLogin(envelope: CommandEnvelope, read: CloudLoginReader): Promise<CommandEnvelope> {
  const data = z.object({ cloudTarget }).loose().safeParse(envelope.data);
  if (!envelope.ok || !data.success) return envelope;
  return { ...envelope, data: { ...data.data, cloudLogin: await read(data.data.cloudTarget) } };
}
