import { isDeepStrictEqual } from 'node:util';
import { checkoutPreview } from '../../lib/workspace-context.js';
import { legacyEnvironmentName, resolveLegacyDeployBranch, retainInstalledRepositoryOwner } from '../services/spec.service.js';
import { ProjectSpecRepository, type ProjectSpecRow } from '../../adapters/db/repositories/spec.repository.js';
import { HvError } from '../../application/results.js';
import type { Project } from '../entities/project.entity.js';
import { currentProjectSpecSchema, projectSpecSchema, type ProjectSpec, type EnvironmentSpec, type ServiceSpec } from './spec.schema.js';
import { stripRetiredSpecFields } from './retired-spec-fields.js';
import {
  preflightRepoSpecWrite,
  readRepoSpecFile,
  writePreflightedRepoSpecFile,
} from './repo-spec-file.js';
import { compareReleaseVersions, currentSpecWriter } from './spec-writer.js';

/** Shape of the legacy policies.desiredState blob (pre-spec). */
interface LegacyDesiredState {
  environmentName?: string;
  services?: string[];
  serviceName?: string;
  crons?: Record<string, { schedule: string; command?: string; timeZone?: string }>;
  domain?: string;
  databaseProvider?: string;
  setupEmail?: boolean;
  serviceConfig?: Record<string, {
    startCommand?: string;
    releaseCommand?: string;
    healthCheckPath?: string;
    cronSchedule?: string;
    public?: boolean;
  }>;
  envVars?: Record<string, string>;
  deploy?: {
    strategy?: 'branch' | 'manual';
    trigger?: 'ci' | 'native';
    branch?: string;
    branches?: { staging?: string; production?: string };
  };
  migrations?: { mode?: 'none' | 'releaseCommand' | 'tool'; runInDeploy?: boolean; command?: string };
}

/**
 * Convert a legacy policies.desiredState blob into a v1 ProjectSpec.
 * Returns null when the project has no legacy desired state.
 */
type LegacySpecEdit = { primaryEnvironment?: unknown; environments?: Record<string, { deploy?: { branch?: unknown } } | null> };

export function desiredStateToSpec(project: Project, proposed?: unknown): ProjectSpec | null {
  const desired = (project.policies as { desiredState?: LegacyDesiredState })?.desiredState;
  if (!desired || typeof desired !== 'object') return null;

  const edit = proposed as LegacySpecEdit | undefined;
  const envName = legacyEnvironmentName(project.id, desired.environmentName, edit?.primaryEnvironment);
  if (!envName) throw new HvError('VALIDATION', 'Several installed environments could own the legacy settings. Record primaryEnvironment in hv_spec to select the existing target.');

  const services: Record<string, ServiceSpec> = {};
  const serviceNames = new Set<string>(desired.services ?? []);
  if (desired.serviceName) serviceNames.add(desired.serviceName);
  for (const name of Object.keys(desired.serviceConfig ?? {})) serviceNames.add(name);

  for (const name of serviceNames) {
    const config = desired.serviceConfig?.[name] ?? {};
    services[name] = {
      workloadKind: config.cronSchedule ? 'cron' : 'web',
      ...(config.startCommand ? { startCommand: config.startCommand } : {}),
      ...(config.releaseCommand ? { releaseCommand: config.releaseCommand } : {}),
      ...(config.healthCheckPath ? { healthCheckPath: config.healthCheckPath } : {}),
      ...(config.cronSchedule ? { cronSchedule: config.cronSchedule } : {}),
      ...(config.public !== undefined ? { public: config.public } : {}),
    };
  }
  for (const [name, cron] of Object.entries(desired.crons ?? {})) {
    services[name] = {
      ...(services[name] ?? {}),
      workloadKind: 'cron',
      cronSchedule: cron.schedule,
      ...(cron.command ? { startCommand: cron.command } : {}),
      ...(cron.timeZone ? { timeZone: cron.timeZone } : {}),
    };
  }

  const selection = desired.deploy?.strategy === 'branch' ? resolveLegacyDeployBranch(project, envName, desired.deploy) : undefined;
  let branch: string | undefined;
  if (selection && 'error' in selection) {
    const supplied = edit?.environments?.[envName]?.deploy?.branch;
    if (typeof supplied !== 'string' || !supplied.trim()) throw new HvError('VALIDATION', selection.error);
    branch = supplied;
  } else {
    branch = selection?.branch;
  }

  const environment: EnvironmentSpec = {
    hosting: { provider: project.defaultPlatform },
    services,
    ...(desired.databaseProvider ? { database: { provider: desired.databaseProvider, engine: 'postgres' as const } } : {}),
    ...(desired.domain ? { domain: desired.domain } : {}),
    email: { enabled: Boolean(desired.setupEmail) },
    envVars: desired.envVars ?? {},
    ...(desired.deploy?.strategy
      ? {
        deploy: {
          strategy: desired.deploy.strategy,
          ...(desired.deploy.trigger ? { trigger: desired.deploy.trigger } : {}),
          ...(branch ? { branch } : {}),
        },
      }
      : {}),
    ...(desired.migrations?.mode
      ? {
        migrations: {
          mode: desired.migrations.mode,
          ...(desired.migrations.runInDeploy !== undefined ? { runInDeploy: desired.migrations.runInDeploy } : {}),
          ...(desired.migrations.command ? { command: desired.migrations.command } : {}),
        },
      }
      : {}),
  };

  return projectSpecSchema.parse({
    version: 1,
    project: project.name,
    ...(project.gitRemoteUrl ? { gitRemoteUrl: project.gitRemoteUrl } : {}),
    environments: { [envName]: environment },
  });
}

