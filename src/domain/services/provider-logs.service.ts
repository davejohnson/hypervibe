import { adapterFactory } from './adapter.factory.js';
import { UNCONFIGURED_HOSTING_PROVIDER, type Project } from '../entities/project.entity.js';
import type { Environment } from '../entities/environment.entity.js';
import {
  classifyErrorToDiagnostic,
  FailureDiagnosticError,
  type FailureDiagnostic,
} from '../errors/failure-diagnostic.js';
import { NotSupportedError } from '../errors/not-supported.error.js';
import { providerRegistry } from '../registry/provider.registry.js';
import {
  isProviderBuildLogsAdapter,
  isProviderDeploymentsAdapter,
  isProviderRuntimeLogsAdapter,
  type ProviderDeployment,
  type ProviderLogEntry,
  type ProviderRuntimeLogsRequest,
  type ProviderRuntimeLogsResult,
} from '../ports/provider-logs.port.js';

export type { ProviderDeployment };

import { isErrorLike } from './log-severity.js';
export { isErrorLike } from './log-severity.js';

/** Adapter resolution failed before a provider log API could be called. */
export class ProviderLogsConnectionError extends Error {
  constructor(message: string, readonly connectionMissing?: boolean) { super(message); }
}

export interface ProviderLogsReadErrorDetails {
  message: string;
  cause?: string;
  causeCode?: string;
  httpStatus?: number;
  diagnostic?: FailureDiagnostic;
}

function providerLogsReadErrorDetails(
  error: unknown,
  provider: string,
  operation: string
): ProviderLogsReadErrorDetails {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  if (error instanceof FailureDiagnosticError) {
    return {
      message,
      ...(error.diagnostic.causeCode ? { causeCode: error.diagnostic.causeCode } : {}),
      ...(error.diagnostic.httpStatus !== undefined ? { httpStatus: error.diagnostic.httpStatus } : {}),
      diagnostic: error.diagnostic,
    };
  }
  const record = error && typeof error === 'object'
    ? error as { cause?: unknown; code?: unknown; response?: { status?: unknown } }
    : {};
  const cause = record.cause;
  const causeRecord = cause && typeof cause === 'object'
    ? cause as { message?: unknown; code?: unknown }
    : {};
  const causeMessage = cause instanceof Error
    ? cause.message.slice(0, 1000)
    : typeof causeRecord.message === 'string'
      ? causeRecord.message.slice(0, 1000)
      : undefined;
  const causeCode = typeof causeRecord.code === 'string'
    ? causeRecord.code
    : typeof record.code === 'string'
      ? record.code
      : undefined;
  const httpStatus = typeof record.response?.status === 'number'
    ? record.response.status
    : undefined;
  const classified = classifyErrorToDiagnostic(error, { provider, operation });
  const includeDiagnostic = classified.category !== 'unknown'
    || classified.httpStatus !== undefined
    || classified.causeCode !== undefined
    || classified.providerCode !== undefined;
  return {
    message,
    ...(causeMessage && causeMessage !== message ? { cause: causeMessage } : {}),
    ...(causeCode ? { causeCode } : {}),
    ...(httpStatus ? { httpStatus } : {}),
    ...(includeDiagnostic ? { diagnostic: classified } : {}),
  };
}

export class ProviderLogsReadError extends Error {
  readonly details: ProviderLogsReadErrorDetails;
  readonly diagnostic?: FailureDiagnostic;

  constructor(
    readonly provider: string,
    readonly operation: string,
    error: unknown
  ) {
    const details = providerLogsReadErrorDetails(error, provider, operation);
    const cause = [
      details.message,
      details.cause,
      details.causeCode ? `code ${details.causeCode}` : undefined,
      details.httpStatus ? `HTTP ${details.httpStatus}` : undefined,
    ].filter(Boolean).join('; ');
    super(`${provider} ${operation} failed: ${cause}`);
    this.name = 'ProviderLogsReadError';
    this.details = details;
    this.diagnostic = details.diagnostic;
  }
}

async function readProviderOperation<T>(
  provider: string,
  operation: string,
  read: () => Promise<T>
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw new ProviderLogsReadError(provider, operation, error);
  }
}

function boundedProviderLogs(
  logs: ProviderLogEntry[],
  requestedLimit: number,
  errorsOnly: boolean
): ProviderLogEntry[] {
  const limit = Math.max(1, Math.min(500, Math.trunc(requestedLimit)));
  const selected = errorsOnly ? logs.filter(isErrorLike) : logs;
  if (selected.length <= limit) return selected;
  return [...selected]
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
    .slice(-limit);
}

export function detectProviderName(projectDefaultPlatform: string | undefined, bindingsProvider: string | undefined): string {
  return (bindingsProvider || projectDefaultPlatform || UNCONFIGURED_HOSTING_PROVIDER).toLowerCase();
}

