import { z } from 'zod';
import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import { operatorAccess, operatorScope, type LoginProvider, type OperatorLogin } from '../lib/operator-login.js';
import { signInToAws } from './aws-sign-in.js';
import { signInToAzure } from './azure-sign-in.js';
import { chooseGoogleLogin, renewGoogleUser, selectedGoogleToken } from '../adapters/providers/gcp/google-operator-login.js';
import { commandError, commandSuccess } from './results.js';
import { readRepoSpecFile } from '../domain/spec/repo-spec-file.js';
import { currentWorkspaceDirectories, primaryWorkspaceDirectory, runWithWorkspaceDirectories } from '../lib/workspace-context.js';
import { requestingAgent } from './requesting-agent.js';

const preference = z.object({ projectId: z.string(), provider: z.string(), identity: z.string().min(1), account: z.string().min(1).optional() });
const cached = z.object({ key: z.string(), access: operatorAccess });

function encryptedAccess(ctx: CommandContext, key: string, provider: LoginProvider, session: unknown) {
  const access = operatorAccess.safeParse(session && typeof session === 'object' ? { ...session, provider } : null);
  if (!access.success) throw new Error('The cloud did not return a complete temporary session. Sign in again.');
  return ctx.secretStore.encryptObject({ key, access: access.data });
}

function choice(ctx: CommandContext, project: Project, provider: LoginProvider): OperatorLogin & { account?: string } {
  const field = 'localLogin.' + provider;
  const accessField = 'localAccess.' + provider;
  const saved = project.policies[field];
  const key = JSON.stringify([project.id, provider, saved]);
  if (saved === undefined) return { project: project.name, key };
  const store = ctx.secretStore;
  const recovery = new Error(`Choose your account for this project again with hv_connections action="login" provider="${provider}" project=${JSON.stringify(project.name)}.`);
  if (typeof saved !== 'string') throw recovery;
  let account;
  try { account = preference.parse(store.decryptObject(saved)); }
  catch { throw recovery; }
  if (account.projectId !== project.id || account.provider !== provider) throw recovery;
  // The encrypted choice is a unique generation. A session from another
  // project, provider or earlier choice of the same account cannot match.
  let expected = project.policies[accessField];
  const isCurrent = () => {
    const current = ctx.repos.projects.findById(project.id);
    return current?.policies[field] === saved && current.policies[accessField] === expected;
  };
  const update = (session?: unknown) => {
    const next = session === undefined ? undefined : encryptedAccess(ctx, key, provider, session);
    ctx.repos.projects.updatePolicies(project.id, current => {
      if (current.policies[field] !== saved || current.policies[accessField] !== expected) {
        throw new Error('The project sign-in changed. Check your account and try again.');
      }
      return { ...current.policies, [accessField]: next };
    });
    if (next !== undefined) expected = next;
  };
  return {
    project: project.name, key, identity: account.identity, account: account.account, isCurrent,
    saveAccess: update, discardAccess: () => update(),
    readAccess: () => {
      const latest = ctx.repos.projects.findById(project.id);
      if (!latest || latest.policies[field] !== saved) throw recovery;
      const raw = latest.policies[accessField];
      if (raw === undefined) return;
      if (typeof raw !== 'string') throw recovery;
      let record;
      try { record = cached.parse(store.decryptObject(raw)); }
      catch { throw recovery; }
      if (record.key !== key || record.access.provider !== provider) throw recovery;
      const expires = record.access.expiresAt;
      const until = typeof expires === 'number' ? expires : Date.parse(expires);
      if (until > Date.now() + 60_000) return record.access;
    },
  };
}

/** A Git remote alone can point to a different app in the same repository. */
export async function loginProjectForCheckout(ctx: CommandContext) {
  const directories = currentWorkspaceDirectories() ?? [primaryWorkspaceDirectory()];
  if (directories.length !== 1) return null;
  return runWithWorkspaceDirectories(directories, async () => {
    const project = ctx.resolveProject({ readOnly: 'identity' });
    const named = readRepoSpecFile(directories[0])?.spec.project;
    return named && named !== project?.name ? null : project;
  });
}

