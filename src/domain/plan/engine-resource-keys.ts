import { createHash } from 'node:crypto';

export function engineKey(logicalName: string): string {
  const key = logicalName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  if (!/^[a-z_][a-z0-9_]*$/.test(key)) throw new Error(`Service name ${logicalName} cannot be used as an engine address.`);
  return key;
}

export function storageEngineKey(name: string): string {
  return `storage_${name.replace(/[^a-z0-9]/g, '_')}`;
}

export function secretEngineKey(secretId: string): string {
  return `secret_${createHash('sha256').update(secretId).digest('hex').slice(0, 24)}`;
}
