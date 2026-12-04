import { HYPERVIBE_VERSION } from '../../version.js';
import { projectStateBindingSchema } from './project-engine-state.js';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { serviceInstanceIntentsSchema } from '../ports/service-instance.port.js';
import { serviceInstanceHistory, serviceInstanceIntentFingerprint } from '../services/service-instance-recovery.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { reconcileRuntimeObservationWorkflow } from '../services/runtime-observation-workflow.js';
import { bucketArchiveBindings, mergeBucketArchiveBindings } from './bucket-archive-bindings.js';
import { runtimeObservationIntent, runtimeObserverSchema } from './runtime-observation.js';
import { repoBindingsFileSchema } from './repo-bindings.schema.js';
import type { Environment } from '../entities/environment.entity.js';
import type { EnvironmentSpec } from './spec.schema.js';
import type { Project } from '../entities/project.entity.js';
import { findRepoRoot, readRepoSpecFile, repositoryMatchesProjectIdentity, repoSpecEnabled } from './repo-spec-file.js';
import { withStorageInstanceScopes } from '../services/storage-instance-identity.js';
import { checkoutPreview, primaryWorkspaceDirectory } from '../../lib/workspace-context.js';
import { parseServiceVolumeBindings } from '../services/service-volume.service.js';
import type { ServiceVolumeComponentBinding } from '../ports/service-volume.port.js';
import { databaseCheckpointBindings } from '../services/database-checkpoint.js';
import { backupPolicyAttempts, mergeBackupPolicyAttempts } from '../services/backup-policy-attempts.js';
import { projectRecoveryDatabases, recoveryDatabaseBindings } from '../services/recovery-database-bindings.js';
import type { Component } from '../entities/component.entity.js';
import { taskDefinitionIdentity } from './aws-task-definition.js';
import { parseHostingBindings } from '../ports/hosting.port.js';

// Bindings are the inverse of the spec's source-of-truth contract: the DB
// column `environments.platform_bindings` is authoritative (it holds data the
// sanitizer strips), and `.hypervibe/bindings.json` is a sanitized export so
// teammates can converge the same provider resources.

export interface RepoBindingsEnvironment {
  platformBindings: Record<string, unknown>;
}

export interface RepoBindingsFile {
  version: 1;
  hypervibe?: { writtenBy: string; oldestReader: string };
  project: string;
  environments: Record<string, RepoBindingsEnvironment>;
}

const HYPERVIBE_DIR = '.hypervibe';
const BINDINGS_FILE = 'bindings.json';
const SENSITIVE_KEY_PATTERN = /(^|_)?(secret|token|password|connectionstring|connectionurl|databaseurl|databaseprivateurl|privateurl|privatekey|apikey)($|_)?/i;
const LOCAL_ONLY_BINDING_KEYS = new Set([
  'trafficOnlyDomainId', 'testInboundEmail', 'testInboundRetirement', 'dnsEngine_test-inbound-email', 'dnsEngine_google-https',
  'domainHandoff', 'domainHandoffRoute', 'domainHandoffIncoming', 'edgeDomain', 'directDomain', 'directDomainSwitch', 'edgeDomainReleased', 'dnsEngine_edge-domain', 'edgeDomainShared',
  'delegatedEnvBindings',
  'credentialUpdates',
  'runtimeRollouts',
  'hostMoveWake',
  'runtimeObserverCleanup',
  'delegatedActionsBindings',
  'repositoryVariableOwnership',
  'serviceInstanceCreateHistory',
]);

function bindingsPath(root: string): string {
  return path.join(root, HYPERVIBE_DIR, BINDINGS_FILE);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function repoOmittedBindingKey(key: string): boolean {
  return LOCAL_ONLY_BINDING_KEYS.has(key)
    || SENSITIVE_KEY_PATTERN.test(key.replace(/[^a-z0-9]/gi, ''));
}

function mergeSanitizedBindingObject(
  existing: Record<string, unknown>,
  repoBindings: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...repoBindings };
  for (const [key, existingValue] of Object.entries(existing)) {
    if (!(key in repoBindings)) {
      if (repoOmittedBindingKey(key)) {
        merged[key] = existingValue;
      }
      continue;
    }
    const existingRecord = asRecord(existingValue);
    const repoRecord = asRecord(repoBindings[key]);
    if (existingRecord && repoRecord) {
      merged[key] = mergeSanitizedBindingObject(existingRecord, repoRecord);
    }
  }
  return merged;
}

function mergeVolumeRecovery<T extends ServiceVolumeComponentBinding>(previous: T, next: T, name: string): T {
  if (previous.externalId !== undefined && next.externalId !== undefined && previous.externalId !== next.externalId) {
    throw new Error(`Repository service-volume identity conflicts with retained local state for ${name}.`);
  }
  const rank = { creating: 0, identified: 1, bound: 2 };
  return rank[next.state] >= rank[previous.state] ? next : previous;
}

