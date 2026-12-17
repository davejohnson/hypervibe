import type { Project } from '../domain/entities/project.entity.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { operatorLogin } from '../lib/operator-login.js';
import { projectGoogleLogin } from './project-login.js';
import { gcpConnectionScope, gcpCredentialsMatchProject } from '../domain/services/gcp-environment-target.js';
import { recaptchaAccessToken, type RecaptchaToken } from '../adapters/providers/gcp/recaptcha-connection.js';
import type { CommandContext } from './context.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { recaptchaProvider, scopedRecaptchaProject } from '../domain/spec/recaptcha.js';

/** A named environment supplies the scope directly. An explicit exact scope also works before local project setup. */
export function recaptchaConnectionScope(project: Project | null, environment?: string, scope?: string, ctx?: CommandContext): { scope: string } | { error: string } {
  const explicitProject = scopedRecaptchaProject(scope);
  const requested = explicitProject && scope?.toLowerCase();
  if (!project && !environment && requested) {
    if (!ctx) return { scope: requested };
    // The command may inherit a checkout's login or run without a checkout at all.
    const login = operatorLogin('cloudrun');
    const matches = ctx.repos.projects.findAllByGitRemoteUrl('https://github.com/' + requested.split('#')[0]);
    const owner = matches[0];
    const chosen = owner && projectGoogleLogin(ctx, owner);
    if (matches.length > 1 || (login?.identity ? owner?.name !== login.project : chosen?.accountSelected || chosen?.status === 'signed_in')) {
      return { error: 'Select the Hypervibe project for this repository to verify its Google sign-in.' };
    }
    if (!owner) return { scope: requested };
    project = owner;
  }
  const spec = project && new SpecStore().preview(project);
  const recorded = parseGitHubRepoFromRemote(project?.gitRemoteUrl)?.toLowerCase();
  const declared = parseGitHubRepoFromRemote(spec?.gitRemoteUrl)?.toLowerCase();
  if (project?.gitRemoteUrl && !recorded || spec?.gitRemoteUrl && !declared || recorded && declared && recorded !== declared) {
    return { error: 'The app repository and the saved project repository must match before connecting Google reCAPTCHA.' };
  }
  const repository = recorded ?? declared;
  const selected = environment ? spec?.environments[environment]?.recaptcha?.googleProjectId : explicitProject;
  if (!repository || !selected) return { error: 'Select the app project and its environment with a declared Google reCAPTCHA project, or give its exact repository#gcp:project scope.' };
  const exact = gcpConnectionScope(repository, selected);
  if (!scopedRecaptchaProject(exact) || scope && requested !== exact) {
    return { error: 'The connection scope must match this app repository and the Google project declared for the environment.' };
  }
  return { scope: exact };
}

export function recaptchaCredentialScopeProblem(credentials: Record<string, unknown>, scope?: string): string | undefined {
  const projectId = scopedRecaptchaProject(scope);
  if (credentials.type === 'service_account' && (!projectId ||
    !gcpCredentialsMatchProject({ projectId, credentials: JSON.stringify(credentials) }, projectId))) {
    return 'The private service account must identify the selected Google project.';
  }
}

/** No wildcard, global or other Google-project connection can identify this app's key operator. */
export async function resolveRecaptchaConnection(ctx: CommandContext, project: Project, googleProjectId: string): Promise<RecaptchaToken | { blocked: string } | undefined> {
  const repository = parseGitHubRepoFromRemote(project.gitRemoteUrl)?.toLowerCase();
  if (!repository) return { blocked: 'Select the app repository before connecting Google reCAPTCHA.' };
  const scope = gcpConnectionScope(repository, googleProjectId);
  if (scopedRecaptchaProject(scope) !== googleProjectId) return { blocked: 'Select the Google project declared for this environment.' };
  const connection = ctx.repos.connections.findByProviderAndScope(recaptchaProvider, scope);
  if (!connection) return undefined;
  if (connection.status !== 'verified') return { blocked: 'Verify the saved Google reCAPTCHA connection for this repository and project with hv_connections.' };
  try { return await recaptchaAccessToken(ctx.secretStore.decryptObject<unknown>(connection.credentialsEncrypted), googleProjectId); }
  catch { return { blocked: 'The saved Google reCAPTCHA connection could not authenticate for the selected project. Reconnect it with hv_connections.' }; }
}
