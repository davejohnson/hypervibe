import { z } from 'zod';
import { rotateSecrets, secretAgeNotes, secretAges } from '../application/secret-rotation.js';
import { collectOutsideKeys, revealGeneratedSecret } from '../application/engine-secrets.js';
import { localRepositoryFor } from '../application/local-repository.js';
import { isEngineManaged } from '../application/infrastructure-engine.js';
import type { CommandContext } from '../application/context.js';
import type { CommandRegistrar } from '../application/commands.js';
import { commandError, commandErrorFromUnknown, commandSuccess, continueWith, HvError, wrapCommandHandler, noSpec, CORRECT_CALL } from '../application/results.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Service } from '../domain/entities/service.entity.js';
import {
  SECRET_MANAGER_PROVIDERS,
} from '../domain/ports/secretmanager.port.js';
import { secretManagerRegistry } from '../domain/registry/secretmanager.registry.js';
import { connectionSetupOptions } from '../domain/services/connection-guidance.js';
import { getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { boundHostingServices, readHostingEnvVars } from '../domain/services/hosting-env.service.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { getProjectScopeHints } from '../domain/services/project-scope.js';
import { envField, projectField } from './schemas.js';
import { suppliedOptionNames } from '../application/command-options.js';

const REDACTED = '[redacted]';

async function managerAdapter(
  ctx: CommandContext,
  provider: (typeof SECRET_MANAGER_PROVIDERS)[number],
  project?: string
) {
  const connection = ctx.repos.connections.findByProvider(provider);
  if (!connection || connection.status !== 'verified') {
    throw new HvError('MISSING_CONNECTION', `No verified connection for ${provider}.`, {
      ...connectionSetupOptions(provider, { project }),
    });
  }
  const credentials = ctx.secretStore.decryptObject(connection.credentialsEncrypted);
  const adapter = secretManagerRegistry.createAdapter(provider, credentials);
  await adapter.connect(credentials);
  return adapter;
}

function githubRepoForProject(project: Project | null, repoArg?: string): { owner: string; repo: string } {
  const full = repoArg ?? (project ? parseGitHubRepoFromRemote(project.gitRemoteUrl) : null) ?? undefined;
  if (!full || !full.includes('/')) {
    throw new HvError('VALIDATION', 'Could not determine the GitHub repository.', {
      hint: 'Pass repo="owner/name" or set the project gitRemoteUrl.',
    });
  }
  const [owner, repo] = full.split('/');
  return { owner, repo };
}

function resolveHostingService(
  ctx: CommandContext,
  project: Project,
  environment: Environment,
  requestedService?: string
): { service: Service; selection?: string } {
  const stored = new Map(ctx.repos.services.findByProjectId(project.id).map(service => [service.name, service]));
  const explicit = requestedService && stored.get(requestedService);
  if (explicit) return { service: explicit };
  const spec = new SpecStore().inspect(project);
  const declared = new Map(Object.entries(spec?.environments[environment.name]?.services ?? {}));
  let serviceName = requestedService;
  let selection: string | undefined;
  if (!serviceName) {
    const displayName = environmentName(spec?.environmentNames, environment.name);
    const bindings = boundHostingServices(environment);
    const services = [...bindings.keys()].filter(name => stored.has(name) || declared.has(name)).sort();
    if (!services.length) throw new HvError('NOT_FOUND', `No deployed service found in ${displayName}.`);
    const web = services.filter(name => {
      const binding = bindings.get(name);
      const kind = binding?.workloadKind ?? declared.get(name)?.workloadKind ?? stored.get(name)?.buildConfig.workloadKind;
      return !binding?.jobName && kind === 'web';
    });
    serviceName = services.length === 1 ? services[0] : web.length === 1 ? web[0] : undefined;
    if (!serviceName) {
      const choices = new Intl.ListFormat('en', { type: 'disjunction' }).format(services);
      throw new HvError('VALIDATION', `Which service should I check in ${displayName}, ${choices}?`, {
        details: { environment: displayName, services },
        agentInstruction: { action: 'ask_user', message: 'Ask the user which listed service to check. Wait for their choice before retrying with service.' },
      });
    }
    const reason = services.length === 1 ? 'only deployed service available for this read' : 'only web service';
    selection = `Hypervibe selected ${serviceName} in ${displayName} automatically because it is the ${reason}.`;
  }
  const service = stored.get(serviceName);
  if (service) return { service, selection };
  const serviceSpec = declared.get(serviceName);
  if (!serviceSpec) throw new HvError('NOT_FOUND', `Service not found: ${serviceName}`);
  const timestamp = new Date(0);
  return {
    selection,
    service: {
      id: `desired:${project.id}:${serviceName}`,
      projectId: project.id,
      name: serviceName,
      buildConfig: { ...serviceSpec },
      envVarSpec: {},
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  };
}

export function registerHvSecretsTools(commands: CommandRegistrar, ctx: CommandContext): void {
  commands.register(
    'hv_secrets',
    'Secret read modes: {} or {project} lists sources; {provider,pathPrefix?} lists one manager; {provider,path,key?,version?} checks one manager value; {include:["github"],project?,repo?} lists GitHub Actions names; {project?,env,service?,key?} inspects masked hosting variables. Hosting mode requires explicit env. Values and private fingerprints are never returned. {project?,env,action:"collect",key?|keys?,purpose?} opens one private page where the user reviews an available dotenv file or pastes a key for an OpenTofu-managed environment (Google Cloud, AWS or Azure; saved to Secret Manager, Parameter Store or Key Vault), each with a link to the issuing service\'s key page and a live check where known; values go straight to the environment\'s secret store, never through chat. Without key/keys it asks for every declared or imported key that has no value yet. Then run hv_launch to roll services onto them.',
    {
      project: projectField.describe('Optional Hypervibe project name/id for validated context. Project-only still lists sources. Omit to use no project context for source/manager lists or auto-detect only in GitHub/hosting modes.'),
      action: z.enum(['collect', 'rotate', 'ages', 'reveal']).optional().describe('OpenTofu-managed environments. reveal: with env and key, opens a local page where the user copies one secret Hypervibe generated for their app (for example to give another app access); the value goes to their browser only and is never returned here. collect: one local page to add the missing outside keys (or the given key/keys). rotate: replace the rotatable secrets in env (or the selected key/keys) now. Default rotation skips immutable secrets. Selecting one blocks the request. For rotatable secrets: new generated values, a no-downtime database login change, one local page for all third-party keys, services moved onto them, old versions disabled. Call again after any stop; it resumes. ages: read-only list of each secret, its kind and age.'),
      keys: z.array(z.string().min(1)).optional().describe('action="rotate": only these settings (default: all rotatable). action="collect": these keys (default: every missing one).'),
      generateInternal: z.boolean().optional().describe('Compatibility option for action="rotate". Only secrets explicitly declared with ownership="hypervibe" for this environment are generated; that happens automatically. Keys without that ownership require a replacement from their issuer.'),
      confirmActions: z.array(z.string().min(1)).optional().describe('action="rotate": exact confirmActions from a needs_confirmation result, after the user approved them.'),
      purpose: z.string().max(160).optional().describe('action="collect": why the value is needed, as a phrase after "to", shown on the page.'),
      env: envField.describe('Exact environment for hosting-variable inspection. Required for hosting reads; never inferred from project alone.'),
      key: z.string().min(1).optional().describe('Hosting variable name or key within a manager secret. For collect, name a runtime key to review its value even when it already has one.'),
      provider: z.enum(SECRET_MANAGER_PROVIDERS).optional(),
      path: z.string().min(1).optional().describe('Secret-manager path'),
      version: z.string().min(1).optional().describe('Secret-manager version'),
      service: z.string().trim().min(1).optional().describe('Hosting service name. Omit to select the sole deployed service or unique web service. Otherwise ask the user. Name any automatic selection in your reply.'),
      pathPrefix: z.string().min(1).optional().describe('With provider and no path: restrict listed manager paths'),
      include: z.array(z.literal('github')).optional().describe('Also list GitHub Actions secret names'),
      repo: z.string().min(1).optional().describe('GitHub owner/name; defaults to the project git remote'),
    },
    wrapCommandHandler(async ({ project: projectRef, env, key, provider, path, version, service, pathPrefix, include, repo, action, purpose, keys, confirmActions, generateInternal }) => {
      if (action === 'rotate' || action === 'ages') {
        if (!env) throw new HvError('VALIDATION', `action="${action}" requires env.`, { agentInstruction: CORRECT_CALL });
        const project = ctx.resolveProjectOrThrow({ project: projectRef });
        if (action === 'ages') {
          const specResult = new SpecStore().get(project);
          if (!specResult) throw noSpec(project.name);
          const ages = await secretAges(ctx, project, specResult.spec, env);
          if ('blocked' in ages) return commandError('VALIDATION', ages.blocked);
          return commandSuccess(ages, { hint: secretAgeNotes(ages).summary });
        }
        const requested = [...(key ? [key] : []), ...(keys ?? [])];
        const rotated = await rotateSecrets(ctx, { project, environmentName: env, ...(requested.length ? { keys: requested } : {}), ...(confirmActions?.length ? { confirmActions } : {}), ...(generateInternal ? { generateInternal } : {}) });
        if (rotated.status === 'blocked') return commandError('VALIDATION', rotated.message);
        if (rotated.status === 'needs_input') {
          return commandSuccess(rotated, { hint: 'Tell the user the page for the new keys is open in their browser (give the link). Call action="rotate" again after they finish.',
            agentInstruction: { action: 'ask_user', message: 'Ask the user to create and paste each new key on the page that opened, then continue.' } });
        }
        if (rotated.status === 'rotated') return commandSuccess(rotated, { hint: rotated.message, next: ['hv_status', 'hv_health'] });
        if (rotated.status === 'unverified') return commandSuccess(rotated, { hint: rotated.message, next: ['hv_health', 'hv_secrets'] });
        return commandSuccess(rotated, { hint: 'The rollout stopped for a decision; show it to the user, then call action="rotate" again with what they approved.', next: ['hv_secrets'] });
      }
      if (action === 'reveal') {
        if (!env) throw new HvError('VALIDATION', 'action="reveal" requires env.', { agentInstruction: CORRECT_CALL });
        const requested = [...(key ? [key] : []), ...(keys ?? [])];
        if (requested.length !== 1) throw new HvError('VALIDATION', 'action="reveal" shows one secret at a time: pass exactly one key.', { agentInstruction: CORRECT_CALL });
        const project = ctx.resolveProjectOrThrow({ project: projectRef });
        const specResult = new SpecStore().get(project);
        if (!specResult) throw noSpec(project.name);
        if (!isEngineManaged(specResult.spec.environments[env])) throw new HvError('VALIDATION', `${env} is not an OpenTofu-managed environment.`);
        const revealed = await revealGeneratedSecret(ctx, { project, spec: specResult.spec, environmentName: env, key: requested[0]! });
        if (revealed.status === 'blocked') return commandError('VALIDATION', revealed.message);
        return commandSuccess(revealed, {
          hint: revealed.status === 'viewed'
            ? `The user copied ${revealed.key} on the local page. The value was not returned to you; do not ask for it.`
            : 'Tell the user the page is open in their browser and give them the link. The value is shown only there; never ask them to paste it into chat.',
        });
      }
      if (action === 'collect') {
        if (!env) throw new HvError('VALIDATION', 'action="collect" requires env.', { agentInstruction: CORRECT_CALL });
        const project = ctx.resolveProjectOrThrow({ project: projectRef });
        const specResult = new SpecStore().get(project);
        if (!specResult) throw noSpec(project.name);
        if (!isEngineManaged(specResult.spec.environments[env])) throw new HvError('VALIDATION', `${env} is not an OpenTofu-managed environment.`);
        const environment = ctx.repos.environments.findByProjectAndName(project.id, env);
        const imported = (environment?.platformBindings as { engine?: { importedSecrets?: string[] } } | undefined)?.engine?.importedSecrets;
        const requested = [...(key ? [key] : []), ...(keys ?? [])];
        const result = await collectOutsideKeys(ctx, { project, spec: specResult.spec, environmentName: env, ...(imported ? { importedSecrets: imported } : {}),
          ...(requested.length ? { keys: requested } : {}), ...(purpose ? { purpose } : {}),
          ...(localRepositoryFor(project, specResult.source) ? { sourceDirectory: localRepositoryFor(project, specResult.source)! } : {}) });
        if (result.status === 'blocked') return commandError('VALIDATION', result.message, result.nextCall && continueWith(result.nextCall));
        if (result.status === 'collected') {
          return commandSuccess(result, { hint: result.keys.length
            ? `Saved ${result.keys.join(', ')}. Run hv_launch env="${env}" (or hv_plan scope="infrastructure" and hv_apply) to move its services onto them.`
            : `Every key ${env} needs already has a value.`, next: ['hv_launch'] });
        }
        return commandSuccess(result, { hint: 'Tell the user the page is open in their browser and give them the link. Call again after they finish.',
          agentInstruction: { action: 'ask_user', message: 'Ask the user to add each key on the page that opened (never in chat), then continue.' } });
      }
      const selectedProject = projectRef
        ? ctx.resolveProjectOrThrow({ project: projectRef })
        : null;
      const managerLookup = path !== undefined || version !== undefined || (provider !== undefined && key !== undefined);
      if (managerLookup) {
        const incompatible = suppliedOptionNames({ env, service, pathPrefix, include, repo });
        if (incompatible.length > 0) {
          throw new HvError('VALIDATION', `Manager value lookup received options for another secret mode: ${incompatible.join(', ')}.`, { agentInstruction: CORRECT_CALL });
        }
        if (!provider || !path) throw new HvError('VALIDATION', 'provider and path must be passed together.', { agentInstruction: CORRECT_CALL });
        const secret = await (await managerAdapter(ctx, provider, selectedProject?.name)).getSecret(path, key, version);
        return commandSuccess({
          secretRef: `${provider}://${path}${key ? `#${key}` : ''}${version ? `@${version}` : ''}`,
          value: REDACTED,
          present: secret.value.length > 0,
          version: secret.version,
        });
      }

      if (provider || pathPrefix !== undefined || include !== undefined || repo !== undefined) {
        const incompatible = suppliedOptionNames({ env, service, key });
        if (incompatible.length > 0) {
          throw new HvError('VALIDATION', `Secret listing received hosting lookup options: ${incompatible.join(', ')}.`, {
            hint: 'Remove the listed options to enumerate names, or remove provider/include/repo/pathPrefix and pass env for masked hosting-variable inspection.',
          });
        }
        return listSecrets({ selectedProject, provider, pathPrefix, include, repo });
      }

      const hostingLookup = env !== undefined || key !== undefined || service !== undefined;
      if (!hostingLookup) {
        const sources = [...SECRET_MANAGER_PROVIDERS, 'github'].map((source) => {
          const connections = ctx.repos.connections.findAllByProvider(source);
          return {
            source,
            status: connections.some((connection) => connection.status === 'verified')
              ? 'verified'
              : connections.length > 0 ? 'unverified' : 'missing',
          };
        });
        return commandSuccess({
          ...(selectedProject ? { project: { id: selectedProject.id, name: selectedProject.name } } : {}),
          sources,
        }, {
          hint: 'Pass provider to list manager paths, include=["github"] plus project/repo to list GitHub names, or project/env/service to inspect masked hosting variables.',
        });
      }

      if (!env?.trim()) {
        throw new HvError('VALIDATION', 'env is required for hosting-variable inspection.', {
          hint: 'Pass project (optional), env (required), and optional service/key. Use project alone to list secret sources.',
        });
      }

      const project = selectedProject ?? ctx.resolveProjectOrThrow();
      const environment = ctx.resolveEnvironmentOrThrow(project, env);
      const { service: targetService, selection } = resolveHostingService(ctx, project, environment, service);
      const message = (text: string) => selection ? `${selection} ${text}` : text;
      let result;
      try {
        result = await readHostingEnvVars({ project, environment, service: targetService });
      } catch (error) {
        if (!selection) throw error;
        const failure = commandErrorFromUnknown(error);
        if (!failure.error) return failure;
        return commandError(failure.error.code, message(failure.error.message), {
          ...failure, details: failure.error.details,
        });
      }
      if (!result.success) {
        if (result.connectionUnavailable) {
          const scope = getProjectScopeHints(project)
            .find((hint) => !hint.includes('://') && !hint.includes('github.com/'));
          return commandError('MISSING_CONNECTION', message(result.error), {
            ...connectionSetupOptions(result.provider, { project: project.name, scope }),
          });
        }
        return commandError('PROVIDER_ERROR', message(result.error));
      }
      const presentNames = [...new Set([...Object.keys(result.variables), ...(result.unresolvedKeys ?? [])])].sort();
      if (key && !presentNames.includes(key)) {
        return commandError('NOT_FOUND', selection ? message(`Variable ${key} is not set.`) : `Variable ${key} not set for ${targetService.name} in ${environment.name}.`, {
          details: { available: presentNames },
        });
      }
      const names = key ? [key] : presentNames;
      return commandSuccess({
        environment: environment.name,
        service: targetService.name,
        vars: Object.fromEntries(names.map((name) => [name, REDACTED])),
        ...(result.unresolvedKeys?.some(name => names.includes(name)) ? { unresolvedKeys: result.unresolvedKeys.filter(name => names.includes(name)) } : {}),
      }, { hint: selection });
    })
  );

  async function listSecrets({
    selectedProject,
    provider,
    pathPrefix,
    include,
    repo,
  }: {
    selectedProject: Project | null;
    provider?: (typeof SECRET_MANAGER_PROVIDERS)[number];
    pathPrefix?: string;
    include?: 'github'[];
    repo?: string;
  }) {
      if (!provider && !include?.includes('github')) {
        throw new HvError('VALIDATION', 'Pass provider to list manager paths or include=["github"].');
      }
      const sections: Record<string, unknown> = {};
      if (provider) {
        const secrets = await (await managerAdapter(ctx, provider, selectedProject?.name)).listSecrets(pathPrefix);
        sections.manager = {
          provider,
          count: secrets.length,
          secrets: secrets.map(({ path, keys }) => ({ path, keys })),
        };
      }
      if (include?.includes('github')) {
        const project = selectedProject ?? (repo ? null : ctx.resolveProjectOrThrow());
        const { owner, repo: repoName } = githubRepoForProject(project, repo);
        const gh = getGitHubAdapter(`${owner}/${repoName}`);
        if ('error' in gh) {
          return commandError('MISSING_CONNECTION', gh.error, {
            ...connectionSetupOptions('github', {
              project: project?.name,
              scope: `${owner}/${repoName}`,
            }),
          });
        }
        const secrets = await gh.adapter.listSecrets(owner, repoName);
        sections.github = {
          repository: `${owner}/${repoName}`,
          secrets: secrets.secrets.map((secret) => secret.name),
        };
      }
      return commandSuccess(sections);
  }
}
