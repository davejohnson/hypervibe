import { z } from 'zod';
import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { operatorScope, type LoginProvider, type OperatorLogin } from '../lib/operator-login.js';
import { awsSignIns, signInToAws } from './aws-sign-in.js';
import { azureSignIns, signInToAzure } from './azure-sign-in.js';
import { awsName, keepOnlySignIns, removeSignIn, savedSignInName } from './saved-sign-ins.js';
import { chooseGoogleLogin, currentGoogleLogin, forgetGoogleLogin, renewGoogleUser, selectedGoogleToken, signInGoogleForCommand } from '../adapters/providers/gcp/google-operator-login.js';
import { commandError, commandSuccess } from './results.js';

const preference = z.object({
  projectId: z.string(),
  provider: z.string(),
  identity: z.string().min(1),
  account: z.string().min(1).optional(),
});

/** Remembers a login that finished in the browser after a link-in-chat call already returned waiting, until the next login call reports it. */
const completedLogins = new Map<string, { policy: string; account: string; expiresAt: number }>();
const COMPLETED_LOGIN_TTL_MS = 5 * 60_000;
const completedKey = (projectId: string, provider: LoginProvider) => `${projectId}:${provider}`;
// Switching accounts and renewing the current one own independent browser attempts.
const choiceKey = (project: Project, provider: LoginProvider) =>
  'choose:' + JSON.stringify([project.id, provider, project.policies['localLogin.' + provider]]);

export function resetCompletedProjectLogins(): void {
  completedLogins.clear();
}

function choice(ctx: CommandContext, project: Project, provider: LoginProvider): OperatorLogin {
  const saved = project.policies['localLogin.' + provider];
  const key = JSON.stringify([project.id, provider, saved]);
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl) ?? undefined;
  if (saved === undefined) return { project: project.name, ...(repository ? { repository } : {}), key };
  const store = ctx.secretStore;
  const recovery = new Error(`Choose your account for this project again with hv_connections action="login" provider="${provider}" project=${JSON.stringify(project.name)}.`);
  if (typeof saved !== 'string') throw recovery;
  let account;
  try { account = preference.parse(store.decryptObject(saved)); }
  catch { throw recovery; }
  if (account.projectId !== project.id || account.provider !== provider) throw recovery;
  const label = account.account ?? (provider === 'aws' ? awsName(account.identity) : undefined);
  return {
    project: project.name,
    ...(repository ? { repository } : {}),
    key,
    identity: account.identity,
    ...(label ? { account: label } : {}),
  };
}

/** A remembered Google ID does not establish a current session or email. */
export function projectGoogleLogin(ctx: CommandContext, project: Project | null) {
  const login = project && choice(ctx, project, 'cloudrun');
  const session = login && currentGoogleLogin(login);
  return session ? { status: 'signed_in', account: session.email }
    : { status: 'not_signed_in', accountSelected: Boolean(login?.identity) };
}

/** Resolve lazily. A command using saved deployment access needs no personal login. */
export function withProjectLogin<T>(ctx: CommandContext, input: Record<string, unknown>, run: () => T): T {
  let project: Project | null | undefined;
  const choices = new Map<LoginProvider, OperatorLogin>();
  return operatorScope.run(provider => {
    if (project === undefined) {
      const runId = typeof input.planId === 'string' ? input.planId : typeof input.runId === 'string' ? input.runId : undefined;
      const plan = runId ? ctx.repos.runs.findById(runId) : null;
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
      login.isCurrent = () => {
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
            if (!renewed.has(email)) renewed.set(email, renewGoogleUser(email, login));
            return renewed.get(email)!;
          };
          login.signInGoogle = () => signInGoogleForCommand(login);
        }
      }
      choices.set(provider, login);
    }
    return choices.get(provider);
  }, run);
}

export type ProjectSignIn = { status: 'signed_in'; account: string } | { status: 'sign_in_needed'; account?: string } | { status: 'no_account' };

/**
 * For each cloud, the account this project chose on this computer and whether its saved sign-in
 * still works. Reads the saved record only, so it is right after a restart and opens nothing.
 */