/** Repository metadata cannot discard or reassign retained provider/DNS ownership. */
function retainDomainRecovery(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  merged: Record<string, unknown>
): void {
  const local = parseHostingBindings({ platformBindings: { domainDns: existing.domainDns } }).domainDns;
  const next = parseHostingBindings({ platformBindings: { domainDns: incoming.domainDns } }).domainDns;
  if (!local) return; // An absent local identity may still be reconstructed from its export.
  const conflict = () => new Error('Repository domain recovery identity conflicts with retained local state.');
  for (const key of ['provider', 'projectId', 'environmentId'] as const) {
    if (existing[key] !== undefined && incoming[key] !== undefined && existing[key] !== incoming[key]) throw conflict();
  }
  const identityKeys = ['name', 'providerDomainId', 'serviceName', 'serviceId', 'environmentId', 'zoneId', 'recreateRevision'] as const;
  for (const key of identityKeys) {
    if (local[key] !== undefined && next?.[key] !== undefined && local[key] !== next[key]) throw conflict();
  }
  const incomingService = local.serviceName ? asRecord(asRecord(incoming.services)?.[local.serviceName]) : null;
  if (local.serviceId && incomingService?.serviceId !== undefined && incomingService.serviceId !== local.serviceId) throw conflict();

  const retained = { ...asRecord(merged.domainDns) };
  for (const key of identityKeys) {
    if (local[key] !== undefined) retained[key] = local[key];
  }
  if (local.creationAcknowledged === true) retained.creationAcknowledged = true;
  if (local.records !== undefined || next?.records !== undefined) {
    const localIds = new Set((local.records ?? []).map(record => record.id));
    const ownsRecovery = Boolean(local.providerDomainId || local.creationAcknowledged || localIds.size);
    const exactOwner = ['provider', 'projectId', 'environmentId'].every(key =>
      typeof existing[key] === 'string' && existing[key] && existing[key] === incoming[key])
      && ['name', 'providerDomainId', 'serviceName', 'serviceId', 'environmentId', 'zoneId'].every(key =>
        typeof local[key] === 'string' && local[key] && local[key] === next?.[key]);
    const records = new Map<string, NonNullable<typeof local.records>[number]>();
    for (const record of [...(local.records ?? []), ...(next?.records ?? [])]) {
      if (!localIds.has(record.id) && ownsRecovery && !exactOwner) throw conflict();
      const previous = records.get(record.id);
      if (previous && (previous.name !== record.name || previous.type !== record.type || previous.target !== record.target)) throw conflict();
      records.set(record.id, record);
    }
    retained.records = [...records.values()];
  }
  merged.domainDns = retained;
}

/**
 * Overlay the sanitized repository export onto authoritative local bindings.
 * Top-level bindings absent from the export retain the historical merge
 * behavior. Within a shared binding, only fields omitted by the sanitizer are
 * retained so ordinary public metadata can still be removed by the export.
 */
