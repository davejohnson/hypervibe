import { z } from 'zod';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import { handoffReviewSchema } from '../domain/plan/domain-handoff.js';
import type { EngineAuthentication, EngineStateIdentity, ProjectEngineState } from '../domain/ports/infrastructure-engine.port.js';
import { projectStateBindingSchema, projectStateLineageSchema, type ProjectStore } from '../domain/spec/project-engine-state.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { projectStateConfigurationAt, withProjectState } from '../adapters/providers/project-engine-state.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';
import type { CommandContext } from './context.js';

/*
 * The record of a moved address, shared between the computers that work on one app.
 *
 * Which copy counts depends on where the environment keeps its infrastructure records:
 *
 *   hosting.managementState "project" (Google Cloud): the copy in the project's state bucket is the one everyone works
 *     from. This computer's bindings are a working copy.
 *   anything else: the record stays on the computer that moved the address, exactly as before. Nothing here runs.
 *
 * On every plan, status, launch and apply for such an environment, before anything decides from the record:
 *
 *   shared copy unreadable           -> stop. Unknown is never read as "no record".
 *   only this computer has a record  -> publish it (how a record made before sharing existed gets there)
 *   only the shared store has one    -> use it here and say so (the normal teammate case)
 *   both, the same                   -> nothing
 *   both, different                  -> stop and ask one question: use the shared copy, or keep this computer's copy
 *
 * Hypervibe does not try to work out which copy is right, and changes made at a provider by hand are not modelled.
 * People coordinate changes to a shared environment themselves. The only guard is that a write replaces exactly the
 * shared copy this computer last saw, so two changes cannot both land.
 *
 * Stopping the forwarding leaves `record: null` rather than deleting the object. A computer that still holds the old
 * record then meets a difference and is asked, instead of quietly publishing the record again.
 *
 * The object is plain JSON in a bucket only the project's operators can read. It holds no credentials. The record never
 * goes into the committed bindings file: a file in the repository must not be able to claim an address.
 */
export type SharedRecordChoice = 'use-shared' | 'keep-local';
export type SharedRecordRead = { status: 'present'; value: unknown; generation: string } | { status: 'absent' } | { status: 'unknown'; reason: string };
export interface SharedRecordStore {
  read(): Promise<SharedRecordRead>;
  /** Replaces exactly the copy with this generation. "0" means there must be none yet. */
  write(value: unknown, generation: string): Promise<{ ok: true; generation: string } | { ok: false; reason: string }>;
}
export type SharedDnsStateAccess = Pick<EngineAuthentication, 'env' | 'redact'> & { projectState: (identity: EngineStateIdentity) => ProjectEngineState };
interface Params { project: Project; spec: ProjectSpec; environmentName: string }
type GcpStore = Extract<ProjectStore, { provider: 'gcp' }>;

const MARKER = 'edgeDomainShared';
const DNS = 'dnsEngine_edge-domain';
const markerSchema = z.object({ generation: z.string().regex(/^\d+$/), dnsLineage: projectStateLineageSchema.optional() }).strict();
const releasedSchema = z.object({ hostname: z.string().min(1), targetId: z.string().min(1), sourceService: z.string().min(1) }).strict();
const sharedSchema = z.object({ version: z.literal(1), environment: z.string().min(1), record: z.object({
  edgeDomain: handoffReviewSchema, released: releasedSchema.nullable(), dns: z.record(z.string(), z.unknown()).nullable(),
  dnsLineage: projectStateLineageSchema.nullable() }).strict().nullable() }).strict();
type SharedRecord = NonNullable<z.infer<typeof sharedSchema>['record']>;

