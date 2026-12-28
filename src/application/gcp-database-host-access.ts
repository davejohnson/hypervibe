import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { openTofuEngine } from './engine-shared.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { isSignInWaitingError } from '../lib/operator-login.js';
import { getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { observeDatabaseHostAccess, type DatabaseHostTokens } from '../adapters/providers/gcp/gcp-database-host-access.js';
import {
  databaseHostAccessConfiguration, databaseHostAccessState, databaseHostGrantsInState, desiredDatabaseHostGrants,
  reviewDatabaseHostGrantPlan, type DatabaseHostAccessTarget, type DatabaseHostGrants,
} from '../adapters/providers/gcp/tofu/gcp-database-host-access.js';
import type { PlanAction } from '../domain/plan/plan.types.js';
import type { ActionResult } from '../domain/plan/converge.executor.js';
import type { EngineActionSegment } from '../domain/ports/infrastructure-engine.port.js';

export type { DatabaseHostAccessTarget, DatabaseHostTokens };
const deps = { engine: openTofuEngine, adminToken: getDefaultAdminAccessToken, observe: observeDatabaseHostAccess };
const operation = 'gcpDatabaseHostAccess';
const authFor = (token: string, project: string) => ({ env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: project }, redact: [token] });
const safeMessage = (error: unknown) => error instanceof z.ZodError ? 'The saved database access state contains an unexpected resource or scope.'
  : error instanceof Error ? error.message : 'The Google database host connection permissions could not be verified.';

async function inspect(target: DatabaseHostAccessTarget, tokens: DatabaseHostTokens, remove: boolean, dependencies: typeof deps) {
  const state = databaseHostAccessState(target);
  const engine = await dependencies.engine();
  if ('blocked' in engine) throw new Error(engine.blocked);
  let adminSession: Promise<string> | undefined;
  const admin = () => adminSession ??= dependencies.adminToken().catch((error) => {
    if (isSignInWaitingError(error)) throw error;
    throw new Error('Sign in with your Google administrator account to review the connection grants on the database host project.');
  });
  const readAuth = authFor(tokens.hostToken, target.hostEnvironment.gcpProjectId);
  const desired = desiredDatabaseHostGrants(target, remove);
  const readOwned = async () => {
    const inspected = await engine.inspectState({ backend: gcpEngineBackend, auth: readAuth, state,
      configuration: { files: {}, resources: {} }, project: document => databaseHostGrantsInState(document, target) });
    if (!inspected.ok) throw new Error('The private database host access state could not be read. Recover it before changing the connection grants.');
    return inspected.present ? inspected.value : {};
  };
  const owned = await readOwned();
  const identities = await dependencies.observe(target, tokens, admin, owned, desired, remove);
  const fingerprint = canonicalJsonSha256({ host: target.hostEnvironment, environmentId: target.environmentId, project: target.consumerProjectId,
    identities, owned, desired, remove });
  return { engine, state, admin, owned, desired, fingerprint, readOwned };
}

const changes = (owned: DatabaseHostGrants, desired: DatabaseHostGrants) => [...new Set([...Object.keys(owned), ...Object.keys(desired)])]
  .filter(address => !isDeepStrictEqual(owned[address], desired[address])).sort();

