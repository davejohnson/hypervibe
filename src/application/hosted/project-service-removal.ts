import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { initializeDatabase, getDb } from '../../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../../adapters/db/repositories/spec.repository.js';
import {
  confirmServiceAbsent,
  observeReviewedCloudRunService,
} from '../../adapters/providers/gcp/conditional-service-removal.js';
import { getDataDir } from '../../adapters/storage/paths.js';
import { gcpEngineBackend } from '../../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { canonicalJsonSha256 } from '../../lib/canonical-json.js';
import { parseGitHubRepoFromRemote } from '../../lib/git-remote.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { engineSegmentOf } from '../../domain/ports/infrastructure-engine.port.js';
import { ProjectHostGoogleIdentity } from '../../adapters/providers/gcp/project-host-identity.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import {
  matchesProjectExecutorPlan,
  withProjectServiceRemoval,
} from '../../domain/plan/project-service-removal-authority.js';
import { ConvergeExecutor, DEFAULT_MAX_PLAN_AGE_MS } from '../../domain/plan/converge.executor.js';
import { createCommandContext } from '../context.js';
import { openTofuEngine } from '../engine-shared.js';
import {
  applyGcpInfrastructureEngine,
  planGcpInfrastructureEngine,
  resolveEngineContext,
} from '../infrastructure-engine.js';

const exec = promisify(execFile);
const slug = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
export const projectServiceRemovalEnrollmentSchema = z
  .object({
    project: slug,
    environment: slug,
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    cloudProjectNumber: z.string().regex(/^[1-9][0-9]{0,19}$/),
    hostServiceAccountEmail: z.email().max(254),
    runtimeServiceAccountEmail: z.email().max(254),
    cloudProjectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    region: z.string().regex(/^[a-z]+-[a-z]+[0-9]+$/),
    actorSubject: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9:_.@-]+$/),
    checkoutDirectory: z.string().refine(path.isAbsolute),
    dataDirectory: z.string().refine(path.isAbsolute),
  })
  .strict();
const selector = { service: slug, sourceRevision: z.string().regex(/^[a-f0-9]{40}$/) };
export const projectServiceRemovalRequestSchema = z.discriminatedUnion('operation', [
  z.object({ ...selector, operation: z.literal('plan') }).strict(),
  z
    .object({
      ...selector,
      operation: z.literal('apply'),
      planId: z.uuid(),
      confirmActions: z.array(z.string().max(128)).max(1),
    })
    .strict(),
]);

export type ProjectServiceRemovalEnrollmentV1 = z.infer<typeof projectServiceRemovalEnrollmentSchema>;
export type ProjectServiceRemovalRequestV1 = z.infer<typeof projectServiceRemovalRequestSchema>;
type Action = { id: string; type: 'destroy'; service: string; nativeName: string; nativeUid: string };
export type ProjectServiceRemovalResultV1 =
  | { status: 'review'; planId: string; sourceRevision: string; actions: [Action]; confirmActions: [string] }
  | { status: 'removed'; planId: string; service: string; nativeName: string }
  | { status: 'blocked' | 'unknown'; code: string };
const blocked = (code: string): ProjectServiceRemovalResultV1 => ({ status: 'blocked', code });
const uncertain = (): ProjectServiceRemovalResultV1 => ({ status: 'unknown', code: 'reconcile_executor_receipt' });
type Receipt = {
  native_name: string;
  native_uid: string;
  native_etag: string;
  request_digest: string;
  status: 'review' | 'started' | 'removed' | 'stopped';
};
type Target = { address: string; nativeName: string; uid: string };
const row = z.object({ address: z.string(), mode: z.literal('managed'), type: z.literal('google_cloud_run_v2_service') });
const values = z.object({ id: z.string(), uid: z.uuid() });

function exactDeletion(raw: unknown, target: Target): boolean {
  const result = z
    .object({
      resource_changes: z.array(
        z.object({
          address: z.string(),
          mode: z.string(),
          type: z.string(),
          change: z.object({ actions: z.array(z.string()), before: z.unknown() }),
        }),
      ),
    })
    .safeParse(raw);
  if (!result.success) return false;
  const writes = result.data.resource_changes.filter(({ change }) => !['no-op', 'read'].includes(change.actions.join(',')));
  const only = writes.length === 1 ? writes[0] : undefined;
  const before = values.safeParse(only?.change.before);
  return (
    !!only &&
    row.safeParse(only).success &&
    only.change.actions.join(',') === 'delete' &&
    only.address === target.address &&
    before.success &&
    before.data.id === target.nativeName &&
    before.data.uid === target.uid
  );
}

