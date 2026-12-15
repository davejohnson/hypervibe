import { commandEnvironment } from './command-environment.js';
import path from 'node:path';
import { currentWorkspaceDirectories } from '../lib/workspace-context.js';
import { readPublishedSetup, readSpecAtCommit, verifyProductionCheckout } from './production-git.js';
import { detectGitRemoteUrl, repositoryIdentity } from '../lib/git-remote.js';
import { productionSource, productionSourceSchema, type ProductionSource } from '../lib/production-source.js';
import { findRepoRoot, readRepoSpecFile, repoSpecEnabled } from '../domain/spec/repo-spec-file.js';
import { requiresPublishedSource } from '../domain/spec/production-environment.js';
import { ProjectSpecRepository } from '../adapters/db/repositories/spec.repository.js';
import { projectSpecSchema, type ProjectSpec } from '../domain/spec/spec.schema.js';
import { stripRetiredSpecFields } from '../domain/spec/retired-spec-fields.js';
import type { CommandContext } from './context.js';
import { environmentBindingsUnchanged, matchesLocalBindingExport, matchesLocalHandoffDnsExport, matchesLocalReleaseExport, publicPlatformBindings } from '../domain/spec/repo-bindings-file.js';
import { handoffReviewSchema, type HandoffReview } from '../domain/plan/domain-handoff.js';
import type { Project } from '../domain/entities/project.entity.js';
import { HvError } from './results.js';
import { isDeepStrictEqual } from 'node:util';

type Input = Record<string, unknown>;
function production(name: unknown, spec?: ProjectSpec): name is string {
  return typeof name === 'string' && (!spec || !!spec.environments[name] && requiresPublishedSource(spec.environments[name].production));
}

function checkHandoffDnsExport(ctx: CommandContext, root: string, project: Project, spec: ProjectSpec,
  targetName: string, reviewed?: HandoffReview): ((commit: string) => boolean) | undefined {
  const intent = spec.environments[targetName]?.edgeDomain;
  if (!intent) return undefined;
  const source = ctx.repos.environments.findByProjectAndName(project.id, intent.fromEnvironment);
  const target = ctx.repos.environments.findByProjectAndName(project.id, targetName);
  const parsed = handoffReviewSchema.safeParse(source?.platformBindings.domainHandoffRoute);
  if (!source || !target || !parsed.success) return undefined;
  const receipt = parsed.data;
  if (receipt.projectId !== project.id || receipt.sourceId !== source.id || receipt.sourceEnvironment !== source.name
    || receipt.targetId !== target.id || receipt.targetEnvironment !== target.name || receipt.hostname !== intent.hostname || receipt.targetService !== intent.service
    || !isDeepStrictEqual(receipt, target.platformBindings.domainHandoffIncoming) || reviewed && !isDeepStrictEqual(receipt, reviewed)) return undefined;
  return commit => matchesLocalHandoffDnsExport(root, project.name, source, commit,
    publicPlatformBindings(source, spec.environments[source.name]?.backups, () => ctx.repos.components.findByEnvironmentId(source.id)));
}

/**
 * A move records its pause on the environment it is moving, then where that environment's visitors go:
 * the environment being moved to, and nowhere else. Nothing else in the setup may differ from what is published.
 */
function onlyMoveDiffers(local: ProjectSpec | undefined, published: ProjectSpec | undefined, source: unknown, target: unknown): boolean {
  if (!local || !published || typeof source !== 'string' || !local.environments[source] || !published.environments[source]) return false;
  const sent = local.environments[source].domainTarget;
  if (sent && sent.environment !== target && !isDeepStrictEqual(sent, published.environments[source].domainTarget)) return false;
  const withoutMove = (spec: ProjectSpec) => ({ ...spec, environments: { ...spec.environments,
    [source]: { ...spec.environments[source], maintenance: undefined, domainTarget: undefined } } });
  return isDeepStrictEqual(withoutMove(local), withoutMove(published));
}

/** Teardown can proceed past unpublished edits to other environments when the target's own declaration and secrets still match origin. */
function teardownSpecUnchanged(local: ProjectSpec | undefined, published: ProjectSpec | undefined, environment: string): boolean {
  if (!local || !published || local.project !== published.project) return false;
  if (!isDeepStrictEqual(local.environments[environment], published.environments[environment])) return false;
  const secretsFor = (spec: ProjectSpec) => Object.fromEntries(
    Object.entries(spec.secrets)
      .filter(([, secret]) => secret.environments?.includes(environment))
      .map(([key, secret]) => [key, { ...secret, environments: undefined, ...('githubActions' in secret ? { githubActions: undefined } : {}) }]),
  );
  return isDeepStrictEqual(secretsFor(local), secretsFor(published));
}

