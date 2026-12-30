import { z } from 'zod';
import { collectOutsideKeys, revealGeneratedSecret } from '../application/engine-secrets.js';
import { copyOutsideKey } from '../application/engine-key-copy.js';
import { localRepositoryFor } from '../application/local-repository.js';
import { isEngineManaged } from '../application/infrastructure-engine.js';
import type { CommandContext } from '../application/context.js';
import type { CommandRegistrar } from '../application/commands.js';
import { CREDENTIAL_HANDOFF, commandError, commandErrorFromUnknown, commandSuccess, continueWith, HvError, wrapCommandHandler, noSpec, CORRECT_CALL } from '../application/results.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Service } from '../domain/entities/service.entity.js';
import { missingOptionalProviderPlugin } from '../domain/registry/optional-provider-plugins.js';
import { secretManagerRegistry } from '../domain/registry/secretmanager.registry.js';
import { collectSecretStrings, redactExactValues } from '../utils/redact-exact-values.js';
import { redactSensitiveString } from '../utils/redact-sensitive-string.js';
import { connectionFailureOptions } from '../domain/services/connection-guidance.js';
import { requireVerifiedConnection } from '../application/spec-connections.js';
import { getGitHubAdapter } from '../domain/services/github-ops.service.js';
import { boundHostingServices, readHostingEnvVars, workerIdentityConflict } from '../domain/services/hosting-env.service.js';
import { hostingWorkloadTarget, parseHostingBindings } from '../domain/ports/hosting.port.js';
import { environmentName } from '../domain/spec/environment-names.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import { projectConnectionContext } from '../domain/services/project-scope.js';
import { envField, projectField } from './schemas.js';
import { suppliedOptionNames } from '../application/command-options.js';

const REDACTED = '[redacted]';

