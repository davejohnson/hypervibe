import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { CloudRunCredentialsSchema } from '../adapters/providers/gcp/cloudrun.adapter.js';
import { withProjectState } from '../adapters/providers/project-engine-state.js';
import type { Project } from '../domain/entities/project.entity.js';
import { projectStateBindingSchema, verifiedStateTransfer } from '../domain/spec/project-engine-state.js';
import { effectiveBranchCiAutoDeploy, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { GCP_PROJECT_ID_PATTERN, gcpCredentialsMatchProject } from '../domain/services/gcp-environment-target.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import type { GcpCiReleaseScope } from '../adapters/providers/gcp/tofu/gcp-ci.backend.js';
import { gcpUnboundStateConflict, type EngineBinding } from './infrastructure-engine.js';
import { gcpRuntimeBinding, needsGcpRuntime } from './gcp-environment-runtime.js';
import type { CommandContext } from './context.js';

/** Preserve the digest recorded when release access was granted, including field order. */
export function gcpReleaseTrust(repositoryId: string, repository: string, releases: GcpCiReleaseScope[], scoped?: { environmentId: string; region: string }) {
  return createHash('sha256').update(JSON.stringify([repositoryId, repository, releases, ...(scoped ? [scoped] : [])])).digest('hex');
}

/** This proof exists only until Google confirms the release rule for the new name. */
export function localReleaseTransfer(env: Environment, previous: string, repository: string, repositoryId: number) {
  return { previous, repository, repositoryId, project: env.projectId, environment: env.id,
    googleProject: env.platformBindings.projectId, region: env.platformBindings.region };
}

/** A shared Google provider can cover several environments. Each prior release
 * must belong to the verified transfer and retain its original workflow rules. */
export function reviewedReleaseOwners(ctx: CommandContext, access: {
  projectId: string; gcpProjectId: string; repository: string; repositoryId: string; releases: GcpCiReleaseScope[];
  scoped?: { environmentId: string; region: string };
}) {
  const { projectId, gcpProjectId, repository, repositoryId, releases, scoped } = access;
  const invalid = 'The GitHub transfer does not match the repository ID, Google project and recorded release workflows.';
  const members = releases.map(scope => {
    const env = ctx.repos.environments.findByProjectAndName(projectId, scope.environmentName);
    const ci = (env?.platformBindings.engine as EngineBinding | undefined)?.ci;
    if (env?.platformBindings.githubTransfer === undefined) return { scope, ci, env };
    if (env.platformBindings.projectState === undefined) {
      if (!ci || env.platformBindings.provider !== 'cloudrun' || env.platformBindings.projectId !== gcpProjectId ||
        !isDeepStrictEqual(env.platformBindings.githubTransfer, localReleaseTransfer(env, ci.repository, repository, Number(repositoryId))))
        throw new Error(invalid);
      return { scope, ci, env, original: ci.repository.toLowerCase() };
    }
    const state = projectStateBindingSchema.parse(env.platformBindings.projectState);
    const receipt = verifiedStateTransfer(state, env.platformBindings);
    if (!receipt || String(receipt.repositoryId) !== repositoryId || receipt.repository !== repository ||
      state.stage !== 'active' || state.store.provider !== 'gcp' || state.store.project !== gcpProjectId ||
      state.project !== projectId || state.environment !== env.id) throw new Error(invalid);
    return { scope, ci, env, original: state.repository };
  });
  const transferredFrom = members.find(({ ci }) => ci && ci.repository !== repository)?.ci?.repository;
  if (transferredFrom && (scoped || members.some(({ ci, original }) => !ci || original !== transferredFrom.toLowerCase()
    || (ci.repository !== transferredFrom && ci.repository !== repository)
    || ci.trust !== gcpReleaseTrust(repositoryId, ci.repository, releases)))) throw new Error(invalid);
  return { transferredFrom, recordedIdentities: members.flatMap(({ scope, ci }) => ci ? [{ ...ci, ...scope }] : []),
    transferredEnvironments: members.flatMap(({ env }) => transferredFrom && env ? [env] : []) };
}

/** Only a confirmed plan or a verified no-op can advance the shared release receipts. */
export function recordTransferredRelease(ctx: CommandContext, members: Environment[], ci: NonNullable<EngineBinding['ci']>) {
  const environments = ctx.repos.environments;
  getDb().transaction(() => {
    for (const member of members) {
      const bindings = member.platformBindings;
      const engine = { ...bindings.engine as EngineBinding, ci };
      const updated: Record<string, unknown> = { ...bindings, engine };
      if (bindings.projectState === undefined) delete updated.githubTransfer;
      if (!environments.replacePlatformBindingsIfUnchanged(member, updated))
        throw new Error('A release binding changed during the transfer. Review the current Google access before retrying.');
    }
  }).immediate();
  for (const member of members) environments.syncRepoBindingsForId(member.id);
}

/** Match the engine's exact repository connection. A selected environment may instead use its own portable store. */
function repositoryProject(ctx: CommandContext, repository: string): string | undefined {
  const connection = ctx.repos.connections.findByProviderAndScope('cloudrun', repository);
  if (connection?.status !== 'verified') return;
  const credentials = CloudRunCredentialsSchema.safeParse(ctx.secretStore.decryptObject(connection.credentialsEncrypted));
  if (!credentials.success || !gcpCredentialsMatchProject(credentials.data, credentials.data.projectId, { allowLegacyKey: true })) {
    throw new Error('The repository’s verified Google connection no longer identifies its project. Reconnect it before updating release access.');
  }
  return credentials.data.projectId;
}

export function gcpCiReleaseScopes(ctx: CommandContext, project: Project, spec: ProjectSpec, repository: string,
  selected: string, projectId: string): GcpCiReleaseScope[] {
  const releases: GcpCiReleaseScope[] = [];
  const candidates = Object.entries(spec.environments).filter(([, env]) => env.hosting.provider === 'cloudrun' && env.deploy?.strategy === 'branch');
  const defaultId = candidates.some(([, env]) => !env.hosting.gcpProjectId) ? repositoryProject(ctx, repository) : undefined;
  for (const [name, env] of candidates) {
    const member = ctx.repos.environments.findByProjectAndName(project.id, name);
    const bindings = member?.platformBindings;
    const ids = new Set<string>();
    const requested = gcpEnvironmentProject(spec, name,
      other => ctx.repos.environments.findByProjectAndName(project.id, other)?.platformBindings) ?? defaultId;
    if (requested) ids.add(requested);
    if (name === selected) ids.add(projectId);
    if (bindings?.provider && bindings.provider !== 'cloudrun') {
      throw new Error(`${name} is recorded on another hosting provider. Restore its hosting declaration before updating Google release access.`);
    }
    if (bindings?.projectId !== undefined) {
      if (typeof bindings.projectId !== 'string' || !GCP_PROJECT_ID_PATTERN.test(bindings.projectId)) {
        throw new Error(`The recorded Google project for ${name} is invalid. Restore its project binding before updating release access.`);
      }
      ids.add(bindings.projectId);
    }
    if (member && bindings?.projectState !== undefined) {
      const state = projectStateBindingSchema.safeParse(bindings.projectState);
      if (!state.success || state.data.store.provider !== 'gcp') throw new Error(`The Google project state for ${name} could not be verified.`);
      const store = state.data.store;
      withProjectState({ env: {}, redact: [] }, member, repository, { provider: 'gcp', project: store.project, region: store.region }, project.name);
      ids.add(store.project);
    }
    if (!ids.has(projectId)) continue;
    if (member && bindings?.projectState === undefined) {
      const unknown = gcpUnboundStateConflict(member, projectId);
      if (unknown) throw new Error(unknown);
    }
    if (ids.size > 1) throw new Error(`The Google project for ${name} conflicts with its recorded placement. Restore its existing project selection before updating release access.`);
    if ((member && gcpRuntimeBinding(member, projectId)) || needsGcpRuntime(ctx, project, spec, name, projectId, member)) {
      continue;
    }
    releases.push({ environmentName: name, branch: env.deploy!.branch ?? 'main',
      autoDeploy: effectiveBranchCiAutoDeploy(env.deploy!.autoDeploy, env.production) });
  }
  return releases.sort((a, b) => a.environmentName.localeCompare(b.environmentName));
}