export function projectSignIns(ctx: CommandContext, project: Project): Record<'gcp' | 'aws' | 'azure', ProjectSignIn> {
  const read = (provider: LoginProvider): ProjectSignIn => {
    let login: OperatorLogin;
    // An unreadable choice is repaired the same way as an ended sign-in: by signing in.
    try { login = choice(ctx, project, provider); } catch { return { status: 'sign_in_needed' }; }
    if (!login.identity) return { status: 'no_account' };
    const account = savedSignInName(provider, login.identity);
    if (account) return { status: 'signed_in', account };
    return { status: 'sign_in_needed', ...(login.account ? { account: login.account } : {}) };
  };
  return { gcp: read('cloudrun'), aws: read('aws'), azure: read('azure') };
}

/** Deletes the saved sign-in for the project's account on this computer. The account choice stays, so signing in again offers the same account. */
export function signOutProjectLogin(ctx: CommandContext, project: Project, provider: LoginProvider) {
  completedLogins.delete(completedKey(project.id, provider));
  const login = choice(ctx, project, provider);
  if (!login.identity) return commandError('VALIDATION', `No ${provider} account is chosen for ${project.name}, so nothing is saved to sign out of.`);
  for (const attempt of [login, { ...login, key: choiceKey(project, provider) }]) {
    if (provider === 'azure') azureSignIns.forget(attempt);
    else if (provider === 'aws') awsSignIns.forget(attempt);
    else forgetGoogleLogin(attempt);
  }
  removeSignIn(provider, login.identity);
  // Deleting the only copy ends the sign-in here. Entra and AWS cannot revoke one sign-in, and revoking
  // at Google could end the same person's sign-in on their other computers.
  return commandSuccess({ project: project.name, provider, status: 'signed_out' }, {
    hint: 'The saved sign-in is deleted from this computer. Every project using this account asks you to sign in again at its next command.' });
}

/** Sign-in cannot bootstrap, grant access, change a target or replay an approval. */
export async function chooseProjectLogin(ctx: CommandContext, project: Project, provider: LoginProvider) {
  const field = 'localLogin.' + provider;
  const doneKey = completedKey(project.id, provider);
  const done = (account: string) => commandSuccess({ project: project.name, provider, account, status: 'signed_in' });
  const recent = completedLogins.get(doneKey);
  if (recent && recent.expiresAt > Date.now() && project.policies[field] === recent.policy) {
    completedLogins.delete(doneKey);
    return done(recent.account);
  }
  completedLogins.delete(doneKey);
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl) ?? undefined;
  const save = (identity: string, account?: string) => {
    const label = account ?? (provider === 'aws' ? awsName(identity) : undefined);
    const saved = ctx.secretStore.encryptObject({ projectId: project.id, provider, identity, ...(label ? { account: label } : {}) });
    ctx.repos.projects.updatePolicies(project.id, current => {
      if (current.policies[field] !== project.policies[field]) throw new Error('Another sign-in finished first. Choose your account again.');
      return { ...current.policies, [field]: saved };
    });
    // The account this project left, or one a deleted project used, may now be nobody's.
    keepOnlySignIns(provider, [identity, ...ctx.repos.projects.findAll().flatMap(other => {
      try { return other.id === project.id ? [] : [choice(ctx, other, provider).identity ?? []].flat(); } catch { return []; }
    })]);
    completedLogins.set(doneKey, { policy: saved, account: provider === 'aws' ? identity : (label ?? identity), expiresAt: Date.now() + COMPLETED_LOGIN_TTL_MS });
    return {
      key: JSON.stringify([project.id, provider, saved]),
      project: project.name,
      ...(repository ? { repository } : {}),
      identity,
      ...(label ? { account: label } : {}),
    };
  };
  const context = { project: project.name, ...(repository ? { repository } : {}) };
  const remember = { key: choiceKey(project, provider), save };
  if (provider === 'cloudrun') {
    const result = await chooseGoogleLogin(context, remember);
    if (result.status === 'failed') return commandError('VALIDATION', result.message);
    if (result.status === 'waiting') return commandSuccess({ ...result, project: project.name, provider });
    completedLogins.delete(doneKey);
    return done(result.account);
  }
  const result = provider === 'aws'
    ? await signInToAws({ region: 'us-east-1', context, remember })
    : await signInToAzure({ context, remember });
  if (result.status === 'failed') return commandError('VALIDATION', result.message);
  if (result.status === 'waiting') return commandSuccess({ ...result, project: project.name, provider });
  completedLogins.delete(doneKey);
  return done('identityArn' in result.session ? result.session.identityArn : result.session.username);
}