export function supportsLogsDeploymentsProvider(provider: string): boolean {
  return Boolean(providerRegistry.getMetadata(provider.toLowerCase())?.orchestration?.logs?.deployments);
}

export function supportsLogsBuildProvider(provider: string): boolean {
  return Boolean(providerRegistry.getMetadata(provider.toLowerCase())?.orchestration?.logs?.build);
}

export function logsDeploymentsUnsupportedMessage(provider: string): string {
  const supported = providerRegistry.all()
    .filter((entry) => entry.metadata.orchestration?.logs?.deployments)
    .map((entry) => entry.metadata.name)
    .sort();
  return `logs_deployments currently supports ${supported.join(', ') || '(none)'} only (provider: ${provider}).`;
}

export function logsBuildUnsupportedMessage(provider: string): string {
  const supported = providerRegistry.all()
    .filter((entry) => entry.metadata.orchestration?.logs?.build)
    .map((entry) => entry.metadata.name)
    .sort();
  return `logs_build currently supports ${supported.join(', ') || '(none)'} only (provider: ${provider}).`;
}

async function providerForLogs(provider: string, project: Project, environment: Environment) {
  const result = await adapterFactory.getProviderAdapter(provider, project, undefined, { environment });
  if (!result.success || !result.adapter) {
    throw new ProviderLogsConnectionError(result.error || `Failed to create ${provider} adapter`, result.connectionMissing);
  }
  return result.adapter;
}

export async function fetchProviderLogs(
  provider: string,
  project: Project,
  environment: Environment,
  target: string | { source: 'release-command'; execution?: string },
  lines: number,
  options: Pick<ProviderRuntimeLogsRequest, 'errorsOnly' | 'window'> = {}
): Promise<ProviderRuntimeLogsResult> {
  const runtimeLogsAdapter = await providerForLogs(provider, project, environment);
  if (!isProviderRuntimeLogsAdapter(runtimeLogsAdapter)) {
    throw new NotSupportedError(provider, 'log reads');
  }

  // Some provider APIs do not support server-side severity filters. Preserve
  // the upstream bounded scan in that case, then enforce the caller's limit
  // locally so an over-returning provider cannot widen the public result.
  // Historical Cloud Run queries already select WARNING and above. Asking
  // for more would keep paging after we have the entire requested result.
  const scanLimit = options.errorsOnly && !(provider === 'cloudrun' && options.window) ? 500 : lines;
  const request = { environment, limit: scanLimit, errorsOnly: options.errorsOnly };
  let providerResult: ProviderRuntimeLogsResult;
  if (typeof target === 'string') {
    providerResult = await readProviderOperation(provider, 'service log read', () => runtimeLogsAdapter.readProviderLogs({
      ...request, serviceName: target, ...(options.window && { window: options.window }),
    }));
  } else {
    const read = runtimeLogsAdapter.readReleaseCommandLogs?.bind(runtimeLogsAdapter);
    if (!read) throw new NotSupportedError(provider, 'release command log reads');
    providerResult = await readProviderOperation(provider, 'release command log read', () => read({ ...request, execution: target.execution }));
  }
  return {
    ...providerResult,
    logs: boundedProviderLogs(providerResult.logs, lines, options.errorsOnly === true),
  };
}

/**
 * List recent deployments for an environment (optionally narrowed to one
 * service) across the supported hosting providers. Throws on resolution and
 * provider failures with the same messages the legacy tools returned.
 */
export async function fetchProviderDeployments(
  provider: string,
  project: Project,
  environment: Environment,
  serviceName: string | undefined,
  limit: number
): Promise<ProviderDeployment[]> {
  const deploymentsAdapter = await providerForLogs(provider, project, environment);
  if (!isProviderDeploymentsAdapter(deploymentsAdapter)) {
    throw new NotSupportedError(provider, 'deployment listing', logsDeploymentsUnsupportedMessage(provider));
  }
  const deployments = await readProviderOperation(
    provider,
    'deployment listing',
    () => deploymentsAdapter.listProviderDeployments({
      environment,
      serviceName,
      limit,
    })
  );
  return deployments.slice(0, limit);
}

/**
 * Get build logs for a deployment (latest by default) across the supported
 * hosting providers. Throws on resolution and provider failures.
 */
export async function fetchProviderBuildLogs(
  provider: string,
  project: Project,
  environment: Environment,
  serviceName: string,
  deploymentId?: string
): Promise<{ deploymentId: string; buildLogs: string }> {
  const buildLogsAdapter = await providerForLogs(provider, project, environment);
  if (!isProviderBuildLogsAdapter(buildLogsAdapter)) {
    throw new NotSupportedError(provider, 'build log reads', logsBuildUnsupportedMessage(provider));
  }
  return readProviderOperation(
    provider,
    'build log read',
    () => buildLogsAdapter.readProviderBuildLogs({
      environment,
      serviceName,
      deploymentId,
    })
  );
}
