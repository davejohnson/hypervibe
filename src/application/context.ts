import { SpecStore } from '../domain/spec/spec.store.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { cloudEngineFor } from './cloud-engines.js';
import { commandEnvironment } from './command-environment.js';
import { productionSource } from '../lib/production-source.js';
import { ProjectRepository } from '../adapters/db/repositories/project.repository.js';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import { EnvironmentRepository } from '../adapters/db/repositories/environment.repository.js';
import { ServiceRepository } from '../adapters/db/repositories/service.repository.js';
import { ComponentRepository } from '../adapters/db/repositories/component.repository.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import { RunRepository } from '../adapters/db/repositories/run.repository.js';
import { AuditRepository } from '../adapters/db/repositories/audit.repository.js';
import { getSecretStore } from '../adapters/secrets/secret-store.js';
import { privateEngineProjectPath } from '../adapters/engine/opentofu/workspace.js';
import { projectStateBindingSchema, stateRepository } from '../domain/spec/project-engine-state.js';
import { adapterFactory } from '../domain/services/adapter.factory.js';
import type { Project } from '../domain/entities/project.entity.js';
import { UNCONFIGURED_HOSTING_PROVIDER } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { resolveProject } from '../domain/services/resolve-project.js';
import { detectGitRemoteUrl, parseGitHubRepoFromRemote, repositoryIdentity } from '../lib/git-remote.js';
import { findRepoRoot, readRepoSpecFile } from '../domain/spec/repo-spec-file.js';
import { bindingSourceAdvances, bindingSourceCommit, keepTaskRevisions, mergeRepoPlatformBindings, sameReleaseTargets, publicPlatformBindings, readRepoBindingsFile } from '../domain/spec/repo-bindings-file.js';
import { HvError } from './results.js';
import { currentWorkspaceDirectories, selectWorkspaceDirectory } from '../lib/workspace-context.js';

interface ProjectResolutionOptions {
  project?: string;
  /** True verifies recorded state. 'existing' can initialize a checkout. 'identity' only locates a project and its workspace. */
  readOnly?: boolean | 'existing' | 'identity';
  /** Only for commands with a single destination. An omitted name selects the same primary as the command. */
  bindings?: {
    env: string | undefined;
    independent?: (spec: EnvironmentSpec) => boolean;
    cloudPlacement?: boolean;
    unverified?: Set<string>;
  };
}

export interface Repos {
  projects: ProjectRepository;
  environments: EnvironmentRepository;
  services: ServiceRepository;
  components: ComponentRepository;
  connections: ConnectionRepository;
  runs: RunRepository;
  audit: AuditRepository;
}

/**
 * Shared context for command handlers: repositories constructed once, plus
 * the standard project/environment resolvers. Every interface uses this same
 * state and provider boundary.
 */
export interface CommandContext {
  repos: Repos;
  secretStore: ReturnType<typeof getSecretStore>;
  adapterFactory: typeof adapterFactory;

  /** Resolve by name/id, repository identity of the active interface workspace, or CLI single-project fallback. */
  resolveProject(opts?: ProjectResolutionOptions): Project | null;

  /** Like resolveProject but throws HvError(NOT_FOUND | AMBIGUOUS_PROJECT). */
  resolveProjectOrThrow(opts?: ProjectResolutionOptions): Project;

  /** Resolve environment by explicit name or the project’s primary selection; throws HvError(NOT_FOUND). */
  resolveEnvironmentOrThrow(project: Project, envName?: string): Environment;
}

function requireCheckoutOwner(origin: string | null, recorded?: string, declared?: string): void {
  const actual = repositoryIdentity(origin);
  if ([recorded, declared].some(expected => expected && (!actual || repositoryIdentity(expected) !== actual))) {
    throw new HvError('VALIDATION', 'Open the checkout with the Git origin recorded for this project.');
  }
}