export function mergeRepoPlatformBindings(
  existing: Record<string, unknown>,
  repoBindings: Record<string, unknown>
): Record<string, unknown> {
  if ([repoBindings.domainDns, repoBindings.dnsEngine].some(slot => asRecord(slot)?.trafficOnlyDomainId !== undefined)) {
    throw new Error('The DNS adoption receipt must come from the local verified import.');
  }
  if (Object.hasOwn(repoBindings, 'dnsEngine_google-https')) throw new Error('Google frontend DNS ownership must come from its saved engine state.');
  if (['testInboundEmail', 'testInboundRetirement', 'dnsEngine_test-inbound-email'].some(key => Object.hasOwn(repoBindings, key))) {
    throw new Error('Dedicated test inbox creation receipts and DNS state cannot be imported from repository bindings.');
  }
  if (['domainHandoff', 'domainHandoffRoute', 'domainHandoffIncoming', 'edgeDomain', 'directDomain', 'directDomainSwitch', 'edgeDomainReleased', 'dnsEngine_edge-domain', 'edgeDomainShared'].some(key => Object.hasOwn(repoBindings, key))) {
    throw new Error('Private hostname transfer receipts and DNS state cannot be imported from repository bindings.');
  }
  if (Object.hasOwn(repoBindings, 'runtimeObserverCleanup')) throw new Error('Pending runtime observer cleanup is local only and cannot be imported.');
  const repoEngine = asRecord(repoBindings.engine);
  if (Object.hasOwn(repoEngine ?? {}, 'hostMoveWake')) throw new Error('A database move worker pause must be recorded locally before changing the worker.');
  const localEngine = asRecord(existing.engine);
  if (localEngine?.hostMoveWake && asRecord(localEngine.hostMoveWake)?.phase !== 'resumed' && Object.hasOwn(repoBindings, 'engine')) {
    const localDatabase = asRecord(localEngine.database), incomingDatabase = asRecord(repoEngine?.database);
    if (!repoEngine || repoEngine.tornDownAt || repoEngine.kind !== localEngine.kind
      || localDatabase?.instanceName !== incomingDatabase?.instanceName
      || asRecord(localDatabase?.moveTo)?.instanceName !== asRecord(incomingDatabase?.moveTo)?.instanceName
      || !isDeepStrictEqual(asRecord(localEngine.databaseHost)?.identity, asRecord(repoEngine.databaseHost)?.identity)) {
      throw new Error('A database move worker pause is active. The repository cannot replace its source or destination.');
    }
  }
  if (Object.hasOwn(repoEngine ?? {}, 'runtimeSecretGrantOrigins') || (Object.hasOwn(repoBindings, 'engine') && !repoEngine
    && Object.hasOwn(asRecord(existing.engine) ?? {}, 'runtimeSecretGrantOrigins'))) throw new Error('Runtime secret grant ownership is local only and cannot be imported.');
  if (Object.hasOwn(repoBindings, 'serviceInstanceCreateHistory')) throw new Error('Service instance attempt history is private local evidence and cannot be imported.');
  if (Object.hasOwn(repoBindings, 'repositoryVariableOwnership')) throw new Error('Repository-variable ownership and recovery state are local only and cannot be imported.');
  if (Object.hasOwn(repoBindings, 'credentialUpdates')) throw new Error('Credential acceptance and recovery state are local only and cannot be imported.');
  if (Object.hasOwn(repoBindings, 'runtimeRollouts')) throw new Error('Runtime configuration expectations and activation requirements are local only and cannot be imported.');
  if (existing.recoveryDatabases !== undefined) recoveryDatabaseBindings(existing.recoveryDatabases);
  if (repoBindings.recoveryDatabases !== undefined) recoveryDatabaseBindings(repoBindings.recoveryDatabases);
  const localVolumes = parseServiceVolumeBindings({ platformBindings: existing });
  const incomingVolumes = parseServiceVolumeBindings({ platformBindings: repoBindings });
  if (!localVolumes || !incomingVolumes) {
    throw new Error('Malformed retained service-volume bindings; refusing to overwrite recovery state.');
  }
  if (existing.projectState !== undefined) {
    const local = projectStateBindingSchema.parse(existing.projectState);
    if (repoBindings.projectState !== undefined) {
      const incoming = projectStateBindingSchema.parse(repoBindings.projectState);
      for (const previous of local.partitions) {
        const next = incoming.partitions.find(p => p.partition === previous.partition && p.environmentId === previous.environmentId);
        if (!next) throw new Error('This checkout\'s bindings file is missing a cloud state location this computer has already recorded for the environment. '
          + 'The checkout is probably older than the last applied change: run git pull, or switch back to the branch that has it. Nothing was changed.');
        if (previous.lineage && next.lineage !== previous.lineage)
          throw new Error('The repository would discard or change an established project state lineage.');
      }
      if (local.googleOperator && canonicalJsonSha256(local.googleOperator) !== canonicalJsonSha256(incoming.googleOperator ?? null)) {
        throw new Error('The repository changed the verified Google deployment or runtime identity.');
      }
      if (local.repository !== incoming.repository || local.project !== incoming.project || local.environment !== incoming.environment
        || canonicalJsonSha256(local.store) !== canonicalJsonSha256(incoming.store) || local.stage === 'active' && incoming.stage !== local.stage) {
        throw new Error('The repository project state conflicts with the recorded cloud store.');
      }
    }
  }
  const merged: Record<string, unknown> = { ...existing, ...repoBindings };
  const localInstances = serviceInstanceIntentsSchema.parse(existing.serviceInstanceCreates ?? {});
  const incomingInstances = serviceInstanceIntentsSchema.parse(repoBindings.serviceInstanceCreates ?? {});
  for (const [name, intent] of Object.entries(incomingInstances)) {
    const local = localInstances[name];
    const identity = (value: typeof intent) => {
      const { workflowId: _workflow, completed: _done, recoveryApproval: _approval, ...base } = value; return base;
    };
    if (intent.recoveryApproval && (!local?.recoveryApproval || canonicalJsonSha256(intent.recoveryApproval) !== canonicalJsonSha256(local.recoveryApproval)))
      throw new Error('Repository data cannot introduce or change a private service instance recovery approval.');
    if (local && (canonicalJsonSha256(identity(local)) !== canonicalJsonSha256(identity(intent))
      || local.workflowId && intent.workflowId && local.workflowId !== intent.workflowId)
      || intent.completed && !local?.completed)
      throw new Error('Conflicting service instance recovery cannot replace accepted intent.');
    if (local && !local.workflowId && intent.workflowId) localInstances[name] = { ...local, workflowId:intent.workflowId };
  }
  if (Object.keys(localInstances).length || Object.keys(incomingInstances).length)
    merged.serviceInstanceCreates = { ...incomingInstances, ...localInstances };
  if (existing.backupPolicyAttempts !== undefined || repoBindings.backupPolicyAttempts !== undefined) {
    merged.backupPolicyAttempts = mergeBackupPolicyAttempts(existing.backupPolicyAttempts, repoBindings.backupPolicyAttempts);
  }
  if (existing.databaseCheckpoints !== undefined || repoBindings.databaseCheckpoints !== undefined) {
    merged.databaseCheckpoints = databaseCheckpointBindings(
      { resilience: { checkpoints: existing.databaseCheckpoints } },
      { databaseCheckpoints: repoBindings.databaseCheckpoints }
    );
  }
  for (const [key, repoValue] of Object.entries(repoBindings)) {
    if (key === 'serviceInstanceCreates') continue;
    if (key === 'databaseCheckpoints' || key === 'backupPolicyAttempts') continue;
    if (key === 'serviceVolumes' && existing[key] !== undefined) {
      const retained = { ...incomingVolumes, ...localVolumes };
      for (const [name, next] of Object.entries(incomingVolumes)) {
        const previous = localVolumes[name];
        if (!previous) { retained[name] = next; continue; }
        const previousTarget = previous.target;
        const nextTarget = next.target;
        if (previous.provider !== next.provider
          || (['projectId', 'environmentId', 'serviceId', 'mountPath'] as const).some((field) => previousTarget[field] !== nextTarget[field])
          || JSON.stringify(Object.entries(previousTarget.instanceScope ?? {}).sort()) !== JSON.stringify(Object.entries(nextTarget.instanceScope ?? {}).sort())
          || (previous.state === 'staged') !== (next.state === 'staged')) {
          throw new Error(`Repository service-volume identity conflicts with retained local state for ${name}.`);
        }
        if (previous.state === 'staged' && next.state === 'staged') {
          const components = { ...next.components, ...previous.components };
          for (const [key, component] of Object.entries(next.components)) {
            components[key] = previous.components[key]
              ? mergeVolumeRecovery(previous.components[key], component, `${name}/${key}`)
              : component;
          }
          retained[name] = { ...previous, components };
        } else if (previous.state !== 'staged' && next.state !== 'staged') {
          retained[name] = mergeVolumeRecovery(previous, next, name);
        }
      }
      merged[key] = retained;
      continue;
    }
    const existingRecord = asRecord(existing[key]);
    const repoRecord = asRecord(repoValue);
    if (existingRecord && repoRecord) {
      merged[key] = mergeSanitizedBindingObject(existingRecord, repoRecord);
    }
  }
  if (existing.bucketArchives !== undefined || repoBindings.bucketArchives !== undefined) {
    merged.bucketArchives = mergeBucketArchiveBindings(existing.bucketArchives, repoBindings.bucketArchives);
  }
  retainDomainRecovery(existing, repoBindings, merged);
  // The repository can still hold the pre-dispatch marker after a failed
  // export. Only an exact, privately archived attempt with active local replacement
  // intent and no new local recovery is suppressed; different
  // or newly introduced recovery remains active and vetoes later writes.
  const history = serviceInstanceHistory(existing.serviceInstanceCreateHistory);
  const recoveries = asRecord(merged.serviceCreateRecovery);
  if (recoveries) {
    const retained = { ...recoveries };
    for (const entry of history) {
      const {record} = entry;
      const name = record.serviceName;
      const intent = localInstances[name];
      const sameTarget = intent && canonicalJsonSha256(intent.target) === canonicalJsonSha256(record.target)
        && intent.provider === record.marker.provider;
      // An authoritative local marker remains active even if its bytes match.
      if (asRecord(existing.serviceCreateRecovery)?.[name] !== undefined) continue;
      if (retained[name] === undefined || canonicalJsonSha256(retained[name]) !== entry.digest) continue;
      if (sameTarget && intent.priorCreateRecoverySha256 === entry.digest) {
        if (intent.recoveryApproval && !history.some(receipt => receipt.record.disposition === 'operator-confirmed-unresolved-rearchive'
          && receipt.record.serviceName === name && canonicalJsonSha256(receipt.record.target) === canonicalJsonSha256(intent.target)
          && canonicalJsonSha256(receipt.record.approval) === canonicalJsonSha256(intent.recoveryApproval)
          && intent.recoveryApproval!.intentSha256 === serviceInstanceIntentFingerprint(intent)))
          throw new Error('Private service instance recovery approval could not be verified.');
        delete retained[name];
      } else if (record.disposition === 'operator-confirmed-unresolved-rearchive') {
        // Completed recovery is a local receipt, not authority to import or
        // erase a later unresolved attempt. Reject a stale file explicitly.
        throw new Error('Repository recovery marker conflicts with a completed private instance recovery; refresh the accepted bindings export.');
      }
    }
    merged.serviceCreateRecovery = retained;
  }
  // A completed local receipt remains authoritative until its export succeeds.
  // Stale files cannot erase or redirect the service ID committed with it.
  for (const [name, intent] of Object.entries(localInstances)) {
    if (!intent.completed) continue;
    if (intent.recoveryApproval && !history.some(entry => entry.record.disposition === 'operator-confirmed-unresolved-rearchive'
      && entry.record.serviceName === name && canonicalJsonSha256(entry.record.target) === canonicalJsonSha256(intent.target)
      && canonicalJsonSha256(entry.record.approval) === canonicalJsonSha256(intent.recoveryApproval)
      && intent.recoveryApproval!.intentSha256 === serviceInstanceIntentFingerprint(intent)))
      throw new Error('Private service instance recovery approval could not be verified.');
    const localService = asRecord(asRecord(existing.services)?.[name]);
    const incomingService = asRecord(asRecord(repoBindings.services)?.[name]);
    if (localService?.serviceId !== intent.target.serviceId
      || incomingService?.serviceId && incomingService.serviceId !== intent.target.serviceId)
      throw new Error('Conflicting completed service instance identity.');
    merged.services = { ...asRecord(merged.services), [name]:localService };
  }
  const released = asRecord(existing.edgeDomainReleased);
  if (typeof released?.hostname === 'string') {
    // Export can lag the atomic move. Keep a stale source checkout from reclaiming the target's live hostname or DNS state.
    if (!existing.domainDns && asRecord(merged.domainDns)?.name === released.hostname) delete merged.domainDns;
    if (!existing.maintenance && asRecord(asRecord(merged.maintenance)?.edge)?.hostname === released.hostname) delete merged.maintenance;
    if (!existing.dnsEngine && asRecord(merged.dnsEngine)?.domain === released.hostname) delete merged.dnsEngine;
    const services = asRecord(merged.services);
    const service = typeof released.sourceService === 'string' ? asRecord(services?.[released.sourceService]) : null;
    if (services && service && Array.isArray(service.customDomains)) merged.services = { ...services,
      [String(released.sourceService)]: { ...service, customDomains: service.customDomains.filter(name => name !== released.hostname) } };
  }
  if (!parseServiceVolumeBindings({ platformBindings: merged })) {
    throw new Error('Malformed or duplicate merged service-volume identity; refusing to overwrite recovery state.');
  }
  keepLocalReleaseFacts(existing, merged);
  return keepTaskRevisions(existing, merged);
}

