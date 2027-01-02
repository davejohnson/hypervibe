import { traceRequest } from '../application/request-trace.js';
import { getPluginLogSource, getPluginLogSources, toSharedOptionalLogOption } from '../plugin/registry.js';
import { createPluginReadContext } from '../plugin/runtime-context.js';
import type { CommandRegistrar } from '../application/commands.js';
import { z } from 'zod';
import { detectProviderName } from '../domain/services/provider-logs.service.js';
import {
  fetchProviderLogs,
  fetchProviderDeployments,
  fetchProviderBuildLogs,
  supportsLogsDeploymentsProvider,
  supportsLogsBuildProvider,
  logsDeploymentsUnsupportedMessage,
  logsBuildUnsupportedMessage,
  ProviderLogsConnectionError,
  ProviderLogsReadError,
} from '../domain/services/provider-logs.service.js';
import { fetchStripeWebhookStatuses } from '../domain/services/stripe-ops.service.js';
import { fetchSendGridEmailLogs } from '../domain/services/sendgrid-ops.service.js';
import { parseStripeBindings, retainedStripeSettings, stripeEnvironmentName } from '../domain/services/stripe-env.service.js';
import {
  resolveHealthService,
  normalizeBaseUrl,
  joinUrl,
  resolveServiceBaseUrl,
  resolvePrivateCloudRunHealthAuth,
  runHttpCheck,
  collectProjectDeploymentHealth,
  type HealthCheckResult,
} from '../domain/services/health.service.js';
import type { CommandContext } from '../application/context.js';
import { projectField, envField } from './schemas.js';
import { commandSuccess, wrapCommandHandler, HvError } from '../application/results.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { connectionFailureOptions, connectionSetupOptions } from '../domain/services/connection-guidance.js';
import { projectConnectionContext } from '../domain/services/project-scope.js';
import { PlanService } from '../domain/plan/plan.service.js';
import { parseEnvironmentMaintenanceBinding } from '../domain/services/environment-maintenance.service.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { ProviderRuntimeLogsRequest } from '../domain/ports/provider-logs.port.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { ignoredOptionWarnings } from '../application/command-options.js';
import { readEnvironmentBuildLogs } from '../application/environment-build-logs.js';
import { boundHostingServices } from '../domain/services/hosting-env.service.js';
import { CLOUD_RUN_REDIRECT, googleHealthOrigin, supportsPrivateCloudRunOidcProbe } from '../domain/services/release-health.js';

function resolveEnvOrThrow(ctx: CommandContext, projectRef: string | undefined, envName: string | undefined, source: string) {
  const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: 'existing', bindings: { env: envName, cloudPlacement: source === 'build' } });
  const environment = ctx.resolveEnvironmentOrThrow(project, envName);
  const bindings = environment.platformBindings as { provider?: string };
  const provider = detectProviderName(project.defaultPlatform, bindings.provider);
  return { project, environment, bindings, provider };
}

function tailBuildLog(buildLogs: string, requestedLines: number | undefined) {
  const normalized = buildLogs.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  // A terminal newline terminates the preceding line; it is not an extra
  // empty log line. Counting it made `limit: 1` return an empty string for
  // the overwhelmingly common `"last line\n"` response shape.
  if (lines.at(-1) === '') lines.pop();
  const tail = requestedLines === undefined ? lines : lines.slice(-requestedLines);
  return {
    buildLogs: tail.join('\n'),
    lineCount: lines.length,
    returnedLines: tail.length,
    truncated: lines.length > tail.length,
  };
}