/**
 * Deep-merge a patch into a base document.
 * Objects merge recursively; arrays and scalars replace; `null` deletes a key
 * (used to remove a service or environment from the spec).
 */
export function deepMergeSpec(base: unknown, patch: unknown): unknown {
  if (patch === null) return undefined;
  if (Array.isArray(patch) || typeof patch !== 'object' || patch === undefined) {
    return patch === undefined ? base : patch;
  }
  const baseObject = (typeof base === 'object' && base !== null && !Array.isArray(base))
    ? base as Record<string, unknown>
    : {};
  const result: Record<string, unknown> = { ...baseObject };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === null) {
      delete result[key];
    } else {
      result[key] = deepMergeSpec(baseObject[key], value);
    }
  }
  return result;
}

/** Old documents remain readable; the next explicit spec update writes the canonical GitHub shape. */
export function canonicalizeLegacyGitHubSpec(document: unknown): unknown {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return document;
  const source = document as Record<string, unknown>;
  if (source.github || !source.collaboration || typeof source.collaboration !== 'object' || Array.isArray(source.collaboration)) {
    return document;
  }
  const legacy = source.collaboration as Record<string, unknown>;
  const { collaboration: _legacy, ...rest } = source;
  return {
    ...rest,
    github: {
      ...(legacy.enabled !== undefined ? { enabled: legacy.enabled } : {}),
      ...(legacy.repository !== undefined ? { repository: legacy.repository } : {}),
      ...(legacy.canonicalEnvironment !== undefined ? { canonicalEnvironment: legacy.canonicalEnvironment } : {}),
      collaboration: {
        ...(legacy.issues !== undefined ? { issues: legacy.issues } : {}),
        ...(legacy.pullRequests !== undefined ? { pullRequests: legacy.pullRequests } : {}),
        ...(legacy.collaborators !== undefined ? { collaborators: legacy.collaborators } : {}),
      },
    },
  };
}

export interface SpecResult {
  spec: ProjectSpec;
  revision: number;
  source?: { kind: 'repo'; path: string } | { kind: 'local' };
  envTemplate?: { path: string; addedKeys: string[]; commentedKeys: string[] };
  environmentEnvFiles?: import('./repo-env-file.js').RepoEnvFileWrite[];
  removedEnvironmentEnvFiles?: import('./repo-env-file.js').RepoEnvFileRemoval[];
  localEnv?: {
    path: string;
    addedKeys: string[];
    commentedKeys: string[];
    activatedKeys?: string[];
    permissionsUpdated?: boolean;
    gitignorePath?: string;
    gitignoreUpdated?: boolean;
  };
  /**
   * True when `.hypervibe/spec.json` changed outside hypervibe (or was seen
   * for the first time) and was just recorded as a new revision. Callers
   * should surface this so out-of-band edits are visible, not silent.
   */
  adopted?: boolean;
  /** Non-blocking warnings for retired spec declarations ignored during read. */
  warnings?: string[];
}