function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitize);
  }
  const record = asRecord(value);
  if (!record) {
    return value;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (repoOmittedBindingKey(key)) {
      continue;
    }
    const sanitizedChild = sanitize(child);
    const sanitizedRecord = asRecord(sanitizedChild);
    if (sanitizedRecord && Object.keys(sanitizedRecord).length === 0) {
      continue;
    }
    sanitized[key] = sanitizedChild;
  }
  return sanitized;
}

function presentStorageInstanceScopes(platformBindings: Record<string, unknown>): Record<string, unknown> {
  const storage = asRecord(platformBindings.storage);
  const providerContexts = asRecord(platformBindings.storageProviders);
  if (!storage || !providerContexts) return platformBindings;
  return {
    ...platformBindings,
    storage: withStorageInstanceScopes(storage, providerContexts),
  };
}

/**
 * What a release changes on AWS and Azure. These stay on the computer that released and are never written to the
 * repository, so a release does not change the committed file. A computer without them reads them from the cloud.
 */
const RELEASE_FACTS: Record<string, string[]> = {
  aws: ['imageUri', 'webImageUri', 'pendingReleaseImage', 'imageHasDockerfile'],
  azure: ['image', 'imageCommit', 'imageEvidence', 'verifiedWebReleases'],
};

function withoutReleaseFacts(bindings: Record<string, unknown>): Record<string, unknown> {
  let result = bindings;
  for (const [provider, facts] of Object.entries(RELEASE_FACTS)) {
    const native = asRecord(bindings[provider]);
    if (native?.kind !== 'opentofu' || !facts.some(field => Object.hasOwn(native, field))) continue;
    result = { ...result, [provider]: Object.fromEntries(Object.entries(native).filter(([field]) => !facts.includes(field))) };
  }
  return result;
}