async function readProviderLogs<T>(
  provider: string,
  project: ReturnType<CommandContext['resolveProjectOrThrow']>,
  read: () => Promise<T>
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ProviderLogsConnectionError) {
      throw new HvError('MISSING_CONNECTION', error.message,
        connectionFailureOptions(error, provider, projectConnectionContext(project)));
    }
    if (error instanceof ProviderLogsReadError) {
      throw new HvError('PROVIDER_ERROR', error.message, {
        details: {
          provider: error.provider,
          operation: error.operation,
          ...error.details,
        },
        hint: 'Retry the same bounded hv_logs request once. If it fails again, use the returned provider operation and network/HTTP details to repair connectivity or permissions; do not bypass Hypervibe.',
      });
    }
    throw error;
  }
}

export function registerHvObservabilityTools(commands: CommandRegistrar, ctx: CommandContext): void {
  const builtinLogSources = ['service', 'release-command', 'build', 'deployments', 'stripe-webhooks', 'sendgrid', 'request'] as const;
  const pluginSources = getPluginLogSources();
  const sourceValues = [
    ...builtinLogSources,
    ...pluginSources.map((entry) => entry.source.name),
  ] as [string, ...string[]];
  const pluginOptionSchemas: Record<string, z.ZodTypeAny> = {};
  for (const entry of pluginSources) {
    for (const [optName, optSchema] of Object.entries(entry.source.options ?? {})) {
      pluginOptionSchemas[optName] = toSharedOptionalLogOption(optSchema);
    }
  }
  const baseLogsDescription = 'Fetch runtime service logs, Google Cloud release-command output, build logs, recent deployments, request traces, Stripe webhook status, or sanitized SendGrid delivery logs (requires explicit project and env). Unapplicable selectors are ignored with a warning.';
  const logsDescription = pluginSources.length > 0
    ? `${baseLogsDescription} Plugin sources: ${pluginSources.map((entry) => `${entry.source.name} (${entry.source.description})`).join('; ')}.`
    : baseLogsDescription;

  commands.register(
    'hv_logs',
    logsDescription,
    {
      project: projectField,
      env: envField,
      service: z.string().optional().describe('Service name. Defaults to the first bound service for source=service/build.'),
      source: z.enum(sourceValues).describe('What to fetch'),
      limit: z.number().int().min(1).max(500).optional().describe('Max entries or tail lines (default 100 service logs, 10 deployments, 50 SendGrid messages/events, 120 environment build events). Service build logs are unbounded when omitted.'),
      errorsOnly: z.boolean().optional().describe('source=service or release-command: error-like lines; source=sendgrid search: deferred, dropped, bounced or blocked messages'),
      execution: z.string().min(1).max(512).optional().describe('source=release-command only: full Cloud Run execution name from hv_deploy. Omit to view the bound job across executions.'),
      deploymentId: z.string().optional().describe('source=build only: exact build or deployment ID. Required for environment builds. Defaults to latest for service builds.'),
      mode: z.enum(['sandbox', 'live']).optional().describe('source=stripe-webhooks only: optional assertion against the selected environment-scoped connection mode'),
      reference: z.uuid().toLowerCase().optional().describe('source=request: opaque support reference supplied by the app.'),
      verifyReceipt: z.boolean().optional().describe('source=request: verify one linked SendGrid receipt using its exact message ID.'),
      messageId: z.string().max(512).optional().describe('source=sendgrid only: exact SendGrid sg_message_id from a prior log search, with event details. Cannot combine with search filters.'),
      recipient: z.string().max(254).optional().describe('source=sendgrid search only: exact recipient email; never returned or persisted. Quotes, backslashes and whitespace are unsupported.'),
      since: z.string().max(40).optional().describe('Cloud Run service logs: inclusive ISO start with time zone, paired with until. SendGrid search: ISO timestamp within 30 days, default 24 hours before until.'),
      until: z.string().max(40).optional().describe('Cloud Run service logs: exclusive ISO end with time zone, paired with since. SendGrid search: ISO timestamp no later than now, defaults to now.'),
      ...pluginOptionSchemas,
    },
    wrapCommandHandler(async (rawInput) => {
      const input = rawInput as {
        project?: string;
        env?: string;
        service?: string;
        source: string;
        limit?: number;
        errorsOnly?: boolean;
        execution?: string;
        deploymentId?: string;
        mode?: 'sandbox' | 'live';
        reference?: string;
        verifyReceipt?: boolean;
        messageId?: string;
        recipient?: string;
        since?: string;
        until?: string;
        [key: string]: unknown;
      };
      if (input.source === 'request') {
        const { project: ref, env, reference, verifyReceipt, source: _source, ...other } = input;
        if (!ref || !env || !reference || Object.values(other).some(value => value !== undefined)) {
          throw new HvError('VALIDATION', 'Request tracing requires a project, environment and support reference. The optional verifyReceipt flag checks one linked message.');
        }
        const project = ctx.resolveProjectOrThrow({ project: ref, readOnly: true, bindings: { env } });
        return commandSuccess(await traceRequest(project, ctx.resolveEnvironmentOrThrow(project, env), reference, verifyReceipt));
      }
      if (input.reference !== undefined || input.verifyReceipt !== undefined) throw new HvError('VALIDATION', 'A support reference or receipt check requires source="request".');
      const { project: projectRef, env, service, source, limit, errorsOnly, deploymentId, execution, mode, messageId, recipient, since, until } = input;
      for (const entry of pluginSources) {
        if (entry.source.name === source) continue;
        const foreignOptions = Object.keys(entry.source.options ?? {}).filter((key) => input[key] !== undefined);
        if (foreignOptions.length > 0) {
          throw new HvError('VALIDATION', `${foreignOptions.join(', ')} require source="${entry.source.name}".`);
        }
      }
      const pluginSource = getPluginLogSource(source);
      if (pluginSource) {
        const rawOptions: Record<string, unknown> = {};
        for (const key of Object.keys(pluginSource.source.options ?? {})) {
          if (input[key] !== undefined) rawOptions[key] = input[key];
        }
        const parsedOptions = pluginSource.source.options
          ? z.object(pluginSource.source.options).safeParse(rawOptions)
          : { success: true as const, data: {} as Record<string, unknown> };
        if (!parsedOptions.success) {
          throw new HvError('VALIDATION', parsedOptions.error.issues[0]?.message ?? `Invalid options for source="${source}".`);
        }
        const result = await pluginSource.source.read(
          createPluginReadContext(ctx, pluginSource.allowedProviders),
          { project: projectRef, env, since, until, limit, options: parsedOptions.data }
        );
        if (!result.success) {
          throw new HvError(result.code, result.error, result.options);
        }
        const warnings = [
          ...(ignoredOptionWarnings('hv_logs', `source="${source}"`, {
            service, errorsOnly, deploymentId, execution, mode, messageId, recipient,
          }) ?? []),
          ...(result.warnings ?? []),
        ];
        return commandSuccess({ source, ...result.data }, {
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(result.hint ? { hint: result.hint } : {}),
        });
      }
      if (execution !== undefined && source !== 'release-command') {
        throw new HvError('VALIDATION', 'An execution selector requires source="release-command".');
      }
      if (source === 'sendgrid') {
        if (!projectRef || !env) throw new HvError('VALIDATION', 'SendGrid log inspection requires explicit project and env selectors.');
        const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true, bindings: { env } });
        const environment = ctx.resolveEnvironmentOrThrow(project, env);
        const result = await fetchSendGridEmailLogs(project, environment, { messageId, recipient, since, until, limit, errorsOnly });
        if (!result.success) {
          throw new HvError(result.code, result.error, {
            ...(result.code === 'MISSING_CONNECTION'
              ? connectionSetupOptions('sendgrid', { project: project.name })
              : result.code === 'UNSUPPORTED'
                ? { details: result.details, hint: result.error }
                : { details: result.details }),
          });
        }
        return commandSuccess({ source, ...result.data }, { warnings: [
          ...(ignoredOptionWarnings('hv_logs', `source="${source}"`, { service, deploymentId, mode }) ?? []),
          ...result.warnings,
        ] });
      }
      if (source === 'stripe-webhooks') {
        if (!projectRef || !env) {
          throw new HvError('VALIDATION', 'Stripe webhook inspection requires explicit project and env selectors.', {
            hint: 'Pass the Hypervibe project and environment whose payments.stripe connection should be inspected.',
          });
        }
        const warnings = ignoredOptionWarnings('hv_logs', `source="${source}"`, {
          service,
          limit,
          errorsOnly,
          deploymentId,
          messageId, recipient, since, until,
        });
        const { project, environment } = resolveEnvOrThrow(ctx, projectRef, env, source);
        const environmentSpec = new SpecStore().inspect(project)?.environments[environment.name];
        const bindings = parseStripeBindings(environment);
        const stripeEnvironment = environmentSpec?.payments?.stripe
          ? stripeEnvironmentName(environment.name, environmentSpec.payments.stripe)
          : bindings.environment ?? environment.name;
        const result = await fetchStripeWebhookStatuses(stripeEnvironment, mode, {
          mode: environmentSpec?.payments?.stripe?.mode,
          ...retainedStripeSettings(bindings),
        });
        if (!result.success) {
          throw new HvError(
            result.code,
            result.error,
            result.code === 'MISSING_CONNECTION'
              ? connectionFailureOptions(result, 'stripe', { project: project.name, scope: stripeEnvironment })
              : result.code === 'UNSUPPORTED'
                ? { details: result.details, hint: result.error }
                : undefined
          );
        }
        return commandSuccess(
          {
            source,
            project: project.name,
            environment: environment.name,
            stripeEnvironment,
            mode: result.mode,
            webhooks: result.webhooks,
          },
          { warnings }
        );
      }

      const { project, environment, bindings, provider } = resolveEnvOrThrow(ctx, projectRef, env, source);
      let interval: ProviderRuntimeLogsRequest['window'];
      if (source === 'service' && provider === 'cloudrun' && (since !== undefined || until !== undefined)) {
        const instant = z.iso.datetime({ offset: true }).refine(text => !/\.\d{4}/.test(text)).transform(Date.parse);
        const parsed = z.object({ since: instant, until: instant }).safeParse({ since, until });
        if (!parsed.success || !(parsed.data.since < parsed.data.until)) {
          throw new HvError('VALIDATION', 'For Cloud Run service logs, supply both since and until as ISO timestamps with time zones and at most millisecond precision. The start must be before the end.');
        }
        interval = { since: new Date(parsed.data.since).toISOString(), until: new Date(parsed.data.until).toISOString() };
      }
      const warnings = ignoredOptionWarnings('hv_logs', `source="${source}"`, source === 'service' || source === 'release-command'
        ? { ...(source === 'release-command' ? { service } : {}), deploymentId, mode, messageId, recipient, ...(!interval && { since, until }) }
        : source === 'build'
          ? { errorsOnly, mode, messageId, recipient, since, until }
          : { errorsOnly, deploymentId, mode, messageId, recipient, since, until });

      if (source === 'build') {
        const result = await readEnvironmentBuildLogs(ctx, project, environment, bindings.provider, provider, deploymentId, limit);
        if (result) {
          const { buildLogs, logWarning, logsTruncated, ...build } = result;
          const tail = tailBuildLog(buildLogs, limit);
          return commandSuccess({ source, service: 'image', ...build, ...tail,
            truncated: tail.truncated || Boolean(logsTruncated) }, { warnings: [...warnings ?? [], ...(service ? ['Image builds belong to the environment; the service filter was ignored.'] : []),
              ...(logWarning ? [logWarning] : [])] });
        }
      }
      const boundServices = [...boundHostingServices(environment).keys()];
      if (source !== 'release-command' && service && !boundServices.includes(service)) {
        throw new HvError('NOT_FOUND', `Service "${service}" is not bound in ${environment.name}.`, {
          details: { available: boundServices },
          hint: 'Choose a bound service, or converge its desired-state binding with hv_plan and hv_apply first.',
        });
      }
      const serviceName = source === 'release-command' ? undefined : service ?? boundServices[0];

      if (source === 'deployments') {
        if (!supportsLogsDeploymentsProvider(provider)) {
          throw new HvError('UNSUPPORTED', logsDeploymentsUnsupportedMessage(provider));
        }
        const deployments = await readProviderLogs(
          provider,
          project,
          () => fetchProviderDeployments(provider, project, environment, service, limit ?? 10)
        );
        return commandSuccess(
          { source, provider, environment: environment.name, deployments },
          { warnings }
        );
      }

      if (source !== 'release-command' && !serviceName) {
        throw new HvError('NOT_FOUND', 'No services bound in this environment.', {
          hint: 'Deploy first with hv_apply, or pass service explicitly.',
        });
      }

      if (source === 'build' && serviceName) {
        if (!supportsLogsBuildProvider(provider)) {
          throw new HvError('UNSUPPORTED', logsBuildUnsupportedMessage(provider));
        }
        const result = await readProviderLogs(
          provider,
          project,
          () => fetchProviderBuildLogs(provider, project, environment, serviceName, deploymentId)
        );
        return commandSuccess(
          {
            source,
            provider,
            service: serviceName,
            deploymentId: result.deploymentId,
            ...tailBuildLog(result.buildLogs, limit),
          },
          { warnings }
        );
      }

      const { logs, deploymentStatus, window } = await readProviderLogs(
        provider,
        project,
        () => fetchProviderLogs(
          provider,
          project,
          environment,
          serviceName ?? { source: 'release-command', execution },
          limit ?? 100,
          { errorsOnly, window: interval }
        )
      );
      return commandSuccess(
        {
          source,
          provider,
          environment: environment.name,
          ...(source === 'service' ? { service: serviceName, deploymentStatus } : { execution }),
          ...(window ? { window } : {}),
          count: logs.length,
          logs,
        },
        { warnings }
      );
    })
  );

  commands.register(
    'hv_health',
    'Check HTTP for a web service or explicit URL and inspect deployment health. Worker/job-only environments return deployment evidence without an HTTP check. Project-backed health checks also surface latest deployment failures; unknown observations never count as healthy.',
    {
      project: projectField,
      env: envField,
      service: z.string().optional().describe('Service name (defaults to web or the first web service)'),
      publicEndpointOnly: z.boolean().optional().describe('Check only the named public web service at its bound address, without reading deployments across the project.'),
      url: z.string().url().optional().describe('Explicit URL to check instead of resolving project/env/service bindings; supplied binding selectors are ignored with a warning'),
      path: z.string().optional().describe('Path to check (defaults to the service healthCheckPath or /)'),
      timeoutMs: z.number().int().min(1000).max(60000).optional(),
    },
    wrapCommandHandler(async ({ project: projectRef, env, service, url, path, publicEndpointOnly, timeoutMs = 20000 }) => {
      if (publicEndpointOnly && (url || !service)) throw new HvError('VALIDATION', 'Use publicEndpointOnly with a service and no explicit URL.');
      const optionWarnings = url
        ? ignoredOptionWarnings('hv_health', 'with explicit url', { project: projectRef, env, service })
        : undefined;
      let baseUrl: string | undefined;
      let healthPath = path;
      let resolvedService: string | undefined;
      const unverified = new Set<string>();
      let resolvedProject: ReturnType<CommandContext['resolveProjectOrThrow']> | undefined;
      let resolvedEnvironment: Environment | undefined;
      let resolvedEnvironmentSpec: EnvironmentSpec | undefined;
      let resolvedDesiredService: EnvironmentSpec['services'][string] | undefined;
      let projectSpec: ProjectSpec | null = null;

      if (url) {
        baseUrl = normalizeBaseUrl(url);
      } else {
        const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: 'existing',
          bindings: { env, unverified: publicEndpointOnly ? undefined : unverified } });
        resolvedProject = project;
        const environment = ctx.resolveEnvironmentOrThrow(project, env);
        resolvedEnvironment = environment;
        projectSpec = new SpecStore().inspect(project);
        const environmentSpec = projectSpec?.environments[environment.name];
        resolvedEnvironmentSpec = environmentSpec;
        const desiredServiceName = service
          ?? Object.entries(environmentSpec?.services ?? {}).find(([, value]) => value.workloadKind === 'web')?.[0]
          ?? Object.keys(environmentSpec?.services ?? {})[0];
        const storedService = resolveHealthService(project.id, desiredServiceName);
        const resolvedName = desiredServiceName ?? storedService?.name;
        if (!resolvedName) {
          throw new HvError('NOT_FOUND', service ? `Service not found: ${service}` : 'No services found.');
        }
        const desiredService = environmentSpec?.services[resolvedName];
        if (!storedService && !desiredService) {
          throw new HvError('NOT_FOUND', `Service not found: ${resolvedName}`);
        }
        resolvedDesiredService = desiredService;
        resolvedService = resolvedName;
        if (publicEndpointOnly && (!desiredService || desiredService.workloadKind !== 'web' || desiredService.public === false)) {
          throw new HvError('NOT_FOUND', 'No public web service with that name.');
        }
        // An environment hostname alone does not prove this service owns it.
        const declaredDomain = !publicEndpointOnly && desiredService?.workloadKind === 'web'
          ? environmentSpec?.domain
          : undefined;
        const googleOrigin = googleHealthOrigin(environmentSpec?.googleHttpsLoadBalancer, environment, resolvedName);
        const resolved = googleOrigin === undefined ? resolveServiceBaseUrl(environment, resolvedName, declaredDomain) : googleOrigin;
        if (!resolved && (desiredService?.workloadKind ?? storedService?.buildConfig.workloadKind ?? 'web') === 'web') {
          throw new HvError('NOT_FOUND', `Service "${resolvedName}" has no URL binding in ${environment.name}.`, {
            hint: 'Deploy it first with hv_apply or hv_deploy.',
          });
        }
        baseUrl = resolved ?? undefined;
        healthPath ??= (desiredService ? desiredService.healthCheckPath : storedService?.buildConfig.healthCheckPath) ?? '/';
      }

      if (
        resolvedProject
        && resolvedEnvironment
        && resolvedEnvironmentSpec
        && (
          resolvedEnvironmentSpec.maintenance
          || parseEnvironmentMaintenanceBinding(resolvedEnvironment)
        )
      ) {
        const observation = await new PlanService().observeEnvironment(
          resolvedProject,
          resolvedEnvironment,
          resolvedEnvironmentSpec
        );
        const maintenance = observation.observed?.maintenance;
        if (maintenance) {
          return commandSuccess({
            service: resolvedService,
            baseUrl,
            state: maintenance.state === 'active' ? 'maintenance' : 'unknown',
            maintenance: {
              desired: resolvedEnvironmentSpec.maintenance?.enabled === true,
              observed: maintenance.state,
              stage: maintenance.stage,
            },
          }, {
            hint: maintenance.state === 'active'
              ? 'The provider-verified maintenance boundary is active; normal HTTP health is intentionally suppressed.'
              : 'Maintenance is transitioning or could not be fully observed. Use hv_status before changing data.',
            warnings: observation.warnings.length > 0 ? observation.warnings : undefined,
          });
        }
      }

      const hostingProvider = resolvedEnvironment
        ? detectProviderName(
          resolvedEnvironmentSpec?.hosting.provider ?? resolvedProject?.defaultPlatform,
          (resolvedEnvironment.platformBindings as { provider?: string }).provider
        )
        : undefined;
      const sites = Object.entries(projectSpec?.environments ?? {});
      const deploymentHealth = resolvedProject && !publicEndpointOnly
        ? await collectProjectDeploymentHealth({
          project: resolvedProject,
          unverified: new Map(sites.filter(([name]) => unverified.has(name)).map(([name, site]) => [name, site.hosting.provider])),
          environments: ctx.repos.environments
            .findByProjectId(resolvedProject.id)
            .filter((environment) => Object.hasOwn(projectSpec?.environments ?? {}, environment.name)),
          desiredServiceNamesByEnvironment: Object.fromEntries(
            sites.map(([environmentName, environmentSpec]) => [
              environmentName,
              Object.keys(environmentSpec.services),
            ])
          ),
        })
        : undefined;
      let check: HealthCheckResult | undefined;
      let privateAuthHint: string | undefined;
      if (baseUrl) {
        const checkUrl = joinUrl(baseUrl, healthPath ?? '/');
        let checkHeaders: Record<string, string> | undefined;
        if (hostingProvider === 'cloudrun' && !publicEndpointOnly && resolvedProject && resolvedEnvironment
          && resolvedService && resolvedDesiredService && supportsPrivateCloudRunOidcProbe(resolvedDesiredService)) {
          const auth = await resolvePrivateCloudRunHealthAuth({
            project: resolvedProject,
            environment: resolvedEnvironment,
            service: resolvedService,
            deploymentHealth,
            baseUrl,
          });
          if (!auth.ok) {
            privateAuthHint = auth.hint ?? 'Verify the Google Cloud connection and deploy/runtime service account IAM roles (roles/iam.serviceAccountTokenCreator and roles/run.invoker) with hv_connections.';
            check = {
              name: 'health',
              url: checkUrl,
              ok: false,
              latencyMs: 0,
              error: auth.error,
            };
          } else {
            checkHeaders = auth.headers;
          }
        }
        if (!check) {
          check = await runHttpCheck({
            name: 'health',
            url: checkUrl,
            method: 'GET',
            timeoutMs,
            followRedirects: false,
            expectedStatusMin: 200,
            expectedStatusMax: 399,
            bodyPreviewBytes: 2048,
            ...(checkHeaders ? { headers: checkHeaders } : {}),
          });
        }
      }

      if (publicEndpointOnly && check) {
        const { ok, status, latencyMs, url: checkedUrl } = check;
        return commandSuccess({ service: resolvedService, check: { ok, status, latencyMs, url: checkedUrl } });
      }
      const deploymentFailure = deploymentHealth?.failures[0];
      const unknownEnvironments = deploymentHealth?.environments
        .filter((environment) => environment.state === 'unknown')
        .map((environment) => environment.reason
          ? `${environment.environment} (${environment.reason})`
          : environment.environment) ?? [];

      return commandSuccess(
        {
          service: resolvedService,
          baseUrl,
          ...(check ? { check } : { httpCheck: 'not-applicable' }),
          ...(deploymentHealth ? { deploymentHealth } : {}),
        },
        {
          hint: check && !check.ok
            ? privateAuthHint ?? 'Check hv_logs source="service" errorsOnly=true for the failing service.'
            : deploymentFailure
              ? `Latest deployment failure: ${deploymentFailure.environment}/${deploymentFailure.service} on ${deploymentFailure.provider} (${deploymentFailure.status}). Inspect that environment with hv_logs source="deployments" and source="build" where supported.`
              : undefined,
          warnings: [
            ...(optionWarnings ?? []),
            ...(resolvedDesiredService?.gcpIap && check?.status && check.status >= 300 && check.status < 400 ? [CLOUD_RUN_REDIRECT] : []),
            ...(unknownEnvironments.length > 0
              ? [`Deployment status is unknown for: ${unknownEnvironments.join(', ')}.`]
              : []),
          ],
        }
      );
    })
  );
}