function stateTarget(raw: unknown, address: string) {
  const state = z
    .object({
      values: z.object({ root_module: z.object({ resources: z.array(z.object({ address: z.string() }).passthrough()) }) }),
    })
    .safeParse(raw);
  const matching = state.success ? state.data.values.root_module.resources.filter((e) => e.address === address) : [];
  const entry =
    matching.length === 1
      ? row
          .extend({ values, tainted: z.literal(false).optional(), deposed_key: z.never().optional() })
          .safeParse(matching[0])
      : undefined;
  return entry?.success ? entry.data.values : undefined;
}

/** Executed only on the customer's enrolled persistent project host. The HTTP layer verifies every actor and grant. */
export async function executeProjectServiceRemovalV1(
  trusted: ProjectServiceRemovalEnrollmentV1,
  input: ProjectServiceRemovalRequestV1,
): Promise<ProjectServiceRemovalResultV1> {
  const enrollment = projectServiceRemovalEnrollmentSchema.safeParse(trusted),
    parsed = projectServiceRemovalRequestSchema.safeParse(input);
  if (!enrollment.success || !parsed.success) return blocked('invalid_request');
  const scope = enrollment.data,
    request = parsed.data,
    actionId = 'service:' + request.service;
  if (request.operation === 'apply' && (request.confirmActions.length !== 1 || request.confirmActions[0] !== actionId))
    return blocked('confirmation_required');
  let started = false;
  try {
    const data = realpathSync(scope.dataDirectory),
      checkout = realpathSync(scope.checkoutDirectory);
    const dbFile = path.join(data, 'hypervibe.db');
    if (
      !process.env.HYPERVIBE_DATA_DIR ||
      data !== realpathSync(getDataDir()) ||
      !lstatSync(dbFile).isFile() ||
      data === checkout ||
      data.startsWith(checkout + path.sep) ||
      checkout.startsWith(data + path.sep)
    )
      return blocked('executor_not_enrolled');
    initializeDatabase();
    const db = getDb();
    if (realpathSync(db.name) !== realpathSync(dbFile)) return blocked('executor_not_enrolled');
    // Other planner stages can consult stored provider credentials. The pilot runs only in an isolated keyless workspace.
    if (db.prepare('SELECT 1 FROM connections UNION ALL SELECT 1 FROM integration_keys LIMIT 1').get())
      return blocked('executor_requires_keyless_workspace');
    const ctx = createCommandContext(),
      projects = ctx.repos.projects.findAll();
    const project = projects.length === 1 && projects[0]?.name === scope.project ? projects[0] : undefined;
    const environment = project && ctx.repos.environments.findByProjectAndName(project.id, scope.environment);
    if (
      !project ||
      !environment ||
      parseGitHubRepoFromRemote(project.gitRemoteUrl)?.toLowerCase() !== scope.repository.toLowerCase() ||
      existsSync(path.join(checkout, '.hypervibe', 'owner.json')) ||
      db.prepare('SELECT 1 FROM project_owner_journals LIMIT 1').get()
    )
      return blocked('executor_not_enrolled');
    const binding = environment.platformBindings;
    if (
      binding.provider !== 'cloudrun' ||
      binding.projectId !== scope.cloudProjectId ||
      binding.environmentId !== scope.region ||
      (binding.engine as { kind?: string } | undefined)?.kind !== 'opentofu'
    )
      return blocked('executor_not_enrolled');

    // A saved local plan or one reviewed under another login cannot substitute for this user's project-authorized review.
    const hostIdentity = await ProjectHostGoogleIdentity.verify(scope);
    const requestDigest = canonicalJsonSha256([
      project.id,
      environment.id,
      scope.repository.toLowerCase(),
      scope.cloudProjectId,
      scope.region,
      scope.cloudProjectNumber,
      scope.hostServiceAccountEmail,
      scope.runtimeServiceAccountEmail,
      scope.actorSubject,
      request.sourceRevision,
      request.service,
    ]);
    const receipt =
      request.operation === 'apply'
        ? (db.prepare('SELECT * FROM project_service_removal_reviews WHERE plan_id=?').get(request.planId) as
            Receipt | undefined)
        : undefined;
    if (request.operation === 'apply' && receipt?.request_digest !== requestDigest) return blocked('review_mismatch');
    if (request.operation === 'apply' && receipt?.status === 'removed')
      return { status: 'removed', planId: request.planId, service: request.service, nativeName: receipt.native_name };
    if (receipt?.status === 'stopped') return blocked('fresh_review_required');
    if (
      receipt?.status !== 'started' &&
      db
        .prepare("SELECT 1 FROM project_service_removal_reviews WHERE environment_id=? AND status='started'")
        .get(environment.id)
    )
      return uncertain();

    const git = async (...args: string[]) =>
      (await exec('git', ['-C', checkout, ...args], { maxBuffer: 512 * 1024, timeout: 10_000 })).stdout;
    if (
      (await git('rev-parse', 'HEAD')).trim() !== request.sourceRevision ||
      parseGitHubRepoFromRemote((await git('remote', 'get-url', 'origin')).trim())?.toLowerCase() !==
        scope.repository.toLowerCase()
    )
      return blocked('source_mismatch');
    const specPath = path.join(checkout, '.hypervibe', 'spec.json');
    const source = await git('show', request.sourceRevision + ':.hypervibe/spec.json');
    if (!lstatSync(specPath).isFile() || source !== readFileSync(specPath, 'utf8')) return blocked('source_mismatch');
    const spec = projectSpecSchema.parse(JSON.parse(source)),
      declared = spec.environments[scope.environment];
    if (
      spec.project !== project.name ||
      spec.ownerState ||
      !declared ||
      declared.hosting.provider !== 'cloudrun' ||
      (declared.hosting.gcpProjectId ?? binding.projectId) !== scope.cloudProjectId ||
      declared.services[request.service]
    )
      return blocked('source_mismatch');
    const specs = new ProjectSpecRepository(),
      latest = specs.findLatest(project.id);
    if (!latest) return blocked('executor_not_enrolled');
    // A request can consume only the exact service removal from the trusted prior spec. Source cannot add secrets, IAM or another change.
    const store = new SpecStore(),
      current = store.getRevision(project.id, latest.revision);
    const alreadyRecorded = current && canonicalJsonSha256(current) === canonicalJsonSha256(spec);
    const prior = alreadyRecorded ? store.getRevision(project.id, latest.revision - 1) : current;
    const previous = prior?.environments[scope.environment]?.services;
    if (!prior || !previous || previous[request.service]?.workloadKind !== 'web')
      return blocked('only_service_removal_supported');
    delete previous[request.service];
    if (canonicalJsonSha256(prior) !== canonicalJsonSha256(spec)) return blocked('only_service_removal_supported');
    const complete = (planId: string, nativeName: string): ProjectServiceRemovalResultV1 =>
      db
        .transaction((): ProjectServiceRemovalResultV1 => {
          if (specs.findLatest(project.id)?.revision !== latest.revision) return uncertain();
          if (!alreadyRecorded) specs.insert(project.id, latest.revision + 1, spec);
          const settled = db
            .prepare("UPDATE project_service_removal_reviews SET status='removed' WHERE plan_id=? AND status='started'")
            .run(planId);
          if (settled.changes !== 1) throw new Error('The removal receipt changed.');
          return { status: 'removed', planId, service: request.service, nativeName };
        })
        .immediate();
    if (request.operation === 'apply' && receipt?.status === 'started') {
      // A crash after the underlying apply committed can be settled by observation without issuing another deletion.
      const applied = db
        .prepare(
          "SELECT 1 FROM runs WHERE project_id=? AND environment_id=? AND type='apply' AND status='succeeded' AND json_extract(plan,'$.planRunId')=?",
        )
        .get(project.id, environment.id, request.planId);
      if (!applied) return uncertain();
      const observed = await resolveEngineContext(
        ctx,
        project,
        projectSpecSchema.parse(latest.document),
        scope.environment,
        hostIdentity,
      );
      if (
        'blocked' in observed ||
        observed.gcpProjectId !== scope.cloudProjectId ||
        observed.region !== scope.region ||
        !(await confirmServiceAbsent(await observed.adapter.engineAccessToken(), receipt.native_name))
      )
        return uncertain();
      return complete(request.planId, receipt.native_name);
    }
    const services = binding.services as Record<string, { serviceId?: string }> | undefined;
    const physical = slug.safeParse(services?.[request.service]?.serviceId);
    if (!physical.success) return blocked('ownership_unverified');
    const name = 'projects/' + scope.cloudProjectId + '/locations/' + scope.region + '/services/' + physical.data;
    const address = 'google_cloud_run_v2_service.' + request.service.replaceAll('-', '_');
    return await runWithWorkspaceDirectories([checkout], async () => {
      const context = await resolveEngineContext(ctx, project, spec, scope.environment, hostIdentity);
      if ('blocked' in context || context.gcpProjectId !== scope.cloudProjectId || context.region !== scope.region)
        return blocked('executor_connection_unverified');
      const token = await context.adapter.engineAccessToken();
      const live = await observeReviewedCloudRunService(token, name, request.service);
      if (
        typeof live === 'string' ||
        (receipt && (receipt.native_uid !== live.uid || receipt.native_name !== name || receipt.native_etag !== live.etag))
      )
        return blocked('ownership_unverified');
      const { uid, etag } = live;
      const target = { address, nativeName: name, uid };
      const engine = await openTofuEngine();
      if ('blocked' in engine) return blocked('engine_unavailable');
      const state = await engine.inspectState({
        backend: gcpEngineBackend,
        configuration: gcpEngineBackend.buildAuthenticationProbe({ projectId: scope.cloudProjectId }),
        auth: context.auth,
        state: context.state,
        project: (raw) => stateTarget(raw, address),
      });
      if (!state.ok || !state.present || state.value?.id !== name || state.value.uid !== uid)
        return blocked('ownership_unverified');
      // The saved plan pins the previous local revision and the proposed committed spec digest. Commit it only after verified removal.
      const revision = latest.revision;
      const authority = {
        requestDigest,
        specDigest: canonicalJsonSha256(spec),
        nativeName: name,
        nativeUid: uid,
        etag,
        address,
      };
      return withProjectServiceRemoval(authority, request.operation === 'apply' ? request.planId : undefined, async () => {
        const params = { project, spec, specRevision: revision, environmentName: scope.environment };
        const verify = (raw: unknown) => exactDeletion(raw, target);
        if (request.operation === 'plan') {
          const planned = await planGcpInfrastructureEngine(ctx, params, { verifyPlannedChanges: verify, hostIdentity });
          if ('blocked' in planned) return blocked('infrastructure_plan_blocked');
          const changes = planned.actions.filter((a) => a.type !== 'noop');
          const item = changes.length === 1 ? changes[0] : undefined;
          const addresses = item && engineSegmentOf(item)?.addresses;
          if (
            !item?.verified ||
            item.id !== actionId ||
            item.type !== 'destroy' ||
            item.resource.provider !== 'gcp' ||
            item.resource.name !== request.service ||
            item.resource.kind !== 'service' ||
            addresses?.length !== 1 ||
            addresses[0] !== address ||
            planned.confirmActions.length !== 1 ||
            planned.confirmActions[0] !== actionId
          )
            return blocked('additional_changes_require_review');
          db.prepare(
            'INSERT INTO project_service_removal_reviews(plan_id,environment_id,request_digest,native_name,native_uid,native_etag,status) VALUES (?,?,?,?,?,?,?)',
          ).run(planned.planRunId, environment.id, requestDigest, name, uid, etag, 'review');
          return {
            status: 'review',
            sourceRevision: request.sourceRevision,
            planId: planned.planRunId,
            actions: [{ id: actionId, type: 'destroy', service: request.service, nativeName: name, nativeUid: uid }],
            confirmActions: [actionId],
          };
        }
        const loaded = new ConvergeExecutor().loadPlan(request.planId);
        if (
          'error' in loaded ||
          !matchesProjectExecutorPlan(loaded.run.plan, request.planId) ||
          loaded.run.projectId !== project.id ||
          loaded.run.environmentId !== environment.id ||
          loaded.document.environmentName !== scope.environment ||
          loaded.document.scope !== 'infrastructure-engine' ||
          loaded.document.specRevision !== revision ||
          Date.now() - loaded.run.createdAt.getTime() > DEFAULT_MAX_PLAN_AGE_MS
        )
          return blocked('review_mismatch');
        // Persist the claim before the first possible provider write. An interrupted, uncertain request never runs twice.
        const claim = db
          .prepare("UPDATE project_service_removal_reviews SET status='started' WHERE plan_id=? AND status='review'")
          .run(request.planId);
        if (!claim.changes) return uncertain();
        started = true;
        const applied = await applyGcpInfrastructureEngine(ctx, {
          ...params,
          planId: request.planId,
          confirmActions: [actionId],
          conditionalRemoval: { nativeName: name, etag, verifySavedPlan: verify, hostIdentity },
        });
        const notStarted =
          applied.kind === 'blocked' ||
          applied.result.receipts.some(
            (entry) =>
              entry.actionId === actionId &&
              (entry.data?.outcomes as Record<string, unknown> | undefined)?.[address] === 'not_started',
          );
        if (notStarted) {
          db.prepare("UPDATE project_service_removal_reviews SET status='stopped' WHERE plan_id=? AND status='started'").run(
            request.planId,
          );
          return blocked('fresh_review_required');
        }
        if (applied.kind !== 'executed' || !applied.result.success) return uncertain();
        return complete(request.planId, name);
      });
    });
  } catch {
    return started ? uncertain() : blocked('executor_unavailable');
  }
}
