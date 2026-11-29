import { ProjectSpecRepository, type ProjectSpecRow } from '../../adapters/db/repositories/spec.repository.js';
import { HvError } from '../../application/results.js';
import type { Project } from '../entities/project.entity.js';
import { currentProjectSpecSchema, projectSpecSchema, type ProjectSpec, type EnvironmentSpec, type ServiceSpec } from './spec.schema.js';
import {
  preflightRepoSpecWrite,
  readRepoSpecFile,
  writePreflightedRepoSpecFile,
  type RepoSpecFile,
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

function classifyEnvironmentName(name: string): 'staging' | 'production' | null {
  const normalized = name.trim().toLowerCase();
  if (normalized.includes('prod')) return 'production';
  if (normalized.includes('stag')) return 'staging';
  return null;
}

/**
 * Convert a legacy policies.desiredState blob into a v1 ProjectSpec.
 * Returns null when the project has no legacy desired state.
 */
export function desiredStateToSpec(project: Project): ProjectSpec | null {
  const desired = (project.policies as { desiredState?: LegacyDesiredState })?.desiredState;
  if (!desired || typeof desired !== 'object') return null;

  const envName = desired.environmentName?.trim() || 'staging';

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

  const branchKind = classifyEnvironmentName(envName);
  const branch = desired.deploy?.strategy === 'branch'
    ? desired.deploy.branch
      ?? (branchKind === 'production' ? desired.deploy.branches?.production : undefined)
      ?? (branchKind === 'staging' ? desired.deploy.branches?.staging : undefined)
      ?? 'main'
    : undefined;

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
}

function sameSpec(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function repoSpecMatchesProject(spec: ProjectSpec, project: Project): boolean {
  return spec.project === project.name;
}

function parseStoredSpec(row: Pick<ProjectSpecRow, 'document' | 'revision' | 'writer'>, projectId: string): ProjectSpec {
  const { document, revision, writer } = row;
  const parsed = projectSpecSchema.safeParse(document);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join('.') || '(root)';
    const detail = `persisted JSON has an invalid shape (${path}: ${issue?.message ?? 'unknown'})`;
    const reader = currentSpecWriter();
    if (writer && writer.schema !== reader.schema) {
      // A different build wrote this revision. Fail closed, but say how to
      // recover: the state is most likely valid for that build, not corrupt.
      const order = compareReleaseVersions(writer.version, reader.version);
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
  return parsed.data;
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

  /**
   * A setup file in the checkout that differs from the saved setup is taken in as a new revision, unless it is an older
   * copy: content Hypervibe itself saved as an earlier revision and has moved on from since. That is what a checkout
   * that was never updated holds, and taking it in would silently undo everything saved after it. Content Hypervibe
   * has never saved (pulled from elsewhere, edited by hand) is new and passes.
   */
  private refuseOlderCopy(project: Project, repoSpec: RepoSpecFile, latest: ProjectSpecRow): void {
    const earlier = this.repo.findAll(project.id).find((row) => {
      if (row.revision === latest.revision) return false;
      const parsed = projectSpecSchema.safeParse(row.document);
      return parsed.success && sameSpec(parsed.data, repoSpec.spec);
    });
    if (!earlier) return;
    throw new Error(`${repoSpec.path} is an older copy of this project's setup: it is what Hypervibe saved as revision ${earlier.revision}, and the saved setup has changed since (now revision ${latest.revision}). `
      + 'Nothing was read from it and nothing was changed. If this checkout is behind, run git pull, then run this again. '
      + 'If the checkout is up to date and the saved setup is the one to keep, delete that file and run this again; Hypervibe writes it afresh the next time the setup is saved. '
      + 'To go back to the older setup on purpose, save it explicitly with hv_spec and replace=true.');
  }

  /**
   * Read the desired input for editing or discovery without recording a revision or creating local files. A file that
   * is an older copy of the saved setup is refused, unless the caller is about to replace the setup outright: that is
   * the person's own decision, and what it is compared with is then the saved setup, not the stale file.
   */
  preview(project: Project, olderCopy: 'refuse' | 'use-saved' = 'refuse'): ProjectSpec | null {
    const repoSpec = readRepoSpecFile();
    const latest = this.repo.findLatest(project.id);
    if (repoSpec && repoSpecMatchesProject(repoSpec.spec, project)) {
      if (latest && !sameSpec(projectSpecSchema.safeParse(latest.document).data, repoSpec.spec)) {
        try {
          this.refuseOlderCopy(project, repoSpec, latest);
        } catch (error) {
          if (olderCopy !== 'use-saved') throw error;
          return parseStoredSpec(latest, project.id);
        }
      }
      return repoSpec.spec;
    }
    return latest ? parseStoredSpec(latest, project.id) : desiredStateToSpec(project);
  }

  /** Read settings for observation. A new checkout may preview settings before its first recorded revision. */
  inspect(project: Project): ProjectSpec | null {
    return this.getForInspection(project)?.spec ?? this.preview(project);
  }

  /** Inspect already recorded desired state without adopting edits or bootstrapping legacy projects. */
  getForInspection(project: Project): SpecResult | null {
    const latest = this.repo.findLatest(project.id);
    if (!latest) return null;
    const spec = parseStoredSpec(latest, project.id);
    const repoSpec = readRepoSpecFile();
    if (repoSpec && repoSpecMatchesProject(repoSpec.spec, project)) {
      if (!sameSpec(spec, repoSpec.spec)) {
        throw new Error('Repository desired state differs from its recorded revision. Record the reviewed spec before read-only inspection.');
      }
      return { spec, revision: latest.revision, source: { kind: 'repo', path: repoSpec.path } };
    }
    return { spec, revision: latest.revision, source: { kind: 'local' } };
  }

  /**
   * Latest spec for a project. Lazily converts a legacy policies.desiredState
   * blob into revision 1 the first time a project is read.
   */
  get(project: Project): SpecResult | null {
    const repoSpec = readRepoSpecFile();
    if (repoSpec && repoSpecMatchesProject(repoSpec.spec, project)) {
      const latest = this.repo.findLatest(project.id);
      if (latest) {
        // The validated repository document is authoritative. An older cached
        // revision may no longer satisfy the current schema; retain its history
        // and adopt the repository as a new revision instead of blocking repair.
        // Corrupt JSON still fails in the repository reader, and cache-only
        // reads below continue to fail closed on invalid desired state.
        const parsed = projectSpecSchema.safeParse(latest.document);
        if (parsed.success && sameSpec(parsed.data, repoSpec.spec)) {
          return { spec: repoSpec.spec, revision: latest.revision, source: { kind: 'repo', path: repoSpec.path } };
        }
        this.refuseOlderCopy(project, repoSpec, latest);
      }

      const row = this.repo.insert(project.id, (latest?.revision ?? 0) + 1, repoSpec.spec);
      return { spec: repoSpec.spec, revision: row.revision, source: { kind: 'repo', path: repoSpec.path }, adopted: true };
    }

    const latest = this.repo.findLatest(project.id);
    if (latest) {
      return {
        spec: parseStoredSpec(latest, project.id),
        revision: latest.revision,
        source: { kind: 'local' },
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
      ...(written ? { envTemplate: written.envTemplate, localEnv: written.localEnv, environmentEnvFiles: written.environmentEnvFiles } : {}),
    };
  }

  getRevision(projectId: string, revision: number): ProjectSpec | null {
    const row = this.repo.findByRevision(projectId, revision);
    if (!row) return null;
    return parseStoredSpec(row, projectId);
  }

  /** Replace the spec wholesale. Returns the new revision. */
  replace(project: Project, spec: unknown): SpecResult {
    const parsed = currentProjectSpecSchema.parse(spec);
    if (parsed.project !== project.name) {
      throw new Error(`Spec project "${parsed.project}" does not match target project "${project.name}".`);
    }
    // Validate the repository source of truth and local-env safety boundary
    // before appending a revision. A failed repo write must not leave the
    // journal claiming desired state that never reached the checkout.
    const preflight = preflightRepoSpecWrite(parsed, undefined, project.gitRemoteUrl);
    const latest = this.repo.findLatest(project.id);
    const written = preflight ? writePreflightedRepoSpecFile(parsed, preflight) : null;
    const row = this.repo.insert(project.id, (latest?.revision ?? 0) + 1, parsed);
    return {
      spec: parsed,
      revision: row.revision,
      source: written ? { kind: 'repo', path: written.path } : { kind: 'local' },
      ...(written ? { envTemplate: written.envTemplate, localEnv: written.localEnv, environmentEnvFiles: written.environmentEnvFiles } : {}),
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