/**
 * This computer's own release facts win. A file written by an earlier version may still carry them: they are kept
 * only when this computer has none, as a starting point that the cloud is asked to confirm before it is used.
 */
function keepLocalReleaseFacts(existing: Record<string, unknown>, merged: Record<string, unknown>): void {
  for (const [provider, facts] of Object.entries(RELEASE_FACTS)) {
    const local = asRecord(existing[provider]), next = asRecord(merged[provider]);
    if (!local || !next || next.kind !== 'opentofu' || next.tornDownAt !== undefined) continue;
    const kept = { ...next };
    for (const field of facts) {
      if (local[field] !== undefined) kept[field] = local[field];
      else if (facts.some(other => local[other] !== undefined)) delete kept[field];
    }
    merged[provider] = kept;
  }
}

/**
 * A release moves an AWS worker or scheduled job to a new revision of the same task. That number says nothing
 * about what the environment is, so it stays where it was: `kept` holds the values that win, and a revision from
 * it replaces the one in `bindings` whenever both name the same task.
 */
export function keepTaskRevisions(kept: Record<string, unknown> | undefined, bindings: Record<string, unknown>): Record<string, unknown> {
  const from = asRecord(kept?.services), services = asRecord(bindings.services);
  if (!from || !services || bindings.provider !== 'aws') return bindings;
  let changed = false;
  const next = Object.fromEntries(Object.entries(services).map(([name, value]) => {
    const service = asRecord(value), source = asRecord(from[name]);
    if (!service || !source || service.resourceType !== source.resourceType || !['ecs-service', 'ecs-task'].includes(String(service.resourceType))) return [name, value];
    const stable = { ...service };
    for (const key of service.resourceType === 'ecs-task' ? ['taskDefinitionArn', 'serviceId'] : ['taskDefinitionArn']) {
      const family = typeof service[key] === 'string' ? taskDefinitionIdentity(service[key])?.familyArn : undefined;
      if (family && typeof source[key] === 'string' && source[key] !== service[key] && taskDefinitionIdentity(source[key])?.familyArn === family) {
        stable[key] = source[key]; changed = true;
      }
    }
    return [name, stable];
  }));
  return changed ? { ...bindings, services: next } : bindings;
}

