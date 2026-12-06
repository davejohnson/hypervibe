import type { CommandEnvelope } from '../application/results.js';
import type { LiveEnvironmentOverlay, LiveServiceRuntime } from './terminal-diagram.js';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function mapHealthState(value: unknown): LiveServiceRuntime['health'] {
  if (value === 'healthy' || value === 'degraded' || value === 'failed' || value === 'unknown') return value;
  return undefined;
}

function mapActivity(value: unknown): LiveServiceRuntime['activity'] {
  if (value === 'running' || value === 'idle' || value === 'failed' || value === 'starting' || value === 'unknown') {
    return value;
  }
  return undefined;
}

function formatSpend(spendValue: unknown): string | undefined {
  const spend = asRecord(spendValue);
  if (!spend || spend.state !== 'reported') return undefined;
  const amount = asNumber(spend.total ?? spend.amount);
  if (amount === undefined) return undefined;
  const currency = asString(spend.currency) ?? 'USD';
  const symbol = currency.toUpperCase() === 'USD' ? '$' : `${currency.toUpperCase()} `;
  const formatted = `${symbol}${amount.toFixed(2)}`;
  const period = asString(spend.period);
  return period ? `${formatted} (${period})` : formatted;
}

/**
 * Projects read-only hv_status and hv_health envelopes into a LiveEnvironmentOverlay.
 * Only allowlisted status/health/alarm/spend fields are extracted; unknown or blocked
 * reads surface honestly as warnings and never turn into healthy states.
 */
