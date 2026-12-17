import { lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ProjectSpecRepository } from '../adapters/db/repositories/spec.repository.js';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import { engineStatePaths, fileDigest, privateEngineProjectPath } from '../adapters/engine/opentofu/workspace.js';
import { GitHubAdapter } from '../adapters/providers/github/github.adapter.js';
import { CloudRunCredentialsSchema } from '../adapters/providers/gcp/cloudrun.adapter.js';
import { withProjectState } from '../adapters/providers/project-engine-state.js';
import { findPinnedGcpConnection, gcpConnectionScope, gcpCredentialsMatchProject, gcpEnvironmentBindingConflict, recordedGcpProjectId } from '../domain/services/gcp-environment-target.js';
import { googleHostingRegion } from '../domain/services/scaling-availability.service.js';
import { gcpEnvironmentProject } from '../domain/spec/gcp-environment-defaults.js';
import { projectStateBindingSchema, storeIdentity } from '../domain/spec/project-engine-state.js';
import { publicPlatformBindings, readRepoBindingsFile } from '../domain/spec/repo-bindings-file.js';
import { readRepoSpecFile, writeSpecDocument } from '../domain/spec/repo-spec-file.js';
import { effectiveBranchCiAutoDeploy, projectSpecSchema } from '../domain/spec/spec.schema.js';
import { stripRetiredSpecFields } from '../domain/spec/retired-spec-fields.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { detectGitRemoteUrl, repositoryIdentity } from '../lib/git-remote.js';
import type { CommandContext } from './context.js';
import { projectGoogleLogin } from './project-login.js';
import { gcpCiReleaseScopes, gcpReleaseTrust, localReleaseTransfer } from './gcp-ci-release-scope.js';
import { gcpRuntimeBinding } from './gcp-environment-runtime.js';
import { boundWorkloads, gcpEnvironmentState } from './infrastructure-engine.js';
import { openTofuEngine } from './engine-shared.js';
import { releaseAddress, retainedReleaseIdentities } from './gcp-release-identities.js';
import { commandSuccess, HvError } from './results.js';
import { requireVerifiedConnection } from './spec-connections.js';

function refuse(message: string): never {
  throw new HvError('VALIDATION', message);
}

const slug = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/;
function githubSlug(remote?: string | null) {
  const path = remote?.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+)$/i)?.[1]?.replace(/\.git$/i, '');
  if (!path || !slug.test(path) || /\/\.{1,2}$/.test(path)) refuse('Use a GitHub origin with an owner and repository name and no embedded credentials.');
  return path;
}

