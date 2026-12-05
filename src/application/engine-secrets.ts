import { retainedAliasConflict, retainDatabaseAliasImports } from './engine-database-alias-imports.js';
import type { EngineBinding } from './infrastructure-engine.js';
import { recaptchaInputGuidance } from '../domain/spec/recaptcha.js';
import { turnstileInputGuidance } from '../domain/spec/turnstile.js';
import fs from 'fs';
import { hashEnvValue } from '../domain/ports/observe.port.js';
import path from 'path';
import type { Project } from '../domain/entities/project.entity.js';
import { isEngineManaged } from '../domain/services/infrastructure-engine-selection.js';
import { databaseEnvAliasKeys } from '../domain/services/database-env.js';
import { BUILD_TOKEN_KEYS } from '../domain/services/runtime-env-policy.js';
import { valueLooksLocal } from '../domain/services/deploy-env-file.js';
import { parseEnvFile } from '../utils/env-parser.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';
import { contextRows } from './local-connect-page.js';
import { escapeHtml, serveMultiPastePage, type PasteField } from './local-paste-page.js';
import { checkKnownSecret, keyHintHtml, KNOWN_SECRETS } from './local-secret-page.js';
import { serveRevealPage } from './local-reveal-page.js';
import { requestingAgent } from './requesting-agent.js';
import { declaredDotenvCollection } from './declared-dotenv-collection.js';

/**
 * Where an OpenTofu-managed environment keeps its runtime settings: Google
 * Secret Manager on GCP, Parameter Store on AWS, Key Vault on Azure. Observation
 * reports presence. Private comparison exposes only a fingerprint, and only
 * the owner’s local reveal page may show a value.
 */
export interface EngineSecretStore {
  /** "Google Secret Manager", "AWS Parameter Store", "Azure Key Vault" */
  name: string;
  observe(key: string): Promise<'present' | 'absent' | { unknown: string }>;
  /** Saves a value; returns a displayable error on failure. */
  write(key: string, value: string): Promise<string | undefined>;
  /**
   * Reads one value for the owner’s local page or the store’s private hash comparison. Callers must never log it or put it in a command result.
   * Optional for stores that do not support owner reveal.
   */
  read?(key: string): Promise<{ value: string } | { error: string }>;
  /** Checks whether any selected destination still contains a retired database alias import. */
  retainedAliasConflict?(keys: string[]): string | undefined;
  /** Exact native destination for a delegated runtime setting, including its cloud scope. */
  nativeSecretId?(key: string): string;
  /** Private comparison. null means verified absent. undefined means unknown. */
  inspectValueHash?(key: string): Promise<string | null | undefined>;
}

/** Compare selected runtime settings inside the secret-store boundary without exposing their values. */
export function withRuntimeInspection<T extends EngineSecretStore>(store: T, nativeSecretId: (key: string) => string): T & EngineSecretStore {
  return { ...store, nativeSecretId, inspectValueHash: async key => {
    const exists = await store.observe(key);
    if (exists === 'absent') return null;
    if (exists !== 'present' || !store.read) return undefined;
    const current = await store.read(key);
    return 'value' in current ? hashEnvValue(current.value) : undefined;
  } };
}

export async function engineSecretStore(ctx: CommandContext, project: Project, spec: ProjectSpec, environmentName: string): Promise<EngineSecretStore | { blocked: string }> {
  const { cloudEngineFor, gcpEngine } = await import('./cloud-engines.js');
  const store = await (cloudEngineFor(spec, environmentName) ?? gcpEngine).secretStore(ctx, project, spec, environmentName);
  if ('blocked' in store) return store;
  const aliases = databaseEnvAliasKeys(spec.environments[environmentName]!);
  const conflict = (keys: string[]) => {
    const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
    const saved = environment?.platformBindings.engine as EngineBinding | undefined;
    const retained = retainDatabaseAliasImports(saved ?? {}, aliases).retainedDatabaseAliasImports;
    return retainedAliasConflict(retained, keys, store.nativeSecretId);
  };
  // A local collection or reveal page can outlive the apply that retires an import.
  const { read, inspectValueHash } = store;
  return { ...store, retainedAliasConflict: conflict,
    write: async (key, value) => conflict([key]) ?? store.write(key, value),
    ...(read && { read: async (key: string) => {
      const error = conflict([key]);
      return error ? { error } : read(key);
    } }),
    ...(inspectValueHash && { inspectValueHash: async (key: string) => conflict([key]) ? undefined : inspectValueHash(key) }),
  };
}

/**
 * Runtime settings an outside service issues (API keys and the like), which
 * Hypervibe never invents: keys declared in the spec for this environment
 * (ownership other than "hypervibe") and keys copied in by a migration.
 */
