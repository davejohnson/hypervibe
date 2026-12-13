/** The environment variable that carries an engine database's connection URL. */
export const ENGINE_DATABASE_URL_KEY = 'DATABASE_URL';

/** Compare source names without requiring every skipped setting to be a writable destination. */
export function normalizedEngineSecretId(environmentName: string, key: string): string {
  return `hv-${environmentName}-${key}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
}

/** Secret container id the managed engine uses for one environment variable. */
export function engineSecretId(environmentName: string, key: string): string {
  const id = normalizedEngineSecretId(environmentName, key);
  if (id.length > 255) throw new Error(`Secret id for ${key} is too long.`);
  return id;
}