function localTransfer(ctx: CommandContext, name: string, from: string) {
  const file = readRepoSpecFile();
  if (!file || file.spec.project !== name) refuse('Open the checkout containing the selected project’s settings.');
  const origin = detectGitRemoteUrl(file.root);
  const to = githubSlug(origin);
  if (!origin || !slug.test(from) || /\/\.{1,2}$/.test(from) || from.toLowerCase() === to.toLowerCase())
    refuse('Give the previous GitHub owner/name and open the checkout with its new GitHub origin.');
  const saved = ctx.repos.projects.findByName(name);
  const previous = from.toLowerCase();
  const declared = file.spec.gitRemoteUrl ? githubSlug(file.spec.gitRemoteUrl).toLowerCase() : saved && file.spec.github?.repository?.toLowerCase();
  if (!declared || ![previous, to.toLowerCase()].includes(declared) || file.spec.github?.repository && file.spec.github.repository.toLowerCase() !== declared
    || saved && githubSlug(saved.gitRemoteUrl) !== from || !saved && declared !== to.toLowerCase())
    refuse('The previous repository does not match this computer’s project and the published settings.');
  if (ctx.repos.projects.findAll().some(p => p.id !== saved?.id && [repositoryIdentity(origin), 'github.com/' + previous].includes(repositoryIdentity(p.gitRemoteUrl))))
    refuse('Another project uses one of these repositories. Its connections cannot be moved.');
  const exported = readRepoBindingsFile(name, file.root);
  if (!exported || !lstatSync(dirname(file.path)).isDirectory() || ![file.path, exported.path].every(path => lstatSync(path).isFile()))
    refuse('The checkout needs regular project settings and bindings files.');
  const locals = saved ? ctx.repos.environments.findByProjectId(saved.id) : [];
  const entries = Object.entries(exported.document.environments);
  const privateState = entries.every(([, entry]) => entry.platformBindings.projectState === undefined);
  if (!privateState && [...locals, ...Object.values(exported.document.environments)]
    .some(({ platformBindings }) => platformBindings.provider === 'cloudrun' && platformBindings.projectState === undefined))
    refuse('This project has both private and shared Google records. Moving only some environments would interrupt releases.');
  const privateFiles: string[] = [];
  const stores = entries.flatMap(([environment, { platformBindings }]) => {
    if (!privateState && platformBindings.projectState === undefined) return [];
    const state = privateState ? undefined : projectStateBindingSchema.parse(platformBindings.projectState);
    const local = locals.find(e => e.name === environment);
    const desired = file.spec.environments[environment];
    const declaredProject = gcpEnvironmentProject(file.spec, environment, key => exported.document.environments[key]?.platformBindings);
    const bucket = state?.store;
    if (bucket && bucket.provider !== 'gcp') refuse('The deployment record is for a different cloud.');
    if (state && (state.repository !== previous || state.stage !== 'active' ||
      saved && (state.project !== saved.id || state.environment !== local?.id)))
      refuse('Each shared Google Cloud store must match the previous repository and the recorded environment.');
    const googleProject = bucket?.project ?? recordedGcpProjectId(platformBindings);
    if (!googleProject || desired?.hosting.provider !== 'cloudrun' ||
      (desired.hosting.managementState === 'project') !== Boolean(state) ||
      declaredProject && declaredProject !== googleProject ||
      saved && (!local || !isDeepStrictEqual(publicPlatformBindings(local), platformBindings)))
      refuse('The Google project must match the published settings and the recorded environment on this computer.');
    const region = googleHostingRegion(desired);
    if (bucket && bucket.region !== region || gcpEnvironmentBindingConflict(platformBindings, googleProject, region))
      refuse('The Google project or region differs from the recorded deployment.');
    if (state && !saved && ctx.repos.environments.findById(state.environment)) refuse('A shared environment already belongs to another project.');
    if (!state) {
      if (!local || local.platformBindings.projectState !== undefined || platformBindings.region !== region ||
        desired.deploy?.strategy !== 'branch' || local.platformBindings.gcpRuntime !== undefined ||
        !z.object({ kind: z.literal('opentofu'), ci: z.object({ repository: z.literal(from) }) }).safeParse(platformBindings.engine).success)
        refuse('This move requires the original local Google deployment and its GitHub release record on this computer.');
      const paths = engineStatePaths(gcpEnvironmentState(local));
      for (const path of [paths.statePath, paths.passphraseFile]) {
        const record = lstatSync(path, { throwIfNoEntry: false });
        if (!record?.isFile() || !record.size) refuse('The private Google deployment record or its key is missing from this computer.');
        privateFiles.push(fileDigest(path));
      }
    }
    const connection = declaredProject
      ? findPinnedGcpConnection(ctx.repos.connections, ctx.secretStore, ['cloudrun'], saved?.gitRemoteUrl ?? origin, declaredProject)
      : ctx.repos.connections.findByProviderAndScope('cloudrun', saved ? from : to);
    if (!state && !connection) refuse('The local deployment needs a verified Cloud Run connection for its Google project.');
    if (connection) {
      const key = CloudRunCredentialsSchema.safeParse(ctx.secretStore.decryptObject(connection.credentialsEncrypted));
      if (connection.status !== 'verified' || !key.success || !gcpCredentialsMatchProject(key.data, googleProject, { allowLegacyKey: !declaredProject }))
        refuse('The saved Cloud Run account does not match the recorded Google project.');
    }
    if (state) {
      try {
        withProjectState({ env: {}, redact: [] }, local ?? { id: state.environment, projectId: state.project, platformBindings },
          from, { provider: 'gcp', project: googleProject, region }, name);
      } catch { refuse('The recorded state bucket does not belong to this repository and Google project.'); }
    }
    return [{ environment, local, state, platformBindings, googleProject, region, desired }];
  });
  const id = privateState ? saved?.id : stores[0]?.state?.project;
  if (!id || !stores.length || privateState && stores.length !== locals.length ||
    stores.some(item => item.state && item.state.project !== id) ||
    new Set(stores.map(item => item.state?.environment ?? item.local?.id)).size !== stores.length
    || locals.some(e => e.platformBindings.projectState !== undefined && !stores.some(item => item.local === e)))
    refuse('This move needs matching Google deployment records for every environment in the project.');
  if (!saved && (ctx.repos.projects.findById(id) || privateEngineProjectPath('gcp', id)))
    refuse('Recover the existing local project before connecting these stores.');
  if (getDb().prepare("SELECT 1 FROM runs WHERE project_id = ? AND status = 'running' LIMIT 1").get(id))
    refuse('Wait for the running project operation to finish before moving the repository.');
  const googleProjects = [...new Set(stores.map(item => item.googleProject))].sort();
  const scopes = (repo: string) => [repo, ...googleProjects.map(project => gcpConnectionScope(repo, project))];
  const old = scopes(from);
  const next = scopes(to);
  const all = ctx.repos.connections.findAll();
  // An existing destination key would take precedence even if the previous
  // installation used a repository default or the project's portable operator.
  const destination = all.filter(connection => next.some(scope => connection.scope?.toLowerCase() === scope.toLowerCase()));
  if (saved && destination.length) refuse('There is already a connection at the new scope. Hypervibe will not overwrite it.');
  const moves = all.flatMap(connection => {
    if (!connection.scope) return [];
    const index = old.indexOf(connection.scope);
    if (index < 0) return [];
    if (!saved || connection.status === 'pending') refuse('The previous repository has connections that cannot be moved on this computer.');
    const scope = next[index];
    if (!scope) refuse('The destination of a connection could not be confirmed.');
    return [{ connection, scope }];
  });
  const github = requireVerifiedConnection(ctx, 'github', name, saved ? from : to);
  const latest = new ProjectSpecRepository().findLatest(id);
  const files = { spec: readFileSync(file.path, 'utf8'), bindings: readFileSync(exported.path, 'utf8') };
  const googleLogin = projectGoogleLogin(ctx, saved);
  const fingerprint = canonicalJsonSha256({ from, file, origin, files, exported, saved, locals, latest, moves, destination, github, googleLogin, privateFiles });
  return { file, files, from, to, id, origin, saved, github, googleLogin, stores, googleProjects, moves, latest, fingerprint, edit: declared === previous };
}