async function managerAdapter(
  ctx: CommandContext,
  provider: string,
  project?: string
) {
  const missingPlugin = missingOptionalProviderPlugin(
    provider,
    (name) => `Reading ${name} secrets`
  );
  if (missingPlugin) {
    throw new HvError('UNSUPPORTED', missingPlugin.message, {
      details: { pluginMissing: true, package: missingPlugin.packageName },
      hint: missingPlugin.message,
    });
  }
  if (!secretManagerRegistry.has(provider)) {
    const available = secretManagerRegistry.names();
    throw new HvError('VALIDATION', `Unknown secret manager provider "${provider}".`, {
      hint: available.length > 0 ? `Available secret managers: ${available.join(', ')}.` : 'No secret managers are currently registered.',
    });
  }
  const connection = requireVerifiedConnection(ctx, provider, project);
  const credentials = ctx.secretStore.decryptObject(connection.credentialsEncrypted);
  const secrets = collectSecretStrings(credentials);
  try {
    const adapter = secretManagerRegistry.createAdapter(provider, credentials);
    await adapter.connect(credentials);
    return { adapter, secrets };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new HvError('PROVIDER_ERROR', redactSensitiveString(redactExactValues(msg, secrets)));
  }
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
    if (!services.length) {
      if (Object.values(parseHostingBindings(environment).services ?? {}).some(binding => binding.workerPoolName && !hostingWorkloadTarget(binding))) {
        throw new HvError('VALIDATION', workerIdentityConflict);
      }
      throw new HvError('NOT_FOUND', `No deployed service found in ${displayName}.`);
    }
    const web = services.filter(name => {
      const binding = bindings.get(name);
      const kind = binding?.workloadKind ?? declared.get(name)?.workloadKind ?? stored.get(name)?.buildConfig.workloadKind;
      return hostingWorkloadTarget(binding)?.kind === 'services' && kind === 'web';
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
    'Inspect or privately collect/reveal secrets (values and fingerprints are never returned). Read modes: {} or {project} lists sources; {provider,pathPrefix?} lists a manager; {provider,path,key?,version?} checks one entry; {include:["github"]} lists GitHub Actions secret names; {project?,env,service?,key?} inspects masked hosting vars (Hosting mode requires explicit env). action="collect" opens a local page to save external keys directly to the cloud secret store (GCP/AWS/Azure); action="reveal" lets the user copy one Hypervibe-generated secret privately. Use action="copy" with project, fromEnv, env and key for owner-approved reuse of one outside key between Google Cloud environments of the same app.',
    {
      project: projectField.describe('Optional Hypervibe project name/id for validated context. Project-only still lists sources. Omit to use no project context for source/manager lists or auto-detect only in GitHub/hosting modes.'),
      action: z.enum(['collect', 'reveal', 'copy']).optional().describe('collect: privately save outside keys. reveal: show one generated key to its owner. copy: review copying one declared outside key between this app’s Google Cloud environments into an empty destination.'),
      fromEnv: envField.describe('For copy only, the source environment. Pass project, fromEnv, env (destination) and key. The owner approves on a private page.'),
      keys: z.array(z.string().min(1)).optional().describe('Outside keys to collect. Omit to collect every missing key.'),
      purpose: z.string().max(160).optional().describe('action="collect": why the value is needed, as a phrase after "to", shown on the page.'),
      env: envField.describe('Exact environment for hosting-variable inspection. Required for hosting reads; never inferred from project alone.'),
      key: z.string().min(1).optional().describe('Hosting variable name or key within a manager secret. For collect, name a runtime key to review its value even when it already has one.'),
      provider: z.string().trim().min(1).optional().describe('Registered secret manager provider (e.g. aws-secrets, stripe-projects, or an installed secret-manager plugin)'),
      path: z.string().min(1).optional().describe('Secret-manager path'),
      version: z.string().min(1).optional().describe('Secret-manager version'),
      service: z.string().trim().min(1).optional().describe('Hosting service name. Omit to select the sole deployed service or unique web service. Otherwise ask the user. Name any automatic selection in your reply.'),
      pathPrefix: z.string().min(1).optional().describe('With provider and no path: restrict listed manager paths'),
      include: z.array(z.literal('github')).optional().describe('Also list GitHub Actions secret names'),
      repo: z.string().min(1).optional().describe('GitHub owner/name; defaults to the project git remote'),
    },
    wrapCommandHandler(async ({ project: projectRef, env, key, provider, path, version, service, pathPrefix, include, repo, action, purpose, keys, fromEnv }) => {
      if (action === 'copy' || fromEnv !== undefined) {
        if (action !== 'copy' || !projectRef || !env || !fromEnv || !key
          || suppliedOptionNames({ provider, path, version, service, pathPrefix, include, repo, purpose, keys }).length) {
          throw new HvError('VALIDATION', 'Use action="copy" with only project, fromEnv, env and key.', { agentInstruction: CORRECT_CALL });
        }
        const project = ctx.resolveProjectOrThrow({ project: projectRef });
        const result = await copyOutsideKey(ctx, { project, env, fromEnv, key });
        if (result.status === 'blocked') return commandError('VALIDATION', result.message);
        return result.status === 'collected' ? commandSuccess(result, { next: ['hv_plan'] })
          : commandSuccess(result, { agentInstruction: { action: 'ask_user', message: `Share the private link to approve copying ${key} from ${fromEnv} to ${env}. After approval, run hv_plan for ${env}. ${CREDENTIAL_HANDOFF}` } });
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
          ...(revealed.status === 'waiting' && {
            agentInstruction: { action: 'ask_user', message: `Only the user may view the secret. Share the private link if present. ${CREDENTIAL_HANDOFF}` },
          }),
          hint: revealed.status === 'viewed'
            ? `The user copied ${revealed.key} on the local page. The value was not returned to you; do not ask for it.`
            : 'Share the private link in chat so the user can copy the secret in their browser. The value is shown only there; never ask them to paste it into chat.',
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
        return commandSuccess(result, { hint: result.message });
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
        const { adapter, secrets } = await managerAdapter(ctx, provider, selectedProject?.name);
        let secret;
        try {
          secret = await adapter.getSecret(path, key, version);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new HvError('PROVIDER_ERROR', redactSensitiveString(redactExactValues(msg, secrets)));
        }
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
        const sources = [...new Set([...secretManagerRegistry.names(), 'github'])].map((source) => {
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
          return commandError('MISSING_CONNECTION', message(result.error),
            connectionFailureOptions(result, result.provider, projectConnectionContext(project)));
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
    provider?: string;
    pathPrefix?: string;
    include?: 'github'[];
    repo?: string;
  }) {
      if (!provider && !include?.includes('github')) {
        throw new HvError('VALIDATION', 'Pass provider to list manager paths or include=["github"].');
      }
      const sections: Record<string, unknown> = {};
      if (provider) {
        const { adapter, secrets } = await managerAdapter(ctx, provider, selectedProject?.name);
        let secretsList;
        try {
          secretsList = await adapter.listSecrets(pathPrefix);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new HvError('PROVIDER_ERROR', redactSensitiveString(redactExactValues(msg, secrets)));
        }
        sections.manager = {
          provider,
          count: secretsList.length,
          secrets: secretsList.map(({ path, keys }) => ({ path, keys })),
        };
      }
      if (include?.includes('github')) {
        const project = selectedProject ?? (repo ? null : ctx.resolveProjectOrThrow());
        const { owner, repo: repoName } = githubRepoForProject(project, repo);
        const gh = getGitHubAdapter(`${owner}/${repoName}`);
        if ('error' in gh) {
          return commandError('MISSING_CONNECTION', gh.error,
            connectionFailureOptions(gh, 'github', { project: project?.name, scope: `${owner}/${repoName}` }));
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