function sanitizePlatformBindings(raw: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitize(raw) as Record<string, unknown>;
  if (raw.bucketArchives !== undefined) sanitized.bucketArchives = bucketArchiveBindings.parse(raw.bucketArchives);
  if (raw.runtimeObserver) {
    const observer = runtimeObserverSchema.parse(raw.runtimeObserver);
    sanitized.runtimeObserver = observer;
    const original = asRecord(raw.services); const services = asRecord(sanitized.services) ?? {};
    // A secret-shaped logical service name may be omitted by generic export.
    // Preserve only the existing native identities which match the verified observer.
    for (const [name, service] of Object.entries(observer.services)) {
      if (Object.hasOwn(services, name) || !original || !Object.hasOwn(original, name)) continue;
      const source = asRecord(original[name]);
      if (observer.provider === 'gcp') {
        const field = service.workloadKind === 'cron' ? 'jobName' : service.workloadKind === 'worker' ? 'workerPoolName' : 'serviceId';
        if (source && source[field] === service.serviceId.split('/').at(-1)) services[name] = { [field]: source[field] };
      } else if (source && Object.entries(service).every(([key, value]) => source[key] === value)) services[name] = service;
    }
    sanitized.services = services;
  }
  if (raw.projectState !== undefined) sanitized.projectState = projectStateBindingSchema.parse(raw.projectState);
  if (raw.serviceInstanceCreates !== undefined) sanitized.serviceInstanceCreates = Object.fromEntries(
    Object.entries(serviceInstanceIntentsSchema.parse(raw.serviceInstanceCreates)).filter(([, intent]) => intent.completed !== true));
  if (raw.recoveryDatabases !== undefined) sanitized.recoveryDatabases = recoveryDatabaseBindings(raw.recoveryDatabases);
  if (raw.backupPolicyAttempts !== undefined) {
    // Strict value-free identities remain recoverable even for secret-shaped names.
    sanitized.backupPolicyAttempts = backupPolicyAttempts(raw.backupPolicyAttempts);
  }
  if (raw.databaseCheckpoints !== undefined) {
    // Strict non-secret checkpoint identities must survive even when their
    // reviewed logical intent id contains a word such as "token".
    sanitized.databaseCheckpoints = databaseCheckpointBindings({}, raw);
  }
  if (raw.serviceVolumes !== undefined) {
    const serviceVolumes = parseServiceVolumeBindings({ platformBindings: raw });
    if (!serviceVolumes) throw new Error('Malformed retained service-volume bindings cannot be exported or imported safely.');
    // Logical names can contain "token". Only this strictly value-free identity
    // schema bypasses generic key redaction; arbitrary metadata never does.
    sanitized.serviceVolumes = serviceVolumes;
  }
  return sanitized;
}

function parseDocument(raw: unknown, file: string, projectName?: string): RepoBindingsFile {
  const parsed = repoBindingsFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(
      `${file} does not match the repository bindings schema: ${issues}. `
      + 'Fix the file (or intentionally delete it when no shared bindings should remain) and retry.'
    );
  }
  const stamp = parsed.data.hypervibe;
  if (stamp && newerVersion(stamp.oldestReader, HYPERVIBE_VERSION)) {
    throw new Error(`${file} was written by Hypervibe ${stamp.writtenBy} and needs Hypervibe ${stamp.oldestReader} or newer. This is ${HYPERVIBE_VERSION}. `
      + 'Upgrade Hypervibe and retry. Nothing was changed.');
  }
  if (projectName && parsed.data.project !== projectName) {
    throw new Error(
      `${file} belongs to project "${parsed.data.project}", not resolved project "${projectName}". `
      + 'Use the matching checkout or repair the repository bindings project identity before retrying.'
    );
  }

  const normalized: RepoBindingsFile['environments'] = {};
  for (const [envName, value] of Object.entries(parsed.data.environments)) {
    normalized[envName] = {
      platformBindings: sanitizePlatformBindings(value.platformBindings),
    };
  }
  return {
    version: 1,
    ...(stamp ? { hypervibe: stamp } : {}),
    project: parsed.data.project,
    environments: normalized,
  };
}

/** Compares release numbers only; a pre-release of the same number counts as that number. */
function newerVersion(required: string, current: string): boolean {
  const parts = (version: string) => version.split('-')[0]!.split('.').map(Number);
  const [a, b] = [parts(required), parts(current)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

function readExistingBindingsFile(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return null;
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw new Error(`${file} could not be read${code ? ` (${code})` : ''}. Fix the file permissions and retry.`);
  }
}

function parseBindingsJson(raw: string, file: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(
      `${file} is not valid JSON. Fix the file (or intentionally delete it when no shared bindings should remain) and retry.`
    );
  }
}