type Local = ReturnType<typeof localTransfer>;

// Two names resolving to one ID today do not prove continuity if GitHub recycled
// the old name. Existing access can move only with a pre-transfer deployment receipt.
function verifyReleaseHistory(ctx: CommandContext, local: Local, repositoryId: number) {
  const project = local.saved;
  if (!project) return;
  let verified = false;
  for (const { local: env, googleProject, region, desired, environment } of local.stores) {
    if (!env) continue;
    const engine = z.object({ ci: z.object({ repository: z.string(), trust: z.string() }).optional() }).safeParse(env.platformBindings.engine ?? {});
    if (!engine.success) refuse('The recorded Google release identity could not be verified.');
    const ci = engine.data.ci;
    if (!ci) continue;
    const scoped = gcpRuntimeBinding(env, googleProject)?.ci ? { environmentId: env.id, region } : undefined;
    const releases = scoped ? [{ environmentName: environment, branch: desired.deploy?.branch ?? 'main',
      autoDeploy: effectiveBranchCiAutoDeploy(desired.deploy?.autoDeploy, desired.production) }]
      : gcpCiReleaseScopes(ctx, project, local.file.spec, local.from, environment, googleProject);
    if (ci.repository !== local.from || ci.trust !== gcpReleaseTrust(String(repositoryId), local.from, releases, scoped))
      refuse('GitHub’s repository ID or the deployment settings do not match the previous Google release record.');
    verified = true;
  }
  if (!verified) refuse('A recorded Google release is required to verify the previous GitHub repository ID.');
}

