import { chooseVersion } from './software-versions.js';

/** What Google caches set up before versions were recorded run. Never used for a new cache. */
export const unrecordedMemorystoreRedis = '7.2';
export const memorystoreVersionsPage = 'https://cloud.google.com/memorystore/docs/redis/supported-versions';

/** Google's name for a Redis version: "7.2" is REDIS_7_2. */
export function memorystoreVersionName(version: string = unrecordedMemorystoreRedis): string {
  return `REDIS_${version.replace('.', '_').toUpperCase()}`;
}

/** A new cache with no version; the agent works it out. The general rule in software-versions.ts, for Redis on Google Cloud. */
export function chooseMemorystoreVersion(environmentName: string): string {
  return chooseVersion({ software: 'Redis', subject: `The new cache for ${environmentName}`, field: `environments.${environmentName}.cache.version (for example "7.2")`,
    provider: 'Google', page: `${memorystoreVersionsPage} (the newest version listed for Memorystore for Redis)` });
}