export function readRepoBindingsFile(projectName?: string, startDir = primaryWorkspaceDirectory()): { path: string; document: RepoBindingsFile } | null {
  if (!repoSpecEnabled()) {
    return null;
  }
  const root = findRepoRoot(startDir);
  if (!root) {
    return null;
  }
  const file = bindingsPath(root);
  const raw = readExistingBindingsFile(file);
  if (raw === null) return null;
  const document = parseDocument(parseBindingsJson(raw, file), file, projectName);
  return { path: file, document };
}

// Read committed objects by ID. A missing object, offline origin or dirty export
// cannot establish that a file replaces previously recorded provider identities.
function bindingGit(root: string, args: string[]): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, encoding: 'utf8', timeout: 5_000, maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_NO_LAZY_FETCH: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true', GCM_INTERACTIVE: 'never' },
  }).trim();
}

type BindingExport = { path: string; document: RepoBindingsFile };

function bindingsAt(file: BindingExport, commit: string): RepoBindingsFile {
  const root = path.dirname(path.dirname(file.path));
  const raw = bindingGit(root, ['show', commit + ':' + HYPERVIBE_DIR + '/' + BINDINGS_FILE]);
  return parseDocument(parseBindingsJson(raw, file.path), file.path, file.document.project);
}

export function bindingSourceCommit(file: BindingExport, published = false): string | null {
  const root = path.dirname(path.dirname(file.path));
  try {
    const commit = published
      ? bindingGit(root, ['ls-remote', '--exit-code', '--', 'origin', 'HEAD']).split('\t')[0]!
      : bindingGit(root, ['rev-parse', '--verify', 'HEAD']);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return null;
    return isDeepStrictEqual(bindingsAt(file, commit), file.document) ? commit : null;
  } catch { return null; }
}

/** Preserve every binding except observations that a release can change on the same workload. */
function releaseTargets(bindings: Record<string, unknown>): Record<string, unknown> {
  // Workflow receipts identify files, not cloud resources. Rollback authenticates
  // them separately against GitHub's published release branch.
  const { releaseWorkflows: _workflows, ...resources } = bindings;
  const provider = resources.provider;
  if (provider !== 'aws' && provider !== 'azure') return resources;
  const data = asRecord(resources[provider]);
  if (!data || data.kind !== 'opentofu') return resources;
  const target = { ...data };
  const services = asRecord(bindings.services);
  if (provider === 'azure') {
    for (const field of ['image', 'imageCommit', 'imageEvidence']) delete target[field];
    const releases = asRecord(data.verifiedWebReleases);
    if (releases) {
      const retained = { ...releases };
      for (const [name, revision] of Object.entries(releases)) {
        const receipt = asRecord(revision);
        if (receipt && asRecord(services?.[name])?.url === 'https://' + receipt.hostname
          && Object.keys(receipt).every(key => ['image', 'commit', 'hostname', 'revisionId'].includes(key))) delete retained[name];
      }
      if (Object.keys(retained).length) target.verifiedWebReleases = retained;
      else delete target.verifiedWebReleases;
    }
  } else {
    for (const field of ['imageUri', 'webImageUri', 'pendingReleaseImage', 'imageHasDockerfile']) delete target[field];
  }
  const result = { ...resources, [provider]: target };
  if (provider === 'aws' && services) {
    result.services = Object.fromEntries(Object.entries(services).map(([name, value]) => {
      const service = asRecord(value);
      if (!service || !['ecs-service', 'ecs-task'].includes(String(service.resourceType))) return [name, value];
      const stable = { ...service };
      for (const key of service.resourceType === 'ecs-task' ? ['taskDefinitionArn', 'serviceId'] : ['taskDefinitionArn']) {
        const family = typeof service[key] === 'string' && taskDefinitionIdentity(service[key])?.familyArn;
        if (family) stable[key] = family;
      }
      return [name, stable];
    }));
  }
  return result;
}

export function sameReleaseTargets(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return isDeepStrictEqual(releaseTargets(a), releaseTargets(b));
}

/** Rollback can use its own release receipt when the rest of the tracked export still matches HEAD. */
export function matchesLocalReleaseExport(root: string, project: string, environment: Environment,
  published: string, recorded: Record<string, unknown>): boolean {
  const file = bindingsPath(root);
  const raw = bindingGit(root, ['show', published + ':' + HYPERVIBE_DIR + '/' + BINDINGS_FILE]);
  const original = repoBindingsFileSchema.parse(parseBindingsJson(raw, file));
  const previous = original.environments[environment.name];
  if (original.project !== project || !previous || isDeepStrictEqual(previous.platformBindings, recorded)
    || !sameReleaseTargets(previous.platformBindings, recorded)) return false;
  original.environments[environment.name] = { platformBindings: recorded };
  return readExistingBindingsFile(file) === JSON.stringify(original, null, 2) + '\n';
}

/**
 * The HEAD commit when the working file is exactly what HEAD holds. A local write that leaves the file like that
 * published nothing new, so this device still agrees with HEAD and has nothing waiting to appear in Git.
 */