const workloadIdentity = z.object({ resourceUid: z.string().min(1), environmentLabel: z.string().optional(),
  releaseIdentityUnknown: z.never().optional() });

async function verifyPrivateDeployments(local: Local) {
  if (!local.stores.some(item => !item.state)) return;
  const engine = await openTofuEngine();
  if ('blocked' in engine) refuse(engine.blocked);
  for (const { local: env, googleProject, region, desired, state } of local.stores) {
    if (state || !env) continue;
    const retained = await retainedReleaseIdentities(engine, { state: gcpEnvironmentState(env),
      gcpProjectId: googleProject, auth: { env: {}, redact: [] } });
    const bindings = z.object({ services: z.record(z.string(), workloadIdentity),
      engine: z.object({ releaseJob: z.string().optional(), releaseJobIdentity: workloadIdentity.optional() }),
    }).parse(env.platformBindings);
    const environmentLabel = env.id.toLowerCase();
    function matches(address: string, path: string, binding?: z.infer<typeof workloadIdentity>) {
      const owned = retained?.get(address);
      if (!binding || owned?.id !== `projects/${googleProject}/locations/${region}/${path}`
        || owned.identity.resourceUid !== binding.resourceUid) return false;
      // Older state predates billing labels. The original UID still has to match.
      return [owned.identity.environmentLabel, binding.environmentLabel].every(label => label === undefined || label === environmentLabel);
    }
    const workloads = boundWorkloads(env);
    const { releaseJob, releaseJobIdentity } = bindings.engine;
    if (!workloads.length || workloads.length !== Object.keys(desired.services).length ||
      workloads.some(({ name, kind, resource }) => !desired.services[name] ||
        !matches(releaseAddress(kind, name), kind + '/' + resource, bindings.services[name])) ||
      releaseJob && !matches(releaseAddress('jobs', 'release-command', true), 'jobs/' + releaseJob, releaseJobIdentity))
      refuse('The private deployment record could not verify the Google workloads for ' + env.name + '.');
  }
}

async function verify(ctx: CommandContext, local: Local) {
  const github = new GitHubAdapter();
  github.connect(ctx.secretStore.decryptObject(local.github.credentialsEncrypted));
  const [before, oldRepo] = local.from.split('/');
  const [owner, repo] = local.to.split('/');
  try {
    const original = await github.getRepository(before, oldRepo);
    if (original.full_name !== local.to || !original.id || !Number.isSafeInteger(original.id) || original.id < 1)
      refuse('GitHub did not redirect the previous name to this repository.');
    const current = await github.getRepository(owner, repo);
    if (current.full_name !== local.to || current.id !== original.id || current.permissions?.admin !== true)
      refuse('GitHub must confirm the same repository ID and administrator access at the new name.');
    const ref = await github.getRef(owner, repo, 'heads/' + current.default_branch);
    if (!current.default_branch || ref?.ref !== 'refs/heads/' + current.default_branch || ref.object.type !== 'commit'
      || !/^[0-9a-f]{40}$/.test(ref.object.sha)) refuse('GitHub could not confirm the default branch revision.');
    const commit = ref.object.sha;
    for (const [key, content] of Object.entries(local.files)) {
      if (await github.getFileContent(owner, repo, '.hypervibe/' + key + '.json', commit) !== content)
        refuse('The project files differ from GitHub’s default branch. Preserve local edits and open the published version for review.');
    }
    return { repositoryId: original.id, commit };
  } catch (error) {
    if (error instanceof HvError) throw error;
    throw new HvError('PROVIDER_ERROR', 'GitHub could not verify both repository names and the published project files. Check GitHub access before retrying.');
  }
}