export function engineOutsideKeys(spec: ProjectSpec, environmentName: string, importedSecrets: string[] = []): string[] {
  const declared = Object.entries(spec.secrets ?? {})
    .filter(([, secret]) => secret.ownership !== 'hypervibe' && secret.environments.includes(environmentName))
    .map(([key]) => key);
  const environment = spec.environments?.[environmentName];
  // The managed engines supply declared database aliases from the target login, even if an old migration imported the same name.
  const aliases = environment?.services && isEngineManaged(environment) ? databaseEnvAliasKeys(environment) : undefined;
  return [...new Set([...declared, ...importedSecrets.filter(key => !aliases?.has(key))])].sort();
}

/** Outside keys the spec declares required: false: the app runs without them, so a missing value never blocks. */
export function optionalOutsideKeys(spec: ProjectSpec, environmentName: string): string[] {
  return engineOutsideKeys(spec, environmentName).filter((key) => {
    const declared = spec.secrets?.[key];
    return Boolean(declared && 'required' in declared && declared.required === false);
  });
}

/** Outside keys that authenticate private package installs. They are mounted into image builds and never given to running services. */
export { BUILD_TOKEN_KEYS };
export const isBuildTokenKey = (key: string): boolean => (BUILD_TOKEN_KEYS as readonly string[]).includes(key);
/** The package token this environment declares, if any. */
export function buildTokenKey(spec: ProjectSpec, environmentName: string): string | undefined {
  return engineOutsideKeys(spec, environmentName).find(isBuildTokenKey);
}

/** Resolves only a declared, present build token. Unknown access and required absence stop the build. */
export async function presentBuildTokenKey(spec: ProjectSpec, environmentName: string, observe: EngineSecretStore['observe']): Promise<{ key?: string } | { error: string }> {
  for (const key of engineOutsideKeys(spec, environmentName).filter(isBuildTokenKey)) {
    const state = await observe(key);
    if (typeof state === 'object') return { error: state.unknown };
    if (state === 'present') return { key };
    if (!optionalOutsideKeys(spec, environmentName).includes(key)) return { error: `Build token ${key} is not stored. Run hv_secrets to supply it before building.` };
  }
  return {};
}

/** The outside keys with no value yet; unknown stops everything rather than guessing absence. */
export async function missingOutsideKeys(store: EngineSecretStore, keys: string[]): Promise<{ missing: string[] } | { blocked: string }> {
  const missing: string[] = [];
  for (const key of keys) {
    const observed = await store.observe(key);
    if (typeof observed === 'object') return { blocked: observed.unknown };
    if (observed === 'absent') missing.push(key);
  }
  return { missing };
}

/**
 * Values the repository already has for these keys: `.env.<environment>` first,
 * then the shared `.env` (one value for every environment). Values that only
 * work on this computer (localhost URLs) are left out. Read here, never shown.
 */
export function localKeyValues(directory: string | undefined, environmentName: string, keys: string[]): Record<string, { value: string; file: string }> {
  if (!directory) return {};
  const files = [...(/^[A-Za-z0-9_-]+$/.test(environmentName) ? [`.env.${environmentName}`] : []), '.env'];
  const found: Record<string, { value: string; file: string }> = {};
  for (const file of files) {
    const full = path.join(directory, file);
    if (!fs.existsSync(full)) continue;
    let parsed: Record<string, string>;
    try { parsed = parseEnvFile(full); } catch { continue; }
    for (const key of keys) {
      const value = parsed[key]?.trim();
      if (!found[key] && value && !valueLooksLocal(value)) found[key] = { value, file };
    }
  }
  return found;
}

export type CollectResult =
  | { status: 'collected'; keys: string[] }
  | { status: 'needs_secrets'; keys: string[]; url?: string; message: string }
  | { status: 'blocked'; message: string };

/**
 * Collects outside keys on one local page: each with a link to the issuing
 * service's key page and a live check where Hypervibe knows one. Values go
 * straight to the environment's secret store, never through chat. With no keys
 * given, it asks for every declared or imported key that has no value yet.
 */
