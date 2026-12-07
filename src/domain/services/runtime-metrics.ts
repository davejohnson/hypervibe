export interface ServiceMetricsReading {
  cpuPct?: number;
  memoryPct?: number;
  rps?: number;
  errorRatePct?: number;
  instances?: number;
  lastExecution?: string;
}

export interface DatabaseMetricsReading {
  cpuPct?: number;
  memoryPct?: number;
  storagePct?: number;
  capacityPct?: number;
  connections?: number;
}

export interface StorageMetricsReading {
  sizeBytes?: number;
  objectCount?: number;
}

export interface CacheMetricsReading {
  memoryPct?: number;
}

export interface QueueMetricsReading {
  oldestUnackedSeconds?: number;
}

export interface EnvironmentMetricsReport {
  state: 'reported' | 'partial' | 'unavailable';
  windowMinutes: number;
  observedAt: string;
  services?: Record<string, ServiceMetricsReading>;
  database?: DatabaseMetricsReading;
  storage?: Record<string, StorageMetricsReading>;
  cache?: CacheMetricsReading;
  queues?: Record<string, QueueMetricsReading>;
  reason?: string;
  warnings?: string[];
}

export function unavailableMetrics(reason: string, windowMinutes = 10): EnvironmentMetricsReport {
  return {
    state: 'unavailable',
    windowMinutes,
    observedAt: new Date().toISOString(),
    reason,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'empty';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const formatted = unit === 0 ? String(Math.round(value)) : value >= 100 ? value.toFixed(0) : value.toFixed(1);
  return `${formatted} ${units[unit]!}`;
}

export function formatDurationShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}