export function createCommandContext(): CommandContext {
  const repos: Repos = {
    projects: new ProjectRepository(),
    environments: new EnvironmentRepository(),
    services: new ServiceRepository(),
    components: new ComponentRepository(),
    connections: new ConnectionRepository(),
    runs: new RunRepository(),
    audit: new AuditRepository(),
  };

  const firstHostingProvider = (spec: ProjectSpec): string => {
    return Object.values(spec.environments)[0]?.hosting.provider ?? UNCONFIGURED_HOSTING_PROVIDER;
  };

  const workspaceDirectories = (): readonly string[] => currentWorkspaceDirectories() ?? [process.cwd()];

  const readRepoBindingsOrThrow = (
    projectName: string,
    startDir?: string
  ): ReturnType<typeof readRepoBindingsFile> => {
    let bindings;
    try {
      bindings = readRepoBindingsFile(projectName, startDir);
      if (bindings && Object.values(bindings.document.environments).some(entry => entry.platformBindings.projectState !== undefined)) {
        const repository = parseGitHubRepoFromRemote(detectGitRemoteUrl(startDir) ?? undefined)?.toLowerCase();
        const project = repos.projects.findByName(projectName);
        const seen = new Set<string>();
        for (const [name, entry] of Object.entries(bindings.document.environments)) {
          if (entry.platformBindings.projectState === undefined) continue;
          const identity = projectStateBindingSchema.parse(entry.platformBindings.projectState);
          const existing = project && repos.environments.findByProjectAndName(project.id, name);
          const owner = stateRepository(identity, existing?.platformBindings);
          if (owner !== repository) throw new Error('Project state bindings must identify this checkout’s Git remote.');
          if (seen.has(identity.environment) || project && (identity.project !== project.id ||
            owner !== parseGitHubRepoFromRemote(project.gitRemoteUrl)?.toLowerCase()) ||
            (existing ? existing.id !== identity.environment : repos.environments.findById(identity.environment))) {
            throw new Error('The shared cloud state belongs to a different recorded repository or environment.');
          }
          seen.add(identity.environment);
        }
      }
    } catch (error) {
      throw new HvError(
        'VALIDATION',
        error instanceof Error ? error.message : 'Repository bindings could not be read safely.',
        { hint: 'Repair the existing .hypervibe/bindings.json file before retrying. Hypervibe will not use stale local identities as a fallback.' }
      );
    }
    return bindings;
  };

  const hydrateRepoBindings = (
    project: Project,
    bindings: NonNullable<ReturnType<typeof readRepoBindingsFile>> | null,
    readOnly: ProjectResolutionOptions['readOnly'] = false,
    targets?: ReadonlySet<string>,
    unverified?: Set<string>
  ): void => {
    if (!bindings) return;

    let local: string | null | undefined;
    let published: string | null | undefined;
    const localCommit = () => local === undefined ? (local = bindingSourceCommit(bindings)) : local;
    const publishedCommit = (environment: string) => {
      const root = path.dirname(path.dirname(bindings.path));
      const repository = repositoryIdentity(detectGitRemoteUrl(root));
      if (!repository || repository !== repositoryIdentity(project.gitRemoteUrl)) return null;
      const admitted = productionSource.getStore();
      if (admitted?.environment === environment && admitted.repository === repository) {
        return localCommit() === admitted.commit ? admitted.commit : null;
      }
      if (published === undefined) published = localCommit() ? bindingSourceCommit(bindings, true) : null;
      return published;
    };
    const verify: Array<() => boolean> = [];
    const take: Array<() => void> = [];
    const readOnlyConflict = () => new HvError('VALIDATION', 'Repository bindings differ from recorded environment state.', {
      hint: 'For an active local run, use hv_runs action="progress" with its runId. Check that you are in the checkout that started it. Reconcile the reviewed bindings before inspection.',
    });
    for (const [envName, { platformBindings }] of Object.entries(bindings.document.environments)) {
      const existing = repos.environments.findByProjectAndName(project.id, envName);
      // Shared state can select the operator for another environment. Always validate changes to it.
      const other = targets !== undefined && !targets.has(envName)
        && isDeepStrictEqual(existing?.platformBindings.projectState, platformBindings.projectState);
      // Health also reports other deployments, but must never query a conflicting address.
      if (other && !(readOnly && unverified)) continue;
      if (!existing) {
        if (other) {
          unverified?.add(envName);
          continue;
        }
        if (readOnly) throw readOnlyConflict();
        const commit = localCommit();
        verify.push(() => !repos.environments.findByProjectAndName(project.id, envName));
        take.push(() => {
          const env = repos.environments.create({ projectId: project.id, name: envName, platformBindings });
          if (commit) repos.environments.rememberBindingSource(env.id, commit);
        });
        continue;
      }
      const merged = mergeRepoPlatformBindings(existing.platformBindings, platformBindings);
      const unchanged = isDeepStrictEqual(existing.platformBindings, merged);
      const previous = repos.environments.bindingSource(existing.id);
      const imported = previous?.startsWith('export:') ? null : previous;
      if (unchanged && (imported || readOnly)) continue;
      // The file keeps the task revision it was written with; a release on this computer does not make the two differ.
      const recorded = keepTaskRevisions(platformBindings, publicPlatformBindings(existing));
      const differs = !isDeepStrictEqual(recorded, platformBindings);
      const sameTargets = differs && sameReleaseTargets(recorded, platformBindings);
      if (readOnly) {
        if (differs && !sameTargets) {
          if (!other) throw readOnlyConflict();
          unverified?.add(envName);
        }
        continue;
      }
      let source: string | null;
      if (Object.keys(recorded).length && differs) {
        if (unchanged) continue; // This device already retains the newer recovery receipt.
        source = publishedCommit(envName);
        if (!source || !previous || !bindingSourceAdvances(bindings, previous, source, envName, recorded)) {
          throw new HvError('VALIDATION', `Repository bindings conflict with the recorded environment state for ${envName}.`, {
            hint: 'For an active local run, use hv_runs action="progress" with its runId. Check that you are in the checkout that started it. Preserve unpublished changes. If this device holds newer verified resource IDs, publish those bindings first. Otherwise pull the published bindings.',
          });
        }
      } else {
        // A provider write clears the previous commit. Before re-establishing its
        // baseline, verify that the published export agrees with the recorded IDs.
        source = Object.keys(recorded).length ? imported ?? publishedCommit(envName) : localCommit();
      }
      if (unchanged && !source) continue;
      verify.push(() => repos.environments.bindingSource(existing.id) === previous
        && isDeepStrictEqual(repos.environments.findById(existing.id)?.platformBindings, existing.platformBindings));
      take.push(() => {
        if (!unchanged) repos.environments.update(existing.id, { platformBindings: merged });
        if (source) repos.environments.rememberBindingSource(existing.id, source);
      });
    }
    if (take.length) getDb().transaction(() => {
      if (!verify.every(matches => matches())) throw new HvError('VALIDATION', 'The recorded provider bindings changed during import. Retry from the latest checkout.');
      for (const save of take) save();
    }).immediate();
  };

  const resolveRepoBackedProject = (ref?: string, startDir?: string, readOnly: ProjectResolutionOptions['readOnly'] = false): Project | null => {
    let repoSpec;
    try {
      repoSpec = readRepoSpecFile(startDir);
    } catch (error) {
      throw new HvError(
        'VALIDATION',
        error instanceof Error ? error.message : 'Repository desired state could not be read safely.',
        { hint: 'Repair the existing .hypervibe/spec.json file before retrying. Hypervibe will not treat unreadable desired state as an uninitialized repository.' }
      );
    }
    if (!repoSpec) return null;
    if (ref && ref !== repoSpec.spec.project) return null;
    const existing = repos.projects.findByName(repoSpec.spec.project);
    const origin = detectGitRemoteUrl(startDir);
    requireCheckoutOwner(origin, existing?.gitRemoteUrl, repoSpec.spec.gitRemoteUrl);
    const gitRemoteUrl = origin ?? undefined;
    if (existing) return existing;
    if (readOnly === 'identity') return null;
    const repoBindings = readRepoBindingsOrThrow(repoSpec.spec.project, startDir);
    if (readOnly === true) {
      throw new HvError('NOT_FOUND', 'The repository project is not recorded in Hypervibe.', {
        details: { setupFile: repoSpec.path, ...(repoBindings && { bindingsFile: repoBindings.path }),
          environments: Object.keys(repoSpec.spec.environments) },
        hint: `Review the checkout setup and provider identities. To record them on this device and prepare its dotenv files, run hv_spec project=${JSON.stringify(repoSpec.spec.project)} spec={}. Then repeat the preview.`,
        next: ['hv_spec'],
      });
    }

    const identities = Object.values(repoBindings?.document.environments ?? {})
      .flatMap(entry => entry.platformBindings.projectState === undefined ? [] : [projectStateBindingSchema.parse(entry.platformBindings.projectState)]);
    const ids = new Set(identities.map(identity => identity.project));
    const [sharedId] = ids;
    if (ids.size > 1 || identities.some(identity => identity.repository !== parseGitHubRepoFromRemote(gitRemoteUrl)?.toLowerCase())
      || sharedId && repos.projects.findById(sharedId)) {
      throw new HvError('VALIDATION', 'The shared cloud state belongs to a different recorded project.');
    }
    if (sharedId && identities.some(identity => privateEngineProjectPath(identity.store.provider, sharedId))) {
      throw new HvError('VALIDATION', 'Private engine files already use this project ID on this installation. Recover its existing project record before connecting the repository.');
    }
    const project = repos.projects.create({
      name: repoSpec.spec.project,
      defaultPlatform: firstHostingProvider(repoSpec.spec),
      ...(gitRemoteUrl ? { gitRemoteUrl } : {}),
    }, sharedId);
    hydrateRepoBindings(project, repoBindings);
    return project;
  };

  const hydrateAndReturn = (project: Project | null, startDir?: string, options: ProjectResolutionOptions = {}): Project | null => {
    if (project && startDir) {
      const { readOnly, bindings: scope } = options;
      const spec = readRepoSpecFile(startDir)?.spec;
      const origin = detectGitRemoteUrl(startDir);
      if (spec) requireCheckoutOwner(origin, project.gitRemoteUrl, spec.gitRemoteUrl);
      selectWorkspaceDirectory(startDir);
      if (readOnly === 'identity') return project;
      const bindings = readRepoBindingsOrThrow(project.name, startDir);
      const setup = spec?.project === project.name ? spec : undefined;
      const name = scope && (scope.env?.trim() || (setup && commandEnvironment(setup)));
      const selected = name && setup?.environments[name];
      const targets = name && (!scope?.independent || (selected && scope.independent(selected))) ? new Set([name]) : undefined;
      if (scope?.cloudPlacement && targets && name && setup && bindings) {
        const dependencies = cloudEngineFor(setup, name)?.bindingDependencies;
        if (dependencies) {
          // A changed record can add or remove a dependency. Check both sides before accepting either.
          const records = new Map(repos.environments.findByProjectId(project.id).map(env => [env.name, env.platformBindings]));
          for (const key of dependencies(setup, name, records)) targets.add(key);
          for (const [key, value] of Object.entries(bindings.document.environments)) records.set(key, value.platformBindings);
          for (const key of dependencies(setup, name, records)) targets.add(key);
        }
      }
      if (spec?.project === project.name && !project.gitRemoteUrl && !readOnly && origin && repositoryIdentity(origin)) {
        const id = project.id;
        return getDb().transaction(() => {
          const latest = repos.projects.findById(id)!;
          requireCheckoutOwner(origin, latest.gitRemoteUrl, spec.gitRemoteUrl);
          const owner = latest.gitRemoteUrl ? latest : repos.projects.update(id, { gitRemoteUrl: origin })!;
          hydrateRepoBindings(owner, bindings, false, targets);
          return owner;
        }).immediate();
      }
      hydrateRepoBindings(project, bindings, readOnly, targets, scope?.unverified);
    }
    return project;
  };

  const repoSpecProjectName = (startDir: string): string | undefined => {
    try {
      return readRepoSpecFile(startDir)?.spec.project;
    } catch (error) {
      throw new HvError(
        'VALIDATION',
        error instanceof Error ? error.message : 'Repository desired state could not be read safely.',
        { hint: 'Repair the existing .hypervibe/spec.json file before retrying. Hypervibe will not treat unreadable desired state as an uninitialized repository.' }
      );
    }
  };

  /**
   * Projects recorded for the repository at startDir. When several share its
   * remote, only the one named by the repository's own spec is selected; a
   * recorded order is never a reason to choose between them.
   */
  const projectsForRemote = (remoteUrl: string, startDir: string): { selected: Project | null; ambiguous: Project[] } => {
    const candidates = repos.projects.findAllByGitRemoteUrl(remoteUrl);
    if (candidates.length <= 1) return { selected: candidates[0] ?? null, ambiguous: [] };
    const named = repoSpecProjectName(startDir);
    const selected = candidates.find(({ name }) => name === named) ?? null;
    return { selected, ambiguous: selected ? [] : candidates };
  };

  const resolve = (opts?: ProjectResolutionOptions): Project | null => {
    const ref = opts?.project?.trim();
    const readOnly = opts?.readOnly ?? false;
    if (!ref) {
      const resolved = new Map<string, { project: Project; startDir: string }>();
      let repositoryIdentityFound = false;
      for (const startDir of workspaceDirectories()) {
        const remoteUrl = detectGitRemoteUrl(startDir);
        if (remoteUrl) {
          repositoryIdentityFound = true;
          const { selected: remoteProject, ambiguous } = projectsForRemote(remoteUrl, startDir);
          if (remoteProject) {
            resolved.set(remoteProject.id, { project: remoteProject, startDir });
            continue;
          }
          if (ambiguous.length > 0) return null;
        }
        const repoBacked = resolveRepoBackedProject(undefined, startDir, readOnly);
        if (repoBacked) {
          repositoryIdentityFound = true;
          resolved.set(repoBacked.id, { project: repoBacked, startDir });
        }
      }
      if (resolved.size === 1) {
        const selection = [...resolved.values()][0]!;
        return hydrateAndReturn(selection.project, selection.startDir, opts);
      }
      if (resolved.size > 1 || repositoryIdentityFound || currentWorkspaceDirectories() !== undefined) {
        // Client workspace roots and repository identities are stronger than
        // the legacy single-project fallback. Never select unrelated state.
        return null;
      }
      return hydrateAndReturn(resolveProject({}), undefined, opts);
    }
    // Accept either a project id or name in one field.
    const stored = repos.projects.findById(ref) ?? repos.projects.findByName(ref);
    if (stored) {
      const owner = repositoryIdentity(stored.gitRemoteUrl);
      let conflictingName = false;
      for (const startDir of workspaceDirectories()) {
        const named = repoSpecProjectName(startDir);
        const origin = repositoryIdentity(detectGitRemoteUrl(startDir));
        if (named && named !== stored.name) continue;
        if (named && !stored.gitRemoteUrl || owner && origin === owner) {
          return hydrateAndReturn(stored, startDir, opts);
        }
        if (named) conflictingName = true;
      }
      if (conflictingName) throw new HvError('VALIDATION', 'Open the checkout with the Git origin recorded for this project.');
      return stored;
    }
    for (const startDir of workspaceDirectories()) {
      const repoBacked = resolveRepoBackedProject(ref, startDir, readOnly);
      if (repoBacked) {
        selectWorkspaceDirectory(startDir);
        return repoBacked;
      }
    }
    return null;
  };

  return {
    repos,
    get secretStore() {
      return getSecretStore();
    },
    adapterFactory,
    resolveProject: resolve,
    resolveProjectOrThrow(opts) {
      const project = resolve(opts);
      if (project) return project;

      const requestedProject = opts?.project?.trim();
      if (requestedProject) {
        const startDir = workspaceDirectories()[0];
        const remoteUrl = startDir ? detectGitRemoteUrl(startDir) : null;
        const repositoryProject = parseGitHubRepoFromRemote(remoteUrl ?? undefined)?.split('/').at(-1)
          ?? (startDir ? findRepoRoot(startDir)?.split(/[\\/]/).filter(Boolean).at(-1) : undefined)
          ?? null;
        const registered = repos.projects.findAll()
          .sort((a, b) => a.name.localeCompare(b.name));
        const registeredProjects = registered
          .slice(0, 10)
          .map(({ id, name }) => ({ id, name }));
        const repositoryMatches = repositoryProject?.toLowerCase() === requestedProject.toLowerCase();
        const registeredSummary = registeredProjects.length > 0
          ? ` Registered projects: ${registeredProjects.map(({ name }) => name).join(', ')}${registered.length > registeredProjects.length ? ', …' : ''}.`
          : ' No projects are registered yet.';
        throw new HvError('NOT_FOUND', `Project "${requestedProject}" was not found in Hypervibe.`, {
          details: {
            requestedProject,
            repositoryProject,
            registeredProjects,
            registeredProjectCount: registered.length,
          },
          hint: repositoryMatches
            ? `The name matches the current repository, but it has not been initialized. Run hv_spec({}) (CLI: hypervibe spec) to inspect its bootstrap contract, then submit the initial spec.${registeredSummary}`
            : `Check the project name before creating anything.${repositoryProject ? ` The current repository suggests "${repositoryProject}", not "${requestedProject}".` : ''}${registeredSummary} Run hv_spec({}) (CLI: hypervibe spec) from the intended repository to see the selected project or fresh-project bootstrap contract.`,
          agentInstruction: {
            action: 'continue',
            message: 'Compare requestedProject with repositoryProject and registeredProjects. If the correction is unambiguous, retry once with the corrected project name. Otherwise ask the user; do not initialize the possibly misspelled name.',
          },
        });
      }

      const startDir = workspaceDirectories()[0];
      const remoteUrl = startDir ? detectGitRemoteUrl(startDir) : null;
      const sharing = remoteUrl && startDir ? projectsForRemote(remoteUrl, startDir).ambiguous : [];
      if (sharing.length > 0) {
        throw new HvError('AMBIGUOUS_PROJECT', `${sharing.length} Hypervibe projects are recorded for this repository.`, {
          hint: `Pass project explicitly: ${sharing.map(({ name }) => name).join(', ')}.`,
          details: { projects: sharing.map((p) => ({ id: p.id, name: p.name })) },
        });
      }
      if (remoteUrl) {
        throw new HvError('NOT_FOUND', `No Hypervibe project is initialized for git remote "${remoteUrl}".`, {
          hint: 'Call hv_spec from this repository. A fresh-repository read returns the initialization contract, then hv_spec with spec input creates the project.',
        });
      }

      const all = repos.projects.findAll();
      if (all.length === 0) {
        throw new HvError('NOT_FOUND', 'No projects found.', {
          hint: 'Call hv_spec from a git repository to begin initialization, or inspect existing provider infrastructure with hv_inspect and adopt it with hv_import.',
        });
      }
      throw new HvError('AMBIGUOUS_PROJECT', 'Could not resolve a project from this directory.', {
        hint: 'Pass project explicitly.',
        details: { projects: all.map((p) => ({ id: p.id, name: p.name })) },
      });
    },
    resolveEnvironmentOrThrow(project, envName) {
      const spec = !envName?.trim() && new SpecStore().preview(project);
      const existing = repos.environments.findByProjectId(project.id).map(e => e.name);
      const name = envName?.trim() || (spec && commandEnvironment(spec)) || (existing.length === 1 && existing[0]);
      if (!name) throw new HvError('VALIDATION', 'Select the environment for this project.', { details: { available: existing } });
      const environment = repos.environments.findByProjectAndName(project.id, name);
      if (environment) return environment;

      throw new HvError('NOT_FOUND', `Environment "${name}" not found in project "${project.name}".`, {
        hint: existing.length
          ? `Available environments: ${existing.join(', ')}.`
          : 'No environments exist yet — define one in the spec and run hv_apply.',
      });
    },
  };
}

/** Compatibility names while command modules move out of src/tools. */
export type ToolContext = CommandContext;
export const createToolContext = createCommandContext;