export async function collectOutsideKeys(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; environmentName: string; importedSecrets?: string[]; keys?: string[];
  purpose?: string; waitMs?: number; openBrowser?: (url: string) => void;
  /** The environment's store; resolved from its cloud when omitted. */
  store?: EngineSecretStore;
  /** The local repository: keys already in its .env files are offered there (one click each, value never shown). */
  sourceDirectory?: string;
  /** Launch only fills missing slots, even when its planner has already named them. */
  missingOnly?: boolean;
}): Promise<CollectResult> {
  const store = params.store ?? await engineSecretStore(ctx, params.project, params.spec, params.environmentName);
  if ('blocked' in store) return { status: 'blocked', message: store.blocked };
  const outside = engineOutsideKeys(params.spec, params.environmentName, params.importedSecrets);
  const unknown = (params.keys ?? []).filter((key) => !outside.includes(key));
  if (unknown.length) {
    return { status: 'blocked', message: `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not a runtime setting of ${params.environmentName}. Declare ${unknown.length === 1 ? 'it' : 'them'} in the spec's secrets first.` };
  }
  const named = params.keys?.length ? params.keys : undefined;
  let keys = named ?? outside;
  const conflict = store.retainedAliasConflict?.(keys);
  if (conflict) return { status: 'blocked', message: conflict };
  const missingOnly = !named || params.missingOnly === true;
  if (missingOnly) {
    const missing = await missingOutsideKeys(store, keys);
    if ('blocked' in missing) return { status: 'blocked', message: missing.blocked };
    keys = missing.missing;
  }
  if (!keys.length) return { status: 'collected', keys: [] };

  const environmentSpec = params.spec.environments[params.environmentName]!;
  const googleKeys = recaptchaInputGuidance(environmentSpec.recaptcha, keys, params.environmentName)
    ?? turnstileInputGuidance(environmentSpec.turnstile, keys, params.environmentName);
  if (googleKeys) return { status: 'needs_secrets', keys, message: googleKeys };
  const forwardedFrom = Object.values(params.spec.environments)
    .find((other) => (other as { domainTarget?: { environment?: string } }).domainTarget?.environment === params.environmentName)?.domain;
  const domain = (forwardedFrom ?? environmentSpec.domain)?.trim().toLowerCase() ?? params.project.name;
  // Settings issued with a key (a reCAPTCHA site key) go on the same page, right after it.
  const declaredKeys = keys.filter(key => params.spec.secrets?.[key]?.credential?.source?.startsWith('dotenv:'));
  const defaults = keys.filter(key => !declaredKeys.includes(key));
  const local: Record<string, { file: string; value: string }> = defaults.length ? localKeyValues(params.sourceDirectory, params.environmentName, defaults) : {};
  const destinations = new Map<string, string>();
  const sourceRows: Array<[string, string]> = [];
  const declaredSource = (key: string) => declaredDotenvCollection(params.spec, params.environmentName, key, params.sourceDirectory, store, params.importedSecrets);
  for (const key of declaredKeys) {
    const selected = declaredSource(key)!;
    if ('blocked' in selected && (!selected.destination || !missingOnly && keys.length === 1)) {
      return { status: 'blocked', message: selected.blocked };
    }
    const destination = selected.destination!;
    destinations.set(key, destination);
    sourceRows.push([key + ' destination', destination]);
    if ('blocked' in selected) {
      sourceRows.push([key + ' source', selected.blocked]);
      continue;
    }
    local[key] = selected;
  }
  const companionOf = (key: string) => Object.entries(KNOWN_SECRETS).find(([, known]) => known.companions?.some((companion) => companion.key === key));
  const optional = (key: string) => { const declared = params.spec.secrets?.[key]; return Boolean(declared && 'required' in declared && declared.required === false); };
  const fields: PasteField[] = keys.map((key) => {
    const purpose = params.spec.secrets?.[key]?.credential?.purpose;
    const fromFile = { ...(purpose ? { description: purpose } : {}),
      ...(local[key] ? { fromFile: path.resolve(params.sourceDirectory ?? '.', local[key]!.file) } : {}), ...(optional(key) ? { optional: true } : {}) };
    const parent = companionOf(key);
    if (parent) return { id: key, ...fromFile, noteHtml: parent[1].companions!.find((companion) => companion.key === key)!.hintHtml };
    const known = KNOWN_SECRETS[key];
    return known
      ? { id: key, ...fromFile, link: { url: known.url, label: `Open ${known.service}'s key page`, hintHtml: keyHintHtml(known), copy: { label: 'Name it', value: `${domain}-${params.environmentName}` } } }
      : { id: key, ...fromFile };
  });
  const agent = requestingAgent();
  const collected = await serveMultiPastePage({
    key: JSON.stringify(['collect', params.project.id, params.environmentName, missingOnly, keys,
      [...destinations].map(([key, destination]) => [key, local[key]?.file, destination])]), provider: 'secret', scope: params.environmentName,
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}), ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    accept: async (key, value) => {
      let fromFile = typeof value === 'object' && 'fromFile' in value ? local[key] : undefined;
      if (fromFile && destinations.has(key)) {
        const current = declaredSource(key);
        if (!current || 'blocked' in current || current.file !== fromFile.file || current.value !== fromFile.value || current.destination !== destinations.get(key)) {
          return { ok: false, error: 'The declared source or destination changed. Reopen collection to review the current selection.' };
        }
        fromFile = current;
      }
      if (typeof value !== 'string' && !fromFile) return { ok: false, error: 'Paste the value from the service that issued it.' };
      const secret = fromFile ? fromFile.value : value as string;
      const known = KNOWN_SECRETS[key];
      const rejected = known ? await checkKnownSecret(known, secret) : undefined;
      if (rejected) return { ok: false, error: fromFile ? `The value in ${fromFile.file} was rejected: ${rejected}` : rejected };
      if (missingOnly && await store.observe(key) !== 'absent') {
        return { ok: false, error: `Could not confirm that ${key} is still empty. Reopen collection. To replace an existing value, request that key by name.` };
      }
      const failure = await store.write(key, secret);
      if (failure) return { ok: false, error: `Hypervibe could not save it to ${store.name}. Try saving the same value again. A value that is already stored is not saved twice.` };
      const how = fromFile ? `saved from ${fromFile.file}` : 'saved';
      return { ok: true, message: known?.check ? `${how}, ${known.service} accepted it` : how };
    },
    spec: {
      tabTitle: `Keys for ${params.environmentName}`, eyebrow: 'Add keys',
      titleHtml: `Add ${keys.length} key${keys.length === 1 ? '' : 's'} for ${escapeHtml(params.environmentName)}`,
      leadHtml: `${escapeHtml(agent)} needs ${keys.length === 1 ? 'this key' : 'these keys'} from the services ${escapeHtml(params.project.name)} uses${params.purpose ? ` to ${escapeHtml(params.purpose)}` : ''}. ${Object.keys(local).length ? 'Use a value your .env files already have, or create' : 'Create'} each one, paste it, and save.`,
      rows: [...contextRows({ agent, project: params.project.name, environment: params.environmentName }), ['Domain', domain], ...sourceRows],
      fields, agent, storedWhere: `Saved to ${store.name} for ${params.environmentName}`, doneTitle: 'All keys are saved',
    },
  });
  if (collected.status !== 'connected') {
    return { status: 'needs_secrets', keys, ...(collected.url ? { url: collected.url } : {}),
      message: collected.message ?? `Open the page and add ${keys.join(', ')}; then run the same command again.` };
  }
  return { status: 'collected', keys };
}

