import fs from 'node:fs';
import path from 'node:path';
import { isProviderOnlyDeployEnvKey, valueLooksLocal } from '../domain/services/deploy-env-file.js';
import { protectedRuntimeKeys } from '../domain/services/infrastructure-env-keys.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { parseEnvContent } from '../utils/env-parser.js';
import type { EngineSecretStore } from './engine-secrets.js';

type Selection = { file: string; value: string; destination: string } | { blocked: string; destination?: string };

/** Offer one declared runtime input on the private collection page. The source is never a store connection. */
export function declaredDotenvCollection(spec: ProjectSpec, environment: string, key: string, directory: string | undefined,
  store: EngineSecretStore, imported: string[] = []): Selection | undefined {
  const slot = spec.secrets?.[key];
  const source = slot?.credential?.source;
  if (!source?.startsWith('dotenv:')) return undefined;
  const env = spec.environments[environment];
  const protectedNames = protectedRuntimeKeys(env);
  if (env.recaptcha) {
    protectedNames.add(env.recaptcha.siteKeySlot);
    protectedNames.add(env.recaptcha.legacySecretSlot);
  }
  if (env.turnstile) {
    protectedNames.add(env.turnstile.siteKeySlot);
    protectedNames.add(env.turnstile.secretKeySlot);
  }
  const nativeId = store.nativeSecretId;
  const destination = nativeId?.(key);
  const otherKeys = [...Object.entries(spec.secrets).filter(([name, s]) => name !== key && s.environments.includes(environment)).map(([name]) => name),
    ...imported.filter(name => name !== key), ...protectedNames];
  if (slot.ownership !== 'delegated' || !slot.environments.includes(environment) || isProviderOnlyDeployEnvKey(key.toUpperCase())
      || ['database-password', 'github-api-management', 'github-package-read'].includes(slot.credential!.kind)
      || !nativeId || !destination || otherKeys.some(name => nativeId(name) === destination)) {
    return { blocked: 'Choose a delegated application key with its own runtime destination in this environment.' };
  }
  const target = source.slice('dotenv:'.length, source.lastIndexOf('#'));
  const name = path.basename(target);
  if (!directory || source.slice(source.lastIndexOf('#') + 1) !== key || !/^\.env(?:\.[a-zA-Z0-9_-]+)*$/.test(name)
      || ![name, './' + name, path.join(directory, name)].includes(target)) {
    return { destination, blocked: `The declared dotenv source must select ${key} in a .env file at the root of this project's checkout.` };
  }
  const file = path.resolve(directory, name);
  let fd: number | undefined;
  try {
    const original = fs.lstatSync(file);
    if (!original.isFile()) return { destination, blocked: `The source for ${key} must be a regular file in the project checkout.` };
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (stat.isFile() && original.dev === stat.dev && original.ino === stat.ino && stat.nlink === 1 && stat.size <= 1024 * 1024) {
      const bytes = Buffer.alloc(stat.size + 1);
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) return { destination, blocked: `The source for ${key} changed. Reopen collection to review it.` };
      const entries = parseEnvContent(bytes.toString('utf8', 0, stat.size));
      const value = Object.hasOwn(entries, key) ? entries[key].trim() : undefined;
      if (value && !valueLooksLocal(value)) return { file, value, destination };
    }
  } catch { /* Never include file contents or system errors in the result. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return { destination, blocked: `Could not read a usable ${key} from ${file}. Select a regular dotenv file in the project checkout.` };
}