export function liveOverlayFromCommands(
  envName: string,
  statusEnvelope?: CommandEnvelope,
  healthEnvelope?: CommandEnvelope,
): LiveEnvironmentOverlay {
  const services: Record<string, LiveServiceRuntime> = {};
  const warnings: string[] = [];

  const upsertService = (name: string, patch: Partial<LiveServiceRuntime>) => {
    const existing = services[name] ?? {};
    const merged: LiveServiceRuntime = { ...existing };
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
    }
    services[name] = merged;
  };

  if (statusEnvelope && !statusEnvelope.ok && statusEnvelope.error?.message) {
    warnings.push(`Status unavailable: ${statusEnvelope.error.message}`);
  }
  if (healthEnvelope && !healthEnvelope.ok && healthEnvelope.error?.message) {
    warnings.push(`Health check unavailable: ${healthEnvelope.error.message}`);
  }

  for (const w of statusEnvelope?.warnings ?? []) {
    if (w && !warnings.includes(w)) warnings.push(w);
  }
  for (const w of healthEnvelope?.warnings ?? []) {
    if (w && !warnings.includes(w)) warnings.push(w);
  }

  const statusData = asRecord(statusEnvelope?.data) ?? asRecord(statusEnvelope?.error?.details);
  const healthData = asRecord(healthEnvelope?.data);

  // Extract workloads & workers from hv_status
  for (const key of ['workloads', 'workers'] as const) {
    const rows = statusData?.[key];
    if (!Array.isArray(rows)) continue;
    for (const entry of rows) {
      const row = asRecord(entry);
      const serviceName = asString(row?.service ?? row?.name);
      if (!serviceName) continue;
      const activity = mapActivity(row?.activity);
      const statusText = asString(row?.deployment ?? row?.status);
      const health: LiveServiceRuntime['health'] = activity === 'failed'
        ? 'failed'
        : activity === 'running'
          ? 'healthy'
          : undefined;
      upsertService(serviceName, {
        status: statusText,
        activity,
        health,
        running: asNumber(row?.running),
        desired: asNumber(row?.desired ?? row?.instances),
        pending: asNumber(row?.pending),
        reason: asString(row?.reason),
      });
    }
  }

  // Extract Railway / observed service endpoints if present
  const observed = asRecord(statusData?.observed);
  const observedServices = asRecord(observed?.services);
  if (observedServices) {
    for (const [serviceName, value] of Object.entries(observedServices)) {
      const row = asRecord(value);
      if (!row) continue;
      upsertService(serviceName, {
        status: asString(row.status ?? row.deploymentStatus),
        url: asString(row.url),
      });
    }
  }

  // Extract deployment health & HTTP checks from hv_health
  const deploymentHealth = asRecord(healthData?.deploymentHealth);
  if (Array.isArray(deploymentHealth?.environments)) {
    const matchedEnv = deploymentHealth.environments
      .map(asRecord)
      .find(entry => asString(entry?.environment) === envName)
      ?? asRecord(deploymentHealth.environments[0]);
    if (Array.isArray(matchedEnv?.services)) {
      for (const entry of matchedEnv.services) {
        const row = asRecord(entry);
        const serviceName = asString(row?.service);
        if (!serviceName) continue;
        const runtime = asRecord(row?.runtime);
        upsertService(serviceName, {
          health: mapHealthState(row?.state),
          status: asString(row?.status),
          activity: mapActivity(runtime?.activity),
          running: asNumber(runtime?.running),
          desired: asNumber(runtime?.desired),
          pending: asNumber(runtime?.pending),
          url: asString(row?.url),
          reason: asString(row?.reason),
        });
      }
    }
  }

  // Attach HTTP health check latency & status code to the target web service
  const httpCheck = asRecord(healthData?.check ?? healthData?.http);
  const checkedService = asString(healthData?.service);
  if (httpCheck && checkedService) {
    const ok = typeof httpCheck.ok === 'boolean' ? httpCheck.ok : undefined;
    upsertService(checkedService, {
      httpStatus: asNumber(httpCheck.status),
      latencyMs: asNumber(httpCheck.latencyMs),
      url: asString(httpCheck.url),
      ...(ok === true ? { health: 'healthy' as const } : ok === false ? { health: 'failed' as const } : {}),
      ...(asString(httpCheck.error) ? { reason: asString(httpCheck.error) } : {}),
    });
  }

  // Extract database status & native backups
  let database: LiveEnvironmentOverlay['database'];
  const dbRecord = asRecord(statusData?.database);
  const nativeBackups = asRecord(statusData?.nativeBackups);
  const dbBackup = asRecord(nativeBackups?.database);
  if (dbRecord || dbBackup) {
    const dbStatus = asString(dbRecord?.status ?? dbRecord?.state);
    const healthyTokens = new Set(['available', 'ready', 'running', 'online', 'healthy']);
    const failedTokens = new Set(['failed', 'error', 'stopped', 'unavailable']);
    const norm = dbStatus?.toLowerCase();
    const health: NonNullable<LiveEnvironmentOverlay['database']>['health'] = norm && healthyTokens.has(norm)
      ? 'healthy'
      : norm && failedTokens.has(norm)
        ? 'failed'
        : 'unknown';
    const backupSummary = asString(dbBackup?.summary)
      ?? (asString(dbBackup?.latestBackupAt ?? dbBackup?.latest) ? `backup ${asString(dbBackup?.latestBackupAt ?? dbBackup?.latest)}` : undefined)
      ?? (dbBackup?.enabled === true ? 'native backups ok' : undefined);
    database = {
      status: dbStatus,
      health,
      backupSummary,
      reason: asString(dbRecord?.reason),
    };
  }

  // Extract alarms
  let alarms: LiveEnvironmentOverlay['alarms'];
  const alarmRecord = asRecord(statusData?.alarms);
  const alarmReadings = alarmRecord?.readings ?? alarmRecord?.alarms;
  if (Array.isArray(alarmReadings) && alarmReadings.length > 0) {
    alarms = alarmReadings
      .map(asRecord)
      .filter((row): row is Record<string, unknown> => Boolean(row && asString(row.name)))
      .map(row => {
        const rawState = asString(row.state);
        const state: 'ok' | 'firing' | 'no-data' = rawState === 'firing' || rawState === 'ok' || rawState === 'no-data'
          ? rawState
          : 'no-data';
        return {
          name: asString(row.name)!,
          state,
          since: asString(row.since),
        };
      });
  }

  const spend = formatSpend(statusData?.spend);

  return {
    observedAt: new Date().toISOString(),
    ...(spend ? { spend } : {}),
    ...(Object.keys(services).length ? { services } : {}),
    ...(database ? { database } : {}),
    ...(alarms?.length ? { alarms } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