/** Never substitute a machine default or expose a provider's opaque subject as a user name. */
export function projectLogins(ctx: CommandContext, project: Project) {
  function row(provider: LoginProvider) {
    let login, access;
    try {
      login = choice(ctx, project, provider);
      access = login.readAccess?.();
    }
    catch { return { status: 'unavailable' }; }
    if (!login.identity) return { status: 'default' };
    const current = access?.provider === 'azure' ? access.username : access?.provider === 'aws' ? access.identityArn : access?.email;
    const account = current ?? login.account;
    return { status: current ? 'signed_in' : 'selected', ...(account && { account }) };
  }
  return { project: project.name, projectId: project.id, cloudrun: row('cloudrun'), aws: row('aws'), azure: row('azure') };
}

/** Resolve lazily. A command using saved deployment access needs no personal login. */
export function withProjectLogin<T>(ctx: CommandContext, input: Record<string, unknown>, run: () => T): T {
  let project: Project | null | undefined;
  const choices = new Map<LoginProvider, OperatorLogin>();
  return operatorScope.run(provider => {
    if (project === undefined) {
      const plan = typeof input.planId === 'string' ? ctx.repos.runs.findById(input.planId) : null;
      const ref = typeof input.project === 'string' ? input.project.trim() : undefined;
      project = plan ? ctx.repos.projects.findById(plan.projectId) : ctx.resolveProject({ project: ref, readOnly: 'identity' });
      if (plan && (!project || (ref && ref !== project.name && ref !== project.id))) {
        throw new Error('Open the project that owns this plan and try again.');
      }
    }
    if (!project) return undefined;
    if (!choices.has(provider)) {
      const owner = project;
      const login = choice(ctx, owner, provider);
      login.isCurrent ??= () => {
        const current = ctx.repos.projects.findById(owner.id);
        const field = 'localLogin.' + provider;
        return !!current && current.policies[field] === owner.policies[field];
      };
      if (provider === 'cloudrun') {
        if (login.identity) login.googleToken = interactive => selectedGoogleToken(login, interactive);
        else {
          // Keyless operations can need several tokens during one command.
          const renewed = new Map<string | undefined, Promise<string>>();
          login.renewGoogleUser = email => {
            if (!renewed.has(email)) renewed.set(email, renewGoogleUser(email));
            return renewed.get(email)!;
          };
        }
      }
      choices.set(provider, login);
    }
    return choices.get(provider);
  }, run);
}

/** Sign-in cannot bootstrap, grant access, change a target or replay an approval. */
export async function chooseProjectLogin(ctx: CommandContext, project: Project, provider: LoginProvider) {
  const field = 'localLogin.' + provider;
  const save = (identity: string, account: string, session: unknown) => {
    const saved = ctx.secretStore.encryptObject({ projectId: project.id, provider, identity, account });
    const key = JSON.stringify([project.id, provider, saved]);
    const access = encryptedAccess(ctx, key, provider, session);
    ctx.repos.projects.updatePolicies(project.id, current => {
      if (current.policies[field] !== project.policies[field]) throw new Error('Another sign-in finished first. Choose your account again.');
      return { ...current.policies, [field]: saved, ['localAccess.' + provider]: access };
    });
    return { key, project: project.name, identity };
  };
  const context = { project: project.name };
  const done = (account: string) => commandSuccess({ project: project.name, provider, account, status: 'signed_in' });
  if (provider === 'cloudrun') return done(await chooseGoogleLogin(project.name, save));
  const remember = { key: JSON.stringify([project.id, provider, project.policies[field]]), save };
  // A Mac window closes its private server after one reply. A long-lived
  // chat can pick up a pending callback on a later call.
  const waitMs = requestingAgent() === 'Hypervibe Companion' ? 5 * 60_000 : undefined;
  const result = provider === 'aws'
    ? await signInToAws({ region: 'us-east-1', context, remember, waitMs })
    : await signInToAzure({ context, remember, waitMs });
  if (result.status === 'failed') return commandError('VALIDATION', result.message);
  if (result.status === 'waiting') return commandSuccess(result);
  return done('identityArn' in result.session ? result.session.identityArn : result.session.username);
}