/** The project store this environment's records belong in, or undefined when the environment keeps them on one computer. */
function projectStore(project: Project, spec: ProjectSpec, environment: Environment): GcpStore | undefined {
  const hosting = spec.environments[environment.name]?.hosting;
  if (hosting?.provider !== 'cloudrun' || hosting.managementState !== 'project' || environment.platformBindings.projectState === undefined) return undefined;
  const binding = projectStateBindingSchema.parse(environment.platformBindings.projectState);
  if (binding.store.provider !== 'gcp') throw new Error('The project state store belongs to a different cloud.');
  // Still on one computer until the reviewed move of its infrastructure records has finished.
  if (binding.stage !== 'active') return undefined;
  // The bucket name comes from a committed file. Accept only the one this repository and cloud project derive.
  withProjectState({ env: {}, redact: [] }, environment, parseGitHubRepoFromRemote(project.gitRemoteUrl),
    { provider: 'gcp', project: binding.store.project, region: binding.store.region }, project.name);
  return binding.store;
}

function googleRecordStore(project: Project, environment: Environment, store: GcpStore): SharedRecordStore {
  const name = encodeURIComponent(`hypervibe/v1/records/${project.id}/${environment.id}/moved-domain.json`);
  const headers = async () => ({ Authorization: `Bearer ${await movedDomainRecordDeps.token(project, environment, store)}` });
  const failed = (action: string, detail: string) => `Google Cloud Storage ${action} (${detail}).`;
  return {
    async read() {
      try {
        const response = await fetch(`https://storage.googleapis.com/storage/v1/b/${store.bucket}/o/${name}?alt=media`,
          { headers: await headers(), signal: AbortSignal.timeout(20_000) });
        if (response.status === 404) { await response.body?.cancel(); return { status: 'absent' }; }
        const generation = response.headers.get('x-goog-generation');
        if (!response.ok || !generation || !/^\d+$/.test(generation)) { await response.body?.cancel(); return { status: 'unknown', reason: failed('did not return it', `status ${response.status}`) }; }
        return { status: 'present', value: await response.json(), generation };
      } catch { return { status: 'unknown', reason: 'Google Cloud Storage could not be reached or this computer is not signed in to the project.' }; }
    },
    async write(value, generation) {
      try {
        const response = await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${store.bucket}/o?uploadType=media&name=${name}&ifGenerationMatch=${generation}`,
          { method: 'POST', headers: { ...await headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal: AbortSignal.timeout(20_000) });
        const saved = response.ok ? await response.json() as { generation?: unknown } : (await response.body?.cancel(), undefined);
        if (response.status === 412) return { ok: false, reason: 'someone else changed the shared copy first' };
        return typeof saved?.generation === 'string' && /^\d+$/.test(saved.generation) ? { ok: true, generation: saved.generation }
          : { ok: false, reason: failed('did not save it', `status ${response.status}`) };
      } catch { return { ok: false, reason: 'Google Cloud Storage could not be reached or this computer is not signed in to the project.' }; }
    },
  };
}

/** Replaced in tests. The defaults talk to the project's own Google Cloud storage with this operator's sign-in. */
export const movedDomainRecordDeps = {
  async store(_ctx: CommandContext, project: Project, spec: ProjectSpec, environment: Environment): Promise<SharedRecordStore | undefined | { unknown: string }> {
    try {
      const store = projectStore(project, spec, environment);
      return store && googleRecordStore(project, environment, store);
    } catch { return { unknown: 'The saved reference to the project\'s cloud storage does not match this repository and cloud project.' }; }
  },
  async token(project: Project, environment: Environment, store: GcpStore): Promise<string> {
    const { engineGcpAdapter } = await import('./infrastructure-engine.js');
    const adapter = await engineGcpAdapter(project, store.project, environment);
    if (!adapter) throw new Error('No Google Cloud sign-in for this project.');
    return adapter.engineAccessToken();
  },
  /** Copies the DNS engine's saved state for the address from this computer into the project store. */
  async publishDnsState(ctx: CommandContext, project: Project, spec: ProjectSpec, environment: Environment): Promise<{ lineage: string } | { failed: string }> {
    const destination = projectStore(project, spec, environment);
    if (!destination) return { failed: 'this environment no longer keeps its records in the project\'s cloud storage' };
    return (await import('./dns-engine.js')).publishEdgeDomainDnsState(ctx, project, environment, await stateAccess(project, environment, destination));
  },
  /** The id this computer gave its own connection to the DNS provider. Ids of connections differ between computers. */
  async localConnectionId(ctx: CommandContext, project: Project, record: SharedRecord): Promise<string | undefined> {
    const { selectDnsConnection } = await import('../adapters/dns-observation/connections.js');
    const hints = [parseGitHubRepoFromRemote(project.gitRemoteUrl), record.edgeDomain.hostname, record.edgeDomain.zone.zoneName].filter((hint): hint is string => Boolean(hint));
    const scope = record.dns?.connectionScope;
    const selected = selectDnsConnection(ctx, 'cloudflare', hints, typeof scope === 'string' ? scope : undefined);
    return selected && 'connection' in selected ? selected.connection.id : undefined;
  },
};

async function stateAccess(project: Project, environment: Environment, store: GcpStore, lineage?: string): Promise<SharedDnsStateAccess> {
  const token = await movedDomainRecordDeps.token(project, environment, store);
  return { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token }, redact: [token], projectState: identity => {
    // Only the DNS engine's own state for this project goes here. Hosting state keeps its committed, reviewed partitions.
    if (!identity.provider.startsWith('dns-') || identity.projectId !== project.id || identity.partition !== 'environment') throw new Error('This state does not belong with the moved address.');
    return { ...projectStateConfigurationAt(store, identity), ...(lineage && { lineage }) };
  } };
}

/** Where the DNS engine keeps the state of a moved address once its record is shared. Undefined: on this computer, as before. */
export async function sharedDnsStateAccess(_ctx: CommandContext, project: Project, environment: Environment): Promise<SharedDnsStateAccess | undefined> {
  const marker = markerSchema.safeParse(environment.platformBindings[MARKER]);
  if (!marker.success || !marker.data.dnsLineage || environment.platformBindings.projectState === undefined) return undefined;
  const binding = projectStateBindingSchema.parse(environment.platformBindings.projectState);
  if (binding.store.provider !== 'gcp' || binding.stage !== 'active') throw new Error('The shared DNS state for this address is unavailable.');
  withProjectState({ env: {}, redact: [] }, environment, parseGitHubRepoFromRemote(project.gitRemoteUrl),
    { provider: 'gcp', project: binding.store.project, region: binding.store.region }, project.name);
  return stateAccess(project, environment, binding.store, marker.data.dnsLineage);
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ENCRYPTED_DNS_FIELDS: readonly string[] = ['recordsEncrypted', 'ownersEncrypted', 'configurationEncrypted'];
/** Each computer encrypts these fields with its own key, so the shared copy carries what they contain instead. */
function portableDns(ctx: CommandContext, binding: Record<string, unknown>): Record<string, unknown> {
  return plain(Object.fromEntries(Object.entries(binding).map(([key, value]) => ENCRYPTED_DNS_FIELDS.includes(key) && typeof value === 'string'
    ? [key.slice(0, -'Encrypted'.length), ctx.secretStore.decryptObject(value)] : [key, value])));
}
function localDns(ctx: CommandContext, portable: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(portable).map(([key, value]) => ENCRYPTED_DNS_FIELDS.includes(`${key}Encrypted`)
    ? [`${key}Encrypted`, ctx.secretStore.encryptObject(value)] : [key, value]));
}
/** The connection id is this computer's own name for its DNS connection, so it takes no part in the comparison. */
const fingerprint = (record: SharedRecord | null) => canonicalJsonSha256(record && plain({ ...record, released: null, edgeDomain: { ...record.edgeDomain, dnsConnectionId: '' } }));

type Local = { state: 'none' } | { state: 'released' } | { state: 'busy' | 'unreadable' } | { state: 'held'; record: SharedRecord };
function localCopy(ctx: CommandContext, target: Environment): Local {
  const marker = markerSchema.safeParse(target.platformBindings[MARKER]);
  const saved = target.platformBindings.edgeDomain;
  // A marker without a record means this computer stopped the forwarding and has not yet cleared the shared copy.
  if (saved === undefined) return { state: marker.success ? 'released' : 'none' };
  const review = handoffReviewSchema.safeParse(saved);
  if (!review.success || review.data.targetId !== target.id || review.data.projectId !== target.projectId) return { state: 'unreadable' };
  const dns = target.platformBindings[DNS];
  // A DNS change that was interrupted can only be finished where it started: its saved plan is on this computer.
  if (dns && typeof dns === 'object' && (dns as { attempt?: unknown }).attempt) return { state: 'busy' };
  const source = ctx.repos.environments.findByProjectAndName(target.projectId, review.data.sourceEnvironment);
  const released = releasedSchema.safeParse(source?.platformBindings.edgeDomainReleased);
  try {
    return { state: 'held', record: { edgeDomain: review.data, released: released.success ? released.data : null,
      dns: dns && typeof dns === 'object' ? portableDns(ctx, dns as Record<string, unknown>) : null,
      dnsLineage: marker.success ? marker.data.dnsLineage ?? null : null } };
  } catch { return { state: 'unreadable' }; }
}

function saveLocal(ctx: CommandContext, target: Environment, record: SharedRecord | null, generation: string, connectionId?: string): boolean {
  const next: Record<string, unknown> = { ...target.platformBindings };
  for (const key of ['edgeDomain', DNS, MARKER]) delete next[key];
  if (record) {
    next.edgeDomain = { ...record.edgeDomain, ...(connectionId && { dnsConnectionId: connectionId }) };
    if (record.dns) next[DNS] = localDns(ctx, record.dns);
    next[MARKER] = { generation, ...(record.dnsLineage && { dnsLineage: record.dnsLineage }) };
  }
  if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(target, next)) return false;
  const review = record?.edgeDomain ?? handoffReviewSchema.safeParse(target.platformBindings.edgeDomain).data;
  const source = review && ctx.repos.environments.findByProjectAndName(target.projectId, review.sourceEnvironment);
  if (!source || source.id === target.id) return true;
  const held = releasedSchema.safeParse(source.platformBindings.edgeDomainReleased);
  // The old environment's note that its address moved here travels with the record, so its own plans read the same on every computer.
  if (record?.released && record.released.targetId === target.id && !held.success) ctx.repos.environments.updatePlatformBindings(source.id, { edgeDomainReleased: record.released });
  if (!record && held.success && held.data.targetId === target.id && source.platformBindings.dnsEngine === undefined) {
    ctx.repos.environments.updatePlatformBindings(source.id, { edgeDomainReleased: undefined });
  }
  return true;
}

async function publish(ctx: CommandContext, params: Params, target: Environment, store: SharedRecordStore, local: Extract<Local, { state: 'held' | 'released' }>,
  generation: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  let record = local.state === 'held' ? local.record : null;
  if (record?.dns && !record.dnsLineage) {
    try {
      const moved = await movedDomainRecordDeps.publishDnsState(ctx, params.project, params.spec, target);
      if ('failed' in moved) return { ok: false, reason: moved.failed };
      record = { ...record, dnsLineage: moved.lineage };
    } catch { return { ok: false, reason: 'its DNS state could not be copied to the project\'s cloud storage' }; }
  }
  const written = await store.write({ version: 1, environment: target.id, record }, generation);
  if (!written.ok) return written;
  ctx.repos.environments.updatePlatformBindings(target.id, { [MARKER]: record ? { generation: written.generation, ...(record.dnsLineage && { dnsLineage: record.dnsLineage }) } : undefined });
  return { ok: true };
}

function relevant(params: Params, target: Environment | null): target is Environment {
  // Only an environment that forwards an address, is meant to, or has shared one before is ever looked up in the store.
  return Boolean(target && (params.spec.environments[params.environmentName]?.edgeDomain || target.platformBindings.edgeDomain !== undefined
    || target.platformBindings[MARKER] !== undefined));
}

/**
 * Brings this computer's record of a moved address and the shared copy into agreement before anything reads the record.
 * `blocked` stops every decision that depends on it. `notes` say, in the result, what was adopted or published.
 */
export function syncMovedDomainRecord(ctx: CommandContext, params: Params, choice?: SharedRecordChoice): Promise<{ blocked?: string; notes: string[]; singleComputer?: string }> {
  return reconcile(ctx, params, choice, false);
}

/**
 * For status: reads both copies and says what it found. It changes nothing, here or in the shared store, and moves no
 * DNS state. The next plan for the environment is what brings the copies into agreement or asks.
 */
export async function describeMovedDomainRecord(ctx: CommandContext, params: Params): Promise<string[]> {
  const found = await reconcile(ctx, params, undefined, true);
  return [...found.notes, ...(found.blocked ? [found.blocked] : [])];
}

async function reconcile(ctx: CommandContext, params: Params, choice: SharedRecordChoice | undefined, reportOnly: boolean): Promise<{ blocked?: string; notes: string[]; singleComputer?: string }> {
  const name = params.environmentName;
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, name);
  if (!relevant(params, target)) return { notes: [] };
  const store = await movedDomainRecordDeps.store(ctx, params.project, params.spec, target);
  if (!store) return { notes: [], ...(target.platformBindings.edgeDomain !== undefined && { singleComputer: `The record of the address forwarded to ${name} is kept only on this computer, because ${name} keeps its infrastructure records on one computer. A teammate's computer cannot see or change it.` }) };
  const unreadable = (reason: string) => reportOnly ? { notes: [`Hypervibe could not read the shared record of the moved address for ${name} from the project's cloud storage. ${reason} What status shows about that address comes from this computer's copy only, and plans for ${name} will stop until the shared record can be read.`] } : ({ notes: [], blocked: `Hypervibe could not read the shared record of the moved address for ${name} from the project's cloud storage. ${reason} It cannot tell whether a teammate has changed that record, so nothing that depends on it will run. Check that this computer is signed in to the project's Google Cloud account and try again.` });
  if ('unknown' in store) return unreadable(store.unknown);
  const local = localCopy(ctx, target);
  // The existing checks already report a record that cannot be read, and an interrupted DNS change is finished here first.
  if (local.state === 'unreadable' || local.state === 'busy') return { notes: [] };
  const read = await store.read();
  if (read.status === 'unknown') return unreadable(read.reason);
  const parsed = read.status === 'present' ? sharedSchema.safeParse(read.value) : undefined;
  if (parsed && (!parsed.success || parsed.data.environment !== target.id || parsed.data.record
    && (parsed.data.record.edgeDomain.targetId !== target.id || parsed.data.record.edgeDomain.projectId !== target.projectId))) {
    return unreadable('The copy stored there is not a record Hypervibe can read for this environment.');
  }
  const shared = parsed?.success ? { record: parsed.data.record, generation: (read as { generation: string }).generation } : undefined;
  const address = (local.state === 'held' ? local.record : shared?.record)?.edgeDomain.hostname ?? 'the address';
  if (reportOnly) {
    const next = `Status changed nothing. The next hv_plan for ${name}`;
    if (local.state === 'none') return { notes: shared?.record ? [`A teammate saved a record that ${address} is forwarded to ${name}. It is in the project's shared cloud storage but not on this computer yet. ${next} will bring it here.`] : [] };
    if (!shared) return { notes: [`The record of ${address} for ${name} is only on this computer, not in the project's shared cloud storage. ${next} will save it there for your teammates.`] };
    const agree = local.state === 'held' ? Boolean(shared.record) && fingerprint(local.record) === fingerprint(shared.record) : !shared.record;
    return { notes: agree ? [] : [`This computer's record of the moved address ${address} differs from the copy in the project's shared cloud storage. ${next} will ask which one to keep.`] };
  }
  const adopt = async (lead: string) => {
    const record = shared!.record;
    const connectionId = record ? await movedDomainRecordDeps.localConnectionId(ctx, params.project, record).catch(() => undefined) : undefined;
    if (!saveLocal(ctx, target, record, shared!.generation, connectionId)) return { notes: [], blocked: `${name} changed on this computer while its record was being updated. Nothing was replaced. Try again.` };
    return { notes: [`${lead} ${record ? `${address} is forwarded to ${name}; that record is now on this computer too.` : `${address} is no longer forwarded to ${name}, and this computer's record of it was removed.`}`] };
  };
  const send = async (lead: string, generation: string, mustSucceed: boolean) => {
    if (local.state !== 'held' && local.state !== 'released') return { notes: [] };
    const sent = await publish(ctx, params, target, store, local, generation);
    if (sent.ok) return { notes: [`${lead}The record of ${address} for ${name} is now saved in the project's shared cloud storage, so teammates work from the same copy.`] };
    const kept = `The record of ${address} for ${name} is still kept only on this computer, because it could not be saved to the project's shared cloud storage (${sent.reason}).`;
    return mustSucceed ? { notes: [], blocked: `${kept} Nothing was changed. Try again.` } : { notes: [`${kept} Everything works as before from this computer; teammates cannot see the record until a later plan saves it.`] };
  };
  if (!shared) {
    // Never shared before. A computer that already shared it once (it has the marker) would mean the shared copy vanished: unknown.
    if (local.state === 'none') return { notes: [] };
    if (target.platformBindings[MARKER] !== undefined && local.state === 'held') return unreadable('The copy this computer last saw there is gone.');
    return send('', '0', false);
  }
  if (local.state === 'none') return shared.record ? adopt('Using the shared record a teammate saved:') : { notes: [] };
  const same = local.state === 'held' ? Boolean(shared.record) && fingerprint(local.record) === fingerprint(shared.record) : !shared.record;
  if (same) {
    const marker = markerSchema.safeParse(target.platformBindings[MARKER]);
    const wanted = shared.record ? { generation: shared.generation, ...(shared.record.dnsLineage && { dnsLineage: shared.record.dnsLineage }) } : undefined;
    if (canonicalJsonSha256(marker.success ? marker.data : null) !== canonicalJsonSha256(wanted ?? null)) ctx.repos.environments.updatePlatformBindings(target.id, { [MARKER]: wanted });
    return { notes: [] };
  }
  if (choice === 'use-shared') return adopt('You chose the shared copy.');
  if (choice === 'keep-local') return send('You chose to keep this computer\'s copy. ', shared.generation, true);
  return { notes: [], blocked: `This computer's record of the moved address ${address} differs from the copy in the project's shared cloud storage. Hypervibe does not guess which one is right. Run hv_plan scope="domain-handoff" for ${name} with sharedRecord="use-shared" to replace this computer's copy with the shared one, or sharedRecord="keep-local" to make this computer's copy the shared one. Check with whoever last changed this address if you are unsure.` };
}

/**
 * Saves this computer's record to the shared store right after a step changed it. Returns a sentence for the result when
 * that did not work; the step itself has already happened and its record is safe on this computer.
 */
export async function publishMovedDomainRecord(ctx: CommandContext, params: Params): Promise<string | undefined> {
  const target = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  if (!relevant(params, target)) return undefined;
  const store = await movedDomainRecordDeps.store(ctx, params.project, params.spec, target);
  if (!store) return undefined;
  const later = `The shared record of the moved address for ${params.environmentName} could not be updated`;
  const next = 'This computer has the current record. Run hv_plan scope="domain-handoff" here to save it for your teammates.';
  if ('unknown' in store) return `${later}. ${store.unknown} ${next}`;
  const local = localCopy(ctx, target);
  if (local.state !== 'held' && local.state !== 'released') return undefined;
  const marker = markerSchema.safeParse(target.platformBindings[MARKER]);
  const sent = await publish(ctx, params, target, store, local, marker.success ? marker.data.generation : '0');
  return sent.ok ? undefined : `${later} (${sent.reason}). ${next}`;
}