export function unchangedBindingExport(file: string): string | null {
  try {
    const raw = readExistingBindingsFile(file);
    return raw === null ? null : bindingSourceCommit({ path: file, document: parseDocument(parseBindingsJson(raw, file), file) });
  } catch { return null; }
}

/** A local provider write must appear in Git after this checkout before another device can replace it. */
export function pendingBindingExport(file: string): string | null {
  const root = path.dirname(path.dirname(file));
  try {
    const base = bindingGit(root, ['rev-parse', '--verify', 'HEAD']);
    return `export:${base}`;
  } catch { return null; }
}

export function bindingSourceAdvances(
  file: BindingExport, previous: string, published: string, environment: string, recorded: Record<string, unknown>,
): boolean {
  if (previous === published) return false;
  try {
    const root = path.dirname(path.dirname(file.path));
    const pending = /^export:([0-9a-f]{40,64})$/.exec(previous);
    const base = pending?.[1] ?? previous;
    bindingGit(root, ['merge-base', '--is-ancestor', base, published]);
    if (pending) {
      const pathspec = HYPERVIBE_DIR + '/' + BINDINGS_FILE;
      const commits = bindingGit(root, ['rev-list', '--reverse', '--first-parent', '--ancestry-path', base + '..' + published, '--', pathspec]);
      const matches = (commit: string) => !!bindingGit(root, ['ls-tree', commit, '--', pathspec])
        && isDeepStrictEqual(bindingsAt(file, commit).environments[environment]?.platformBindings, recorded);
      // Another environment can be published in the same commit. Prove a change
      // to these exact IDs after the local write, including after a Git revert.
      let matched = matches(base);
      for (const commit of commits.split('\n').filter(Boolean)) {
        const next = matches(commit);
        if (next && !matched) return true;
        matched = next;
      }
      return false;
    }
    return isDeepStrictEqual(bindingsAt(file, previous).environments[environment]?.platformBindings, recorded);
  } catch { return false; }
}

export function publicPlatformBindings(environment: Environment, backups: EnvironmentSpec['backups'], loadComponents?: () => Component[]): Record<string, unknown> {
  const projected = presentStorageInstanceScopes(withoutReleaseFacts(sanitizePlatformBindings(environment.platformBindings)));
  if (Object.keys(projected).length && backups?.mode === 'daily' && backups.runnerImage) {
    if (!loadComponents) throw new Error('Managed backup bindings require a fresh component inventory.');
    projected.recoveryDatabases = projectRecoveryDatabases(loadComponents(), environment.id);
  }
  return projected;
}

export function writeRepoBindingsForEnvironment(project: Project, environment: Environment, startDir = primaryWorkspaceDirectory(),
  loadComponents?: () => Component[]): string | null {
  if (checkoutPreview.getStore() || !repoSpecEnabled()) {
    return null;
  }
  const root = findRepoRoot(startDir);
  if (!root) {
    return null;
  }

  const spec = readRepoSpecFile(root)?.spec;
  if (spec && spec.project !== project.name) return null;
  const expectedRemote = project.gitRemoteUrl ?? spec?.gitRemoteUrl;
  if ((!spec || expectedRemote)
    && !repositoryMatchesProjectIdentity(root, project.name, expectedRemote)) {
    return null;
  }

  const file = bindingsPath(root);
  const raw = readExistingBindingsFile(file);
  const current = raw === null
    ? { version: 1 as const, project: project.name, environments: {} }
    : parseDocument(parseBindingsJson(raw, file), file, project.name);

  const previousObserver = current.environments[environment.name]?.platformBindings.runtimeObserver;
  const observation = spec?.environments[environment.name]?.runtimeObservation;
  const binding = environment.platformBindings.runtimeObserver;
  const hasWorkloads = Object.keys(spec?.environments[environment.name]?.services ?? {}).length > 0;
  if (binding && spec && observation && hasWorkloads) {
    const intent = runtimeObservationIntent(spec, environment.name)!;
    const saved = runtimeObserverSchema.parse(binding);
    if (saved.repository === intent.repository && saved.branch === intent.branch && saved.environmentName === environment.name) {
      reconcileRuntimeObservationWorkflow(root, environment.name, { ...intent, hostedReview: observation.hostedReview, intervalMinutes: observation.intervalMinutes });
    }
  } else if (spec && (previousObserver || binding === null) && (!observation || !hasWorkloads) && !binding) {
    reconcileRuntimeObservationWorkflow(root, environment.name);
  }
  const platformBindings = keepTaskRevisions(current.environments[environment.name]?.platformBindings,
    publicPlatformBindings(environment, spec?.environments[environment.name]?.backups, loadComponents));
  if (Object.keys(platformBindings).length === 0) {
    delete current.environments[environment.name];
  } else {
    current.environments[environment.name] = { platformBindings };
  }
  if (Object.keys(current.environments).length === 0) {
    if (raw !== null) {
      try {
        unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
      }
    }
    return null;
  }
  if (raw !== null && isDeepStrictEqual(JSON.parse(raw), current)) return file;
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  return file;
}
