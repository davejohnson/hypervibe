import { acquireMigrationTargetLease } from '../adapters/db/migration-target-lease.js';
import type { Project } from '../domain/entities/project.entity.js';
import { databaseEnvAliasKeys } from '../domain/services/database-env.js';
import { workloadReadersForSecret } from '../domain/services/workload-access.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import type { CommandContext } from './context.js';
import { engineSecretStore, isBuildTokenKey, type CollectResult } from './engine-secrets.js';
import { escapeHtml, servePastePage } from './local-paste-page.js';
import { requestingAgent } from './requesting-agent.js';

interface CopyRequest { project: Project; fromEnv: string; env: string; key: string }

// Only references cross the approval boundary. Bind the page to the physical stores
// as well as the spec because a local cloud connection can change independently.
async function prepare(ctx: CommandContext, { project, fromEnv, env, key }: CopyRequest) {
  const stored = new SpecStore().get(project);
  const spec = stored?.spec;
  const slot = spec?.secrets?.[key];
  const eligible = (name: string) => {
    const entry = spec?.environments[name];
    return entry?.hosting?.provider === 'cloudrun' && slot?.environments.includes(name)
      && !entry.removeEnvVars?.includes(key) && !databaseEnvAliasKeys(entry).has(key);
  };
  if (!stored || !spec || fromEnv === env || slot?.ownership !== 'delegated' || isBuildTokenKey(key)
    || !eligible(fromEnv) || !eligible(env)) {
    return { blocked: 'Choose one outside key declared in two different Google Cloud environments of this app.' };
  }
  const readers = workloadReadersForSecret(spec, env, key);
  if (!readers.length) return { blocked: 'No service is set up to use this key.' };
  const source = await engineSecretStore(ctx, project, spec, fromEnv);
  if ('blocked' in source) return source;
  const target = await engineSecretStore(ctx, project, spec, env);
  if ('blocked' in target) return target;
  const from = source.nativeSecretId?.(key);
  const to = target.nativeSecretId?.(key);
  if (!from || !to || from === to || source.retainedAliasConflict?.([key]) || target.retainedAliasConflict?.([key])) {
    return { blocked: 'Hypervibe could not verify two distinct application key locations.' };
  }
  const version = await source.copyVersion?.(key);
  if (!version || !source.readVersion) return { blocked: 'The source needs a verified version of this outside key.' };
  if (!target.writeInitial || await target.copyVersion?.(key) !== null) {
    return { blocked: 'The destination must have an empty, verified place for this key. No existing value will be replaced.' };
  }
  const review = JSON.stringify(['copy', project.id, stored.revision, fromEnv, env, key, from, version, to, readers]);
  return { review, from, to, version, readers, revision: stored.revision, source, target };
}

export async function copyOutsideKey(ctx: CommandContext, request: CopyRequest): Promise<CollectResult> {
  const { project, fromEnv, env, key } = request;
  const preview = await prepare(ctx, request);
  if ('blocked' in preview) return { status: 'blocked', message: preview.blocked };
  const page = await servePastePage({
    key: preview.review, provider: 'secret', scope: env,
    spec: {
      confirmCopy: true, agent: requestingAgent(), tabTitle: 'Copy a key',
      titleHtml: 'Copy ' + escapeHtml(key) + '?',
      leadHtml: 'The original stays in ' + escapeHtml(fromEnv) + '. Future changes are separate.',
      rows: [['App', project.name], ['From', fromEnv + ' · ' + preview.from + ' · version ' + preview.version],
        ['To', env + ' · ' + preview.to], ['Services', preview.readers.join(', ')]],
      storedWhere: 'Saved in Google Secret Manager for ' + env,
      done: { title: 'Key copied', note: 'Your agent can now review which services will use it.' },
    },
    accept: async () => {
      const lease = acquireMigrationTargetLease(project.id, env);
      if (!lease) return { ok: false, error: 'Another transfer is in progress.' };
      try {
        const current = await prepare(ctx, request);
        if ('blocked' in current || current.review !== preview.review) {
          return { ok: false, error: 'The key or its destination changed. Request a new review.' };
        }
        const held = await current.source.readVersion?.(key, current.version);
        if (!held?.value) return { ok: false, error: 'Could not read the reviewed key version.' };
        const stillCurrent = () => new SpecStore().get(project)?.revision === current.revision;
        if (!stillCurrent() || !current.target.writeInitial || await current.target.writeInitial(key, held.value, stillCurrent) !== undefined) {
          return { ok: false, error: 'Could not confirm the copy. Check the destination before trying again.' };
        }
        return { ok: true, message: key + ' is saved for ' + env + '.' };
      } finally { lease.close(); }
    },
  });
  if (page.status === 'failed') return { status: 'blocked', message: page.message };
  if (page.status === 'connected') return { status: 'collected', keys: [key] };
  return { status: 'needs_secrets', keys: [key], message: page.message, ...(page.url && { url: page.url }) };
}