export async function transferGitHubRepository(ctx: CommandContext, name: string, input: { from: string; confirm?: string }) {
  const local = localTransfer(ctx, name, input.from);
  await verifyPrivateDeployments(local);
  const proof = await verify(ctx, local);
  verifyReleaseHistory(ctx, local, proof.repositoryId);
  const { from, to, id, fingerprint, moves, googleProjects, edit, saved, origin, file, stores } = local;
  const confirmation = canonicalJsonSha256({ fingerprint, ...proof });
  const connections = moves.map(({ connection, scope }) => ({ provider: connection.provider, from: connection.scope, to: scope }));
  const summary = { project: name, from, to, ...proof, googleProjects, connections, updateSettings: edit };
  if (!input.confirm) return commandSuccess({ ...summary, changed: false, confirmation, googleLogin: local.googleLogin }, {
    agentInstruction: { action: 'ask_user', message: 'Show the verified GitHub move, settings edit, Google projects, project sign-in status and every local connection to move. Ask the owner before repeating githubTransfer with this confirmation in confirm. Cloud resources, keys and release access stay unchanged.' },
  });
  if (confirmation !== input.confirm) refuse('The reviewed move changed. Preview the transfer again.');
  const journal = new ProjectSpecRepository();
  return journal.withWriteTransaction(() => {
    if (localTransfer(ctx, name, input.from).fingerprint !== fingerprint) refuse('Local settings changed during verification. Preview the transfer again.');
    if (saved) ctx.repos.projects.update(id, { gitRemoteUrl: origin });
    else ctx.repos.projects.create({ name, gitRemoteUrl: origin, defaultPlatform: 'cloudrun' }, id);
    for (const { state, local: env, environment, platformBindings, googleProject, region } of stores) {
      if (!state) {
        if (!env || !ctx.repos.environments.replacePlatformBindingsIfUnchanged(env, {
          ...env.platformBindings, githubTransfer: localReleaseTransfer(env, from, to, proof.repositoryId),
        })) refuse('The environment changed during transfer.');
        continue;
      }
      const receipt = { repository: to, repositoryId: proof.repositoryId, store: storeIdentity(state) };
      const updated = { ...(env?.platformBindings ?? platformBindings), githubTransfer: receipt };
      if (env && !ctx.repos.environments.replacePlatformBindingsIfUnchanged(env, updated)) refuse('The environment changed during transfer.');
      const recorded = env ? { ...env, platformBindings: updated } : ctx.repos.environments.importRecorded({ name: environment, projectId: id, platformBindings: updated });
      withProjectState({ env: {}, redact: [] }, recorded, to, { provider: 'gcp', project: googleProject, region }, name);
    }
    for (const { connection, scope } of moves) ctx.repos.connections.moveScope(connection, scope);
    ctx.repos.audit.create({ action: 'project.github-transfer', resourceType: 'project', resourceId: id, details: summary });
    const raw = z.record(z.string(), z.unknown()).parse(file.document);
    const document = edit ? { ...raw, gitRemoteUrl: origin, ...(file.spec.github?.repository && {
      github: { ...z.record(z.string(), z.unknown()).parse(raw.github), repository: to },
    }) } : raw;
    const spec = projectSpecSchema.parse(stripRetiredSpecFields(document).document);
    journal.insert(id, (local.latest?.revision ?? 0) + 1, spec);
    if (edit) writeSpecDocument(file.path, document);
    return commandSuccess({ ...summary, changed: true }, {
      hint: 'Review the project settings change before publishing. For each Google project, run hv_launch with stopAfter="ci-workflow" for one branch environment. Approve the Google release rule separately. Previous releases keep their original repository.',
    });
  });
}