export async function planDatabaseHostAccess(target: DatabaseHostAccessTarget, tokens: DatabaseHostTokens, remove = false,
  dependencies = deps): Promise<PlanAction | { blocked: string } | undefined> {
  try {
    const { engine, state, admin, owned, desired, fingerprint } = await inspect(target, tokens, remove, dependencies);
    const addresses = changes(owned, desired);
    if (!addresses.length) return;
    const planId = randomUUID();
    const auth = authFor(await admin(), target.hostEnvironment.gcpProjectId);
    const planned = await engine.plan({ backend: gcpEngineBackend, auth, state, planId, configuration: databaseHostAccessConfiguration(owned, desired),
      verifyPlannedChanges: document => reviewDatabaseHostGrantPlan(document, owned, desired) });
    if (!planned.ok || planned.blockers.length || planned.unmanagedDeletes.length) {
      throw new Error('OpenTofu could not verify an exact change to the original database host connection grants. Review the host project access and plan again.');
    }
    const grants = addresses.map(address => {
      const grant = desired[address] ?? owned[address];
      return { action: (desired[address] ? 'grant' : 'remove') as 'grant' | 'remove', role: grant.role, member: grant.member };
    });
    const rows = grants.map(grant => `${grant.action === 'grant' ? 'Grant' : 'Remove'} ${grant.role} for ${grant.member}.`);
    return { id: 'database-host-access:' + planId, type: 'update', resource: { kind: 'project', provider: 'gcp', name: target.hostEnvironment.gcpProjectId },
      reason: 'Change Google IAM access only to Cloud SQL instance ' + target.hostEnvironment.gcpProjectId + ':' + target.region + ':' + target.hostEnvironment.instanceName + '. ' + rows.join(' '),
      requiresConfirm: true, verified: true, metadata: { operation, gcpProjectId: target.consumerProjectId, hostEnvironmentId: target.hostEnvironment.id,
        planId, fingerprint, segment: { ...planned.segment, addresses },
        hostAccessReview: { hostProjectId: target.hostEnvironment.gcpProjectId, region: target.region, instanceName: target.hostEnvironment.instanceName, grants } } } satisfies PlanAction;
  } catch (error) {
    if (isSignInWaitingError(error)) throw error;
    return { blocked: safeMessage(error) };
  }
}

export async function verifyDatabaseHostAccess(target: DatabaseHostAccessTarget, tokens: DatabaseHostTokens, dependencies = deps) {
  const { owned, desired } = await inspect(target, tokens, false, dependencies);
  if (changes(owned, desired).length) throw new Error('Database host access changed. Review the exact connection grants before starting database work or deploying workloads.');
}

const segmentSchema = z.object({ engine: z.literal('opentofu'), id: z.string(), addresses: z.array(z.string()).nonempty(),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/), configurationDigest: z.string().regex(/^[a-f0-9]{64}$/),
  engineVersion: z.string(), providerVersions: z.record(z.string(), z.string()), projectStateDigest: z.string().optional() }).strict();

export async function applyDatabaseHostAccess(target: DatabaseHostAccessTarget, tokens: DatabaseHostTokens, action: PlanAction,
  confirmed: readonly string[], remove = false, dependencies = deps): Promise<ActionResult> {
  try {
    const meta = action.metadata;
    const planId = z.uuid().parse(meta?.planId);
    const segment: EngineActionSegment = segmentSchema.parse(meta?.segment);
    if (action.id !== 'database-host-access:' + planId || meta?.operation !== operation || !confirmed.includes(action.id) || action.requiresConfirm !== true
      || action.resource.name !== target.hostEnvironment.gcpProjectId || meta.gcpProjectId !== target.consumerProjectId || meta.hostEnvironmentId !== target.hostEnvironment.id
      || segment.id !== 'opentofu:' + planId) throw new Error('Approve the exact database host connection grant shown by the current plan.');
    const { engine, state, admin, readOwned, owned, desired, fingerprint } = await inspect(target, tokens, remove, dependencies);
    const addresses = changes(owned, desired);
    if (!addresses.length || fingerprint !== meta.fingerprint || !isDeepStrictEqual(addresses, segment.addresses)) {
      throw new Error('The database host, workload identities or connection grants changed after review. Run hv_plan again.');
    }
    const auth = authFor(await admin(), target.hostEnvironment.gcpProjectId);
    const outcome = await engine.apply({ backend: gcpEngineBackend, auth, state, planId, segment, approvedAddresses: addresses,
      verifySavedPlan: document => reviewDatabaseHostGrantPlan(document, owned, desired) });
    if (addresses.some(address => outcome.outcomes[address] !== 'succeeded')) throw new Error('Google did not complete every reviewed database host connection grant. Run hv_plan again.');
    const settled = await readOwned();
    if (!isDeepStrictEqual(settled, desired)) throw new Error('OpenTofu could not confirm the reviewed database connection grants after apply. Run hv_plan again.');
    await dependencies.observe(target, tokens, admin, settled, desired, remove);
    return { success: true, message: 'Verified the reviewed database host connection grants.' };
  } catch (error) {
    if (isSignInWaitingError(error)) throw error;
    return { success: false, status: 'blocked', message: safeMessage(error) };
  }
}
