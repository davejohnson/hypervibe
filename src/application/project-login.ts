import { z } from 'zod';
import type { CommandContext } from './context.js';
import type { Project } from '../domain/entities/project.entity.js';
import { operatorScope, type LoginProvider, type OperatorLogin } from '../lib/operator-login.js';
import { awsSignIns, signInToAws } from './aws-sign-in.js';
import { azureSignIns, signInToAzure } from './azure-sign-in.js';
import { chooseGoogleLogin, currentGoogleLogin, renewGoogleUser, selectedGoogleToken } from '../adapters/providers/gcp/google-operator-login.js';
import { commandError, commandSuccess } from './results.js';

const preference = z.object({ projectId: z.string(), provider: z.string(), identity: z.string().min(1), account: z.string().min(1).optional() });

function choice(ctx: CommandContext, project: Project, provider: LoginProvider): OperatorLogin & { account?: string } {
  const saved = project.policies['localLogin.' + provider];
  const key = JSON.stringify([project.id, provider, saved]);
  if (saved === undefined) return { project: project.name, key };
  const store = ctx.secretStore;
  const recovery = new Error(`Choose your account for this project again with hv_connections action="login" provider="${provider}" project=${JSON.stringify(project.name)}.`);
  if (typeof saved !== 'string') throw recovery;
  let account;
  try { account = preference.parse(store.decryptObject(saved)); }
  catch { throw recovery; }
  if (account.projectId !== project.id || account.provider !== provider) throw recovery;
  return { project: project.name, key, identity: account.identity, account: account.account };
}

/** Never substitute a machine default or expose a provider's opaque subject as a user name. */
export function projectLogins(ctx: CommandContext, project: Project) {
  function row(provider: LoginProvider) {
    let login;
    try { login = choice(ctx, project, provider); }
    catch { return { status: 'unavailable' }; }
    if (!login.identity) return { status: 'default' };
    const current = provider === 'cloudrun' ? currentGoogleLogin(login)?.email
      : provider === 'aws' ? awsSignIns.current(login)?.identityArn : azureSignIns.current(login)?.username;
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
  const save = (identity: string, account?: string) => {
    const saved = ctx.secretStore.encryptObject({ projectId: project.id, provider, identity, account });
    ctx.repos.projects.updatePolicies(project.id, current => {
      if (current.policies[field] !== project.policies[field]) throw new Error('Another sign-in finished first. Choose your account again.');
      return { ...current.policies, [field]: saved };
    });
    return { key: JSON.stringify([project.id, provider, saved]), project: project.name, identity };
  };
  const context = { project: project.name };
  const done = (account: string) => commandSuccess({ project: project.name, provider, account, status: 'signed_in' });
  if (provider === 'cloudrun') return done(await chooseGoogleLogin(project.name, save));
  const remember = { key: JSON.stringify([project.id, provider, project.policies[field]]), save };
  const result = provider === 'aws'
    ? await signInToAws({ region: 'us-east-1', context, remember })
    : await signInToAzure({ context, remember });
  if (result.status === 'failed') return commandError('VALIDATION', result.message);
  if (result.status === 'waiting') return commandSuccess(result);
  return done('identityArn' in result.session ? result.session.identityArn : result.session.username);
}
