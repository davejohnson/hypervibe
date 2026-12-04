import { isDeepStrictEqual } from 'node:util';
import { requireVacantName } from './environment-rename.js';
import { readRepoBindingsFile } from '../domain/spec/repo-bindings-file.js';
import { currentWorkspaceDirectories, primaryWorkspaceDirectory } from '../lib/workspace-context.js';
import { ProjectSpecRepository } from '../adapters/db/repositories/spec.repository.js';
import { readRepoSpecFile } from '../domain/spec/repo-spec-file.js';
import { environmentKey, environmentName, type EnvironmentNames } from '../domain/spec/environment-names.js';
import { projectSpecSchema } from '../domain/spec/spec.schema.js';
import type { CommandContext } from './context.js';
import { HvError, type CommandEnvelope } from './results.js';

/** A project has one name table. Resolve its scope without importing bindings, creating a local project or
 * advancing the spec journal; observe/preview commands have their own stricter acquisition boundaries. */
function commandNames(ctx: CommandContext, requested: string[], projectRef?: string, runId?: string): EnvironmentNames | undefined {
  const run = runId ? ctx.repos.runs.findById(runId) : null;
  const project = run ? ctx.repos.projects.findById(run.projectId) : ctx.resolveProject({ project: projectRef, readOnly: 'identity' });
  const roots = currentWorkspaceDirectories();
  const file = roots?.length === 0 ? undefined : readRepoSpecFile(primaryWorkspaceDirectory());
  const checkout = file && (project ? project.name === file.spec.project : (!projectRef || projectRef === file.spec.project)) ? file : undefined;
  const stored = project ? new ProjectSpecRepository().findLatest(project.id)?.document : undefined;
  const recorded = stored && typeof stored === 'object' && Object.hasOwn(stored, 'environmentNames')
    ? projectSpecSchema.parse(stored).environmentNames : undefined;
  if (checkout && stored && !isDeepStrictEqual(checkout.spec.environmentNames, recorded)) {
    throw new HvError('VALIDATION', 'This checkout and the recorded revision use different environment names. Read hv_spec in the intended checkout before selecting an environment.');
  }
  const names = checkout ? checkout.spec.environmentNames : recorded;
  if (names) {
    const bindings = checkout && readRepoBindingsFile(checkout.spec.project, checkout.root);
    for (const name of requested) {
      if (environmentKey(names, name) !== name) requireVacantName(ctx, project, name, bindings?.document.environments[name]?.platformBindings);
    }
  }
  return names;
}

function presentRow(value: unknown, names: EnvironmentNames) {
  if (!value || typeof value !== 'object') return value;
  const row = { ...value } as Record<string, unknown>;
  for (const key of ['env', 'environment', 'environmentName']) {
    if (typeof row[key] === 'string') row[key] = environmentName(names, row[key]);
  }
  return row;
}

export async function withEnvironmentNames(ctx: CommandContext, id: string, input: Record<string, unknown>,
  execute: (scoped: Record<string, unknown>) => Promise<CommandEnvelope>): Promise<CommandEnvelope> {
  const selectors = id === 'hv_migrate' ? ['from', 'to'] : ['env', 'environment'];
  if (!selectors.some(field => typeof input[field] === 'string') && !['hv_apply', 'hv_plan', 'hv_status', 'hv_launch', 'hv_deploy', 'hv_runs'].includes(id)) return execute(input);
  if (id === 'hv_runs' && !input.project && !input.runId) return execute(input);
  const run = input.planId ?? (id === 'hv_runs' ? input.runId : undefined);
  const requested = selectors.flatMap(field => typeof input[field] === 'string' ? [input[field].trim()] : []);
  const delivery = id === 'hv_plan' && input.scope === 'test-inbound-retirement' ? input.replacementDelivery : undefined;
  const replacement = delivery && typeof delivery === 'object' && 'environment' in delivery && typeof delivery.environment === 'string'
    ? delivery.environment.trim() : undefined;
  if (replacement) requested.push(replacement);
  const names = commandNames(ctx, requested, typeof input.project === 'string' ? input.project : undefined, typeof run === 'string' ? run : undefined);
  if (!names) return execute(input);
  const scoped = { ...input };
  if (replacement && delivery && typeof delivery === 'object') scoped.replacementDelivery = { ...delivery, environment: environmentKey(names, replacement) };
  for (const field of selectors) {
    if (typeof input[field] === 'string') scoped[field] = environmentKey(names, input[field].trim());
  }
  const result = await execute(scoped);
  if (!result.ok || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) return result;
  const data = presentRow(result.data, names) as Record<string, unknown>;
  if (id === 'hv_runs') {
    const runRow = (value: unknown) => {
      const row = presentRow(value, names);
      if (!value || typeof value !== 'object' || !('environment' in value) || typeof value.environment !== 'string') return row;
      const key = value.environment;
      if (Object.hasOwn(names, key)) return { ...row as object, environmentKey: key };
      if (Object.values(names).includes(key)) return { ...row as object, environmentKey: key, historicalEnvironment: true };
      return row;
    };
    if (Array.isArray(data.runs)) data.runs = data.runs.map(runRow);
    for (const field of ['run', 'latest']) if (data[field]) data[field] = runRow(data[field]);
  }
  return { ...result, data };
}