export type RevealResult =
  | { status: 'viewed'; key: string; message: string }
  | { status: 'waiting'; key: string; url?: string; message: string }
  | { status: 'blocked'; message: string };

/**
 * Lets the owner copy one secret Hypervibe generated for their app, on a local
 * page. This is the single place a stored value leaves the store: it goes to a
 * browser on this computer after a click, and the result reports only that it
 * was viewed. Keys an outside service issued are not shown; their issuer is
 * the place to read them.
 */
export async function revealGeneratedSecret(ctx: CommandContext, params: {
  project: Project; spec: ProjectSpec; environmentName: string; key: string;
  waitMs?: number; openBrowser?: (url: string) => void; store?: EngineSecretStore;
}): Promise<RevealResult> {
  const declared = params.spec.secrets?.[params.key];
  if (!declared || declared.ownership !== 'hypervibe' || !declared.environments.includes(params.environmentName)) {
    return { status: 'blocked', message: `${params.key} is not a secret Hypervibe generated for ${params.environmentName}. Only generated secrets can be copied this way; a key from an outside service is read from that service.` };
  }
  const store = params.store ?? await engineSecretStore(ctx, params.project, params.spec, params.environmentName);
  if ('blocked' in store) return { status: 'blocked', message: store.blocked };
  const conflict = store.retainedAliasConflict?.([params.key]);
  if (conflict) return { status: 'blocked', message: conflict };
  if (!store.read) return { status: 'blocked', message: `Copying a generated secret is not available for ${store.name} yet.` };
  const present = await store.observe(params.key);
  if (present !== 'present') {
    return { status: 'blocked', message: typeof present === 'object' ? present.unknown : `${params.key} has no value yet. Run hv_plan and hv_apply for ${params.environmentName} first.` };
  }
  const agent = requestingAgent();
  const page = await serveRevealPage({
    key: `reveal:${params.project.id}:${params.environmentName}:${params.key}`,
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}), ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    read: () => store.read!(params.key),
    spec: {
      tabTitle: `${params.key} for ${params.environmentName}`, name: params.key,
      leadHtml: `Hypervibe generated this key for ${params.project.name}. Copy it to give another app or tool access. ${agent} asked for this page and cannot see the value.`,
      rows: contextRows({ agent, project: params.project.name, environment: params.environmentName }),
      agent, readFrom: `Read from ${store.name} for ${params.environmentName}`,
    },
  });
  return { status: page.status, key: params.key, ...(page.url ? { url: page.url } : {}), message: page.message };
}