function isSharedServerRemovalPlan(plan: Record<string, unknown> | undefined): boolean {
  if (plan?.scope !== 'infrastructure-engine' || (plan.engine as { serverRemoval?: unknown } | undefined)?.serverRemoval !== true) return false;
  const actions = plan.actions;
  if (!Array.isArray(actions) || actions.length !== 1) return false;
  const metadata = (actions[0] as { metadata?: { operation?: unknown; step?: unknown } } | undefined)?.metadata;
  return metadata?.operation === 'gcpSharedDatabase' && (metadata.step === 'unprotect-server' || metadata.step === 'remove-server');
}

function targetEnvironments(command: string, input: Input, spec?: ProjectSpec): unknown[] {
  const envs = Object.entries(spec?.environments ?? {});
  if (command === 'hv_ci_trigger') {
    const definition = path.posix.basename(String(input.definition ?? input.workflow ?? ''));
    const inputs = input.inputs as Record<string, string> | undefined;
    const configured = envs.filter(([name, env]) =>
      definition === `hypervibe-release-${name}.yml` ||
      definition === `deploy-${env.hosting.provider}-${name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}.yml`
    ).map(([name]) => name);
    // An older checkout may predate the environment named in today's published workflow.
    const generated = /^(?:hypervibe-release-|deploy-[a-z0-9]+-)(.+)\.yml$/.exec(definition)?.[1];
    return [inputs?.environment, ...(configured.length ? configured : [generated])];
  }
  if (command === 'hv_migrate') return [input.from, input.to];
  if (command === 'hv_plan' && input.scope === 'shared-database' && !input.env) return envs.map(([name]) => name);
  if (command === 'hv_plan' && input.scope === 'domain-handoff') {
    const name = spec ? commandEnvironment(spec, typeof input.env === 'string' ? input.env : undefined, 'domain-handoff') : undefined;
    return [name, name && spec?.environments[name]?.edgeDomain?.fromEnvironment];
  }
  const requested = typeof input.env === 'string' ? input.env.trim() : undefined;
  if (spec && ['hv_launch', 'hv_deploy', 'hv_rollback'].includes(command)) return [commandEnvironment(spec, requested)];
  if (command === 'hv_plan' && spec) return [commandEnvironment(spec, requested, String(input.scope))];
  return [requested];
}