function sameSpec(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function repoSpecMatchesProject(spec: ProjectSpec, project: Project): boolean {
  return spec.project === project.name;
}

export type HistoricalSpecResult =
  | { status: 'parsed'; spec: ProjectSpec }
  | { status: 'legacy'; document: Record<string, unknown> }
  | { status: 'missing' };

function isRetiredSchemaRejection(issues: readonly { message: string }[]): boolean {
  return issues.length > 0 && issues.every(issue => /\b(?:was|has been) removed\b/i.test(issue.message));
}

function parseStoredSpecWithWarnings(
  row: Pick<ProjectSpecRow, 'document' | 'revision' | 'writer'>,
  projectId: string
): { spec: ProjectSpec; warnings: string[] } {
  const { document, revision, writer } = row;
  const reader = currentSpecWriter();
  const order = writer ? compareReleaseVersions(writer.version, reader.version) : null;
  const strictlyNewerWriter = Boolean(writer && writer.schema !== reader.schema && order !== null && order > 0);
  const stripped = strictlyNewerWriter ? { document, warnings: [] as string[] } : stripRetiredSpecFields(document);
  const parsed = projectSpecSchema.safeParse(stripped.document);
  if (parsed.success) {
    return { spec: parsed.data, warnings: stripped.warnings };
  }
  const issue = parsed.error.issues[0];
  const path = issue?.path.join('.') || '(root)';
  const detail = `persisted JSON has an invalid shape (${path}: ${issue?.message ?? 'unknown'})`;
  if (writer && writer.schema !== reader.schema) {
    const olderWriter = (order !== null && order < 0)
      || ((order === null || order <= 0) && isRetiredSchemaRejection(parsed.error.issues));
    if (olderWriter) {
      throw new HvError(
        'VALIDATION',
        `Cannot read stored desired state for project ${projectId} at revision ${revision}: `
        + `it was written by an older Hypervibe build (${writer.version}, spec schema ${writer.schema}) `
        + `and this runtime (${reader.version}, spec schema ${reader.schema}) rejects it: ${detail}. `
        + 'Update .hypervibe/spec.json or replace the desired state with hv_spec replace=true. '
        + 'Hypervibe refuses to treat unreadable desired state as empty; do not edit or delete the stored revision.',
        {
          details: {
            reason: 'spec-schema-retired',
            projectId,
            revision,
            writer,
            reader,
          },
          next: ['hv_spec'],
        },
      );
    }
    // A different build wrote this revision. Fail closed, but say how to
    // recover: the state is most likely valid for that build, not corrupt.
    const relation = order !== null && order > 0 ? 'a newer Hypervibe' : 'a different Hypervibe build';
    const upgrade = order !== null && order > 0
      ? `Upgrade Hypervibe to ${writer.version} or later`
      : 'Upgrade or rebuild this Hypervibe runtime to match the writer';
    throw new HvError(
      'UNSUPPORTED',
      `Cannot read stored desired state for project ${projectId} at revision ${revision}: `
      + `it was written by ${relation} (${writer.version}, spec schema ${writer.schema}) `
      + `and this runtime (${reader.version}, spec schema ${reader.schema}) rejects it: ${detail}. `
      + `${upgrade}, then restart its MCP server. Hypervibe refuses to treat unreadable desired state as empty; `
      + 'do not edit or delete the stored revision.',
      {
        details: {
          reason: 'spec-writer-mismatch',
          projectId,
          revision,
          writer,
          reader,
        },
        agentInstruction: {
          action: 'ask_user',
          message: 'Stop here. Tell the user which Hypervibe version wrote this project and that this runtime must be upgraded and restarted; do not modify stored state or retry with workarounds.',
        },
      },
    );
  }
  throw new Error(
    `Cannot read stored desired state for project ${projectId} at revision ${revision}: `
    + `${detail}. `
    + 'Hypervibe refuses to treat unreadable desired state as empty.'
  );
}

function parseStoredSpec(row: Pick<ProjectSpecRow, 'document' | 'revision' | 'writer'>, projectId: string): ProjectSpec {
  return parseStoredSpecWithWarnings(row, projectId).spec;
}

/**
 * Revisioned storage for project specs. Every write creates a new revision —
 * hv_plan records the revision it planned against, and hv_apply rejects
 * plans whose revision has been superseded.
 *
 * Source-of-truth contract: the repo file `.hypervibe/spec.json` is the
 * desired state when it exists and names this project; the `project_specs`
 * table is the revision journal behind it (stale-plan rejection, history).
 * When the repo file diverges from the latest revision, the repo file wins
 * and is recorded as a new revision with `adopted: true` on the result.
 * Repo-backed writes prepare dotenv files, atomically replace the repo spec,
 * and only then append the local journal. Thus an env/template failure advances
 * neither desired-state copy; if the journal append alone fails, the repo file
 * remains authoritative and the next read adopts it into a fresh revision.
 * Bindings are the inverse: `environments.platform_bindings` (DB) is
 * authoritative and `.hypervibe/bindings.json` is a sanitized export — see
 * repo-bindings-file.ts.
 */
export class SpecStore {
  private repo = new ProjectSpecRepository();

  private withRepositoryOwner(projectId: string, spec: ProjectSpec, previous?: ProjectSpec): ProjectSpec {
    const issue = retainInstalledRepositoryOwner(projectId, spec, previous);
    if (issue) throw new HvError('VALIDATION', issue);
    return spec;
  }

  /** Read desired input for editing without recording a revision or creating local files. */
  preview(project: Project, proposed?: unknown): ProjectSpec | null {
    const repoSpec = readRepoSpecFile();
    if (repoSpec && repoSpecMatchesProject(repoSpec.spec, project)) {
      return this.withRepositoryOwner(project.id, repoSpec.spec);
    }
    const latest = this.repo.findLatest(project.id);
    const spec = latest ? parseStoredSpec(latest, project.id) : desiredStateToSpec(project, proposed);
    return spec && this.withRepositoryOwner(project.id, spec);
  }

  /** Read settings for observation. A new checkout may preview settings before its first recorded revision. */
  inspect(project: Project): ProjectSpec | null {
    return this.getForInspection(project)?.spec ?? this.preview(project);
  }

  /** Inspect already recorded desired state without adopting edits or bootstrapping legacy projects. */
  getForInspection(project: Project): SpecResult | null {
    const latest = this.repo.findLatest(project.id);
    if (!latest) return null;
    const stored = parseStoredSpecWithWarnings(latest, project.id);
    const repoSpec = readRepoSpecFile();
    if (repoSpec && repoSpecMatchesProject(repoSpec.spec, project)) {
      if (!sameSpec(stored.spec, repoSpec.spec)) {
        throw new HvError('VALIDATION', 'Repository desired state differs from its recorded revision. Record the reviewed spec before read-only inspection.', {
          hint: `Review ${repoSpec.path}. To record the checkout setup on this device, run hv_spec project=${JSON.stringify(project.name)} spec={} and repeat the preview.`,
          next: ['hv_spec'],
        });
      }
      const warnings = repoSpec.warnings?.length ? repoSpec.warnings : stored.warnings;
      return {
        spec: this.withRepositoryOwner(project.id, stored.spec),
        revision: latest.revision,
        source: { kind: 'repo', path: repoSpec.path },
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    return {
      spec: this.withRepositoryOwner(project.id, stored.spec),
      revision: latest.revision,
      source: { kind: 'local' },
      ...(stored.warnings.length > 0 ? { warnings: stored.warnings } : {}),
    };
  }

  /**
   * Latest spec for a project. Lazily converts a legacy policies.desiredState
   * blob into revision 1 the first time a project is read.
   */
  get(project: Project): SpecResult | null {
    if (checkoutPreview.getStore()) return this.getForInspection(project);
    const repoSpec = readRepoSpecFile();
    if (repoSpec && repoSpecMatchesProject(repoSpec.spec, project)) {
      const latest = this.repo.findLatest(project.id);
      const effective = this.withRepositoryOwner(project.id, structuredClone(repoSpec.spec));
      // A repaired repository document can supersede an invalid or newer-writer historical revision.
      const reader = currentSpecWriter();
      const latestOrder = latest?.writer ? compareReleaseVersions(latest.writer.version, reader.version) : null;
      const latestIsStrictlyNewer = Boolean(
        latest?.writer && latest.writer.schema !== reader.schema && latestOrder !== null && latestOrder > 0
      );
      const previous = latest && projectSpecSchema.safeParse(
        latestIsStrictlyNewer ? latest.document : stripRetiredSpecFields(latest.document).document
      );
      if (latest && previous?.success && sameSpec(previous.data, repoSpec.spec)) {
        return {
          spec: effective,
          revision: latest.revision,
          source: { kind: 'repo', path: repoSpec.path },
          ...(repoSpec.warnings?.length ? { warnings: repoSpec.warnings } : {}),
        };
      }
      const row = this.repo.insert(project.id, (latest?.revision ?? 0) + 1, repoSpec.spec);
      return {
        spec: effective,
        revision: row.revision,
        source: { kind: 'repo', path: repoSpec.path },
        adopted: true,
        ...(repoSpec.warnings?.length ? { warnings: repoSpec.warnings } : {}),
      };
    }

    const latest = this.repo.findLatest(project.id);
    if (latest) {
      const stored = parseStoredSpecWithWarnings(latest, project.id);
      return {
        spec: this.withRepositoryOwner(project.id, stored.spec),
        revision: latest.revision,
        source: { kind: 'local' },
        ...(stored.warnings.length > 0 ? { warnings: stored.warnings } : {}),
      };
    }

    const converted = desiredStateToSpec(project);
    if (!converted) return null;
    const preflight = preflightRepoSpecWrite(converted, undefined, project.gitRemoteUrl);
    const written = preflight ? writePreflightedRepoSpecFile(converted, preflight) : null;
    const row = this.repo.insert(project.id, 1, converted);
    return {
      spec: converted,
      revision: row.revision,
      source: written ? { kind: 'repo', path: written.path } : { kind: 'local' },
      ...(written ? { envTemplate: written.envTemplate, localEnv: written.localEnv, environmentEnvFiles: written.environmentEnvFiles, removedEnvironmentEnvFiles: written.removedEnvironmentEnvFiles } : {}),
    };
  }

  getRevision(projectId: string, revision: number): ProjectSpec | null {
    const row = this.repo.findByRevision(projectId, revision);
    if (!row) return null;
    return parseStoredSpec(row, projectId);
  }

  /**
   * Read an immutable historical spec revision for comparison or rollback.
   * Corrupt JSON and revisions written by a strictly newer release still fail
   * closed; earlier revisions that no longer pass current strict validation
   * return their stored JSON object so callers can inspect stable fields
   * without deadlocking the current, validated spec.
   */
  getHistoricalRevision(projectId: string, revision: number): HistoricalSpecResult {
    const row = this.repo.findByRevision(projectId, revision);
    if (!row) return { status: 'missing' };
    const parsed = projectSpecSchema.safeParse(row.document);
    if (parsed.success) return { status: 'parsed', spec: parsed.data };
    const reader = currentSpecWriter();
    const order = row.writer ? compareReleaseVersions(row.writer.version, reader.version) : null;
    if (row.writer && row.writer.schema !== reader.schema && order !== null && order > 0) {
      parseStoredSpec(row, projectId);
    }
    const stripped = projectSpecSchema.safeParse(stripRetiredSpecFields(row.document).document);
    if (stripped.success) return { status: 'parsed', spec: stripped.data };
    if (row.document && typeof row.document === 'object' && !Array.isArray(row.document)) {
      return { status: 'legacy', document: row.document as Record<string, unknown> };
    }
    return { status: 'missing' };
  }

  latestRevision(projectId: string): number {
    return this.repo.findLatest(projectId)?.revision ?? 0;
  }

  /** A delayed edit can commit only while its checkout and journal inputs are still current. */
  replacePreview(project: Project, spec: ProjectSpec, expected: { revision: number; spec: ProjectSpec | null }, patch: unknown): SpecResult {
    return this.repo.withWriteTransaction(() => {
      if (this.latestRevision(project.id) !== expected.revision || !isDeepStrictEqual(this.preview(project, patch), expected.spec)) {
        throw new HvError('VALIDATION', 'Project settings changed while this edit was being prepared.', {
          hint: 'Read the current settings with hv_spec, then retry the changes that still apply.',
        });
      }
      return this.replace(project, spec);
    });
  }

  /** Replace the spec wholesale. Returns the new revision. */
  replace(project: Project, spec: unknown): SpecResult {
    let parsed = currentProjectSpecSchema.parse(spec);
    if (parsed.project !== project.name) {
      throw new Error(`Spec project "${parsed.project}" does not match target project "${project.name}".`);
    }
    // Validate the repository source of truth and local-env safety boundary
    // before appending a revision. A failed repo write must not leave the
    // journal claiming desired state that never reached the checkout.
    const latest = this.repo.findLatest(project.id);
    const previous = latest && projectSpecSchema.safeParse(stripRetiredSpecFields(latest.document).document);
    this.withRepositoryOwner(project.id, parsed, previous?.success ? previous.data : undefined);
    // Re-parse after in-place owner defaults so .hypervibe/spec.json keeps canonical schema key order across teammate clones.
    parsed = currentProjectSpecSchema.parse(parsed);
    const preflight = preflightRepoSpecWrite(parsed, undefined, project.gitRemoteUrl);
    const written = preflight ? writePreflightedRepoSpecFile(parsed, preflight) : null;
    const row = this.repo.insert(project.id, (latest?.revision ?? 0) + 1, parsed);
    return {
      spec: parsed,
      revision: row.revision,
      source: written ? { kind: 'repo', path: written.path } : { kind: 'local' },
      ...(written ? { envTemplate: written.envTemplate, localEnv: written.localEnv, environmentEnvFiles: written.environmentEnvFiles, removedEnvironmentEnvFiles: written.removedEnvironmentEnvFiles } : {}),
    };
  }

  /** Deep-merge a patch into the latest spec (or a fresh skeleton). */
  merge(project: Project, patch: unknown): SpecResult {
    const current = this.get(project)?.spec
      ?? { version: 1 as const, project: project.name, environments: {} };
    const merged = deepMergeSpec(current, patch);
    return this.replace(project, merged);
  }
}