// Inspect only commands that consume checkout inputs for a production operation.
// Looking at status, editing desired state or preparing a feature branch needs no network.
const sourceCommands = new Set(['hv_plan', 'hv_apply', 'hv_deploy', 'hv_launch', 'hv_migrate', 'hv_ci_trigger', 'hv_secrets', 'hv_rollback']);
export async function checkedProductionSource(ctx: CommandContext, command: string, input: Input,
  { resolveDefinition, relatedEnvironments = [] }: {
    resolveDefinition?: () => Promise<string | undefined>;
    relatedEnvironments?: readonly string[];
  } = {}): Promise<ProductionSource | null | undefined> {
  if (!sourceCommands.has(command) || input.scope === 'spend'
    || (command === 'hv_plan' && input.scope === 'shared-database' && input.intent === 'remove')
    || (command === 'hv_migrate' && (input.verifyOnly || input.retirementStatus || input.inspectSource))
    || (command === 'hv_rollback' && input.action === 'preview')
    || (command === 'hv_secrets' && input.action !== 'collect')) return;
  const saved = typeof input.planId === 'string' ? ctx.repos.runs.findById(input.planId) : null;
  const plan = saved?.plan as Record<string, unknown> | undefined;
  if (['spend', 'migration-source-version'].includes(String(plan?.scope))
    || (command === 'hv_apply' && isSharedServerRemovalPlan(plan))) return;
  const isTeardown = (command === 'hv_plan' && input.scope === 'teardown')
    || (command === 'hv_apply' && plan?.scope === 'infrastructure-engine' && (plan.engine as { teardown?: unknown } | undefined)?.teardown === true);
  const dnsSource = (plan?.dns as { source?: { kind?: unknown; review?: unknown } } | undefined)?.source;
  const handoff = command === 'hv_apply' ? handoffReviewSchema.safeParse(plan?.scope === 'domain-handoff' ? plan.handoff
    : plan?.scope === 'dns-engine' && dnsSource?.kind === 'domain-handoff' ? dnsSource.review : undefined).data : undefined;
  const reviewed = plan?.productionSource == null ? undefined : productionSourceSchema.parse(plan.productionSource);
  const project = saved ? ctx.repos.projects.findById(saved.projectId) : typeof input.project === 'string'
    ? ctx.repos.projects.findById(input.project) ?? ctx.repos.projects.findByName(input.project) : null;
  const projectName = project?.name ?? input.project;
  const expectedRepository = repositoryIdentity(project?.gitRemoteUrl) ?? reviewed?.repository;
  const savedEnvironment = saved && ctx.repos.environments.findById(saved.environmentId)?.name;
  const locked = Array.isArray(plan?.lockEnvironmentIds) ? plan.lockEnvironmentIds.map(id =>
    typeof id === 'string' ? ctx.repos.environments.findById(id)?.name : undefined) : [];
  const savedTargets = [reviewed?.environment, savedEnvironment, plan?.environmentName, ...relatedEnvironments, ...locked];
  // The planner supplies the database host. Apply must recover the same relationship from the reviewed plan.
  const host = command === 'hv_plan' && relatedEnvironments.length === 1 ? relatedEnvironments[0]
    : command === 'hv_apply' && plan?.scope === 'infrastructure-engine' && savedEnvironment === plan.environmentName
      && locked.length === 1 && locked[0] === reviewed?.environment ? reviewed?.environment : undefined;
  const consumerName = command === 'hv_apply' ? savedEnvironment : input.env;
  const knownTargets = [...savedTargets, input.env, input.from, input.to];
  const crossEnvironment = ['credentials', 'domain-handoff', 'shared-database'].includes(String(input.scope));

  const roots = new Set((currentWorkspaceDirectories() ?? [process.cwd()]).map(dir => findRepoRoot(dir)));
  const stored = project ? projectSpecSchema.safeParse(stripRetiredSpecFields(new ProjectSpecRepository().findLatest(project.id)?.document).document) : undefined;
  const recorded = stored?.success ? stored.data : undefined;
  let verified;
  for (const root of roots) {
    if (!root) continue;
    const remote = detectGitRemoteUrl(root);
    const repository = repositoryIdentity(remote);
    const file = readRepoSpecFile(root);
    const matched = project ?? (!projectName && file ? ctx.repos.projects.findByName(file.spec.project) : null)
      ?? (!projectName && remote ? ctx.repos.projects.findByGitRemoteUrl(remote) : null);
    const identity = expectedRepository ?? repositoryIdentity(matched?.gitRemoteUrl);
    const matchesOrigin = !!repository && identity === repository;
    if (projectName && file?.spec.project !== projectName && !matchesOrigin) continue;
    if (!file && !matchesOrigin) continue;
    const name = matched?.name ?? file?.spec.project;
    if (!name) continue;
    const storedSpec = !file && matched ? projectSpecSchema.safeParse(stripRetiredSpecFields(new ProjectSpecRepository().findLatest(matched.id)?.document).document) : undefined;
    const spec = file?.spec ?? (storedSpec?.success ? storedSpec.data : undefined);
    let selection = input;
    if (resolveDefinition) {
      const definition = await resolveDefinition();
      if (!definition) throw new HvError('VALIDATION', 'Hypervibe could not identify this workflow. Select its path from CI status and retry.');
      selection = { ...input, definition };
    }
    const candidates = [...savedTargets, ...targetEnvironments(command, selection, spec)];
    const expected = identity ?? repositoryIdentity(spec?.gitRemoteUrl);
    if ((file && file.spec.project !== name) || (expected && repository !== expected)) {
      throw new HvError('VALIDATION', 'Open the repository recorded for this production project, then retry.');
    }
    // A teammate's old checkout cannot tell whether an environment now serves real users.
    const published = repository ? await readPublishedSetup(root) : undefined;
    if (published?.spec && published.spec.project !== name) throw new HvError('VALIDATION', 'The published setup belongs to a different project.');
    if (published?.spec) candidates.push(...targetEnvironments(command, selection, published.spec));
    const names = [...new Set(candidates.filter((target): target is string => {
      if (typeof target !== 'string') return false;
      const publishedEnv = published?.spec?.environments[target];
      const localEnv = spec?.environments[target];
      return target === reviewed?.environment || localEnv?.production === true
        || !!(publishedEnv ?? localEnv) && requiresPublishedSource((publishedEnv ?? localEnv)?.production);
    }).map(name => name.trim()))];
    if (!names.length) continue;
    if (saved && !reviewed) throw new HvError('VALIDATION', 'Preview production again to record the current published commit before applying.');
    const handoffTarget = command === 'hv_plan' && input.scope === 'domain-handoff' && spec
      ? commandEnvironment(spec, typeof input.env === 'string' ? input.env : undefined, 'domain-handoff') : handoff?.targetEnvironment;
    const localHandoffExport = matched && spec && handoffTarget ? checkHandoffDnsExport(ctx, root, matched, spec, handoffTarget, handoff) : undefined;
    // A staging step can export its own bindings between plans. Everything else must still match the host's release commit.
    const consumer = host && matched && typeof consumerName === 'string' && consumerName !== host
      && file?.spec.environments[consumerName]?.production === false
      && published?.spec?.environments[consumerName]?.production === false
      ? ctx.repos.environments.findByProjectAndName(matched.id, consumerName) : undefined;
    for (const environment of names) {
      const consumerExport = consumer && environment === host ? (commit: string) =>
        matchesLocalBindingExport(root, name, consumer, commit, publicPlatformBindings(consumer)) : undefined;
      const checkRelease = command === 'hv_rollback' && matched ? (commit: string) => {
        const env = ctx.repos.environments.findByProjectAndName(matched.id, environment);
        return !!env && matchesLocalReleaseExport(root, name, env, commit,
          publicPlatformBindings(env, spec?.environments[environment]?.backups, () => ctx.repos.components.findByEnvironmentId(env.id)));
      } : undefined;
      // A command wrote these files itself in two cases, and neither is a reason to stop it part way:
      // it was started by a command already admitted at this commit (a cutover planning its own pause),
      // or it is the move continuing, with its records and its pause not yet published.
      const admitted = productionSource.getStore();
      const ownWrites = (now: { repository: string; commit: string }) => admitted && admitted.repository === now.repository && admitted.commit === now.commit
        ? { bindings: true, spec: true }
        : command === 'hv_migrate' ? { bindings: true, spec: onlyMoveDiffers(file?.spec, published?.spec, input.from, input.to) } : {};
      const teardownTarget = isTeardown ? {
        specUnchanged: async (commit: string) => {
          const committed = commit === published?.defaultCommit ? published.spec : await readSpecAtCommit(root, commit);
          return teardownSpecUnchanged(file?.spec, committed, environment);
        },
        bindingsUnchanged: (commit: string) => environmentBindingsUnchanged(root, name, environment, commit),
      } : undefined;
      const source = await verifyProductionCheckout(root, name, environment, reviewed, {
        published, localBindingExport: checkRelease ?? localHandoffExport ?? consumerExport, ownWrites, teardownTarget,
        moveHint: command === 'hv_apply' || command === 'hv_launch',
      });
      if (verified && (source.repository !== verified.repository || source.commit !== verified.commit || source.branch !== verified.branch)) {
        throw new HvError('VALIDATION', 'These production targets use different sources. Select one production environment for this change.');
      }
      verified = source;
    }
  }
  if (!verified) {
    if (reviewed || (saved && plan?.productionSource === undefined && repoSpecEnabled() && expectedRepository && savedTargets.some(name => production(name, recorded)))) throw new HvError('VALIDATION', 'Open the project checkout and preview production at its published commit.');
    // Distinguish a new plan made from stored settings from a pre-upgrade plan of unknown origin.
    return command === 'hv_plan' && (knownTargets.some(name => production(name, recorded)) || crossEnvironment) ? null : undefined;
  }
  if (command === 'hv_ci_trigger') {
    const inputs = input.inputs as Record<string, string> | undefined;
    if ((input.ref && input.ref !== verified.branch && input.ref !== 'refs/heads/' + verified.branch)
      || [input.sha, inputs?.commit_sha].some(sha => sha && sha !== verified.commit)) {
      throw new HvError('VALIDATION', `Dispatch production at the published commit on ${verified.branch}.`);
    }
  }
  return verified;
}

export async function withProductionCheckout<T>(ctx: CommandContext, command: string, input: Input, execute: () => T | Promise<T>,
  relatedEnvironments?: readonly string[]): Promise<T> {
  const source = await checkedProductionSource(ctx, command, input, { relatedEnvironments });
  return source === undefined ? execute() : productionSource.run(source, execute);
}
