import { lstatSync } from 'node:fs';
import { releaseWorkflowPath } from './infrastructure-engine-ci.js';
import { isDeepStrictEqual } from 'node:util';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import { ProjectSpecRepository } from '../adapters/db/repositories/spec.repository.js';
import type { Project } from '../domain/entities/project.entity.js';
import { environmentKey, environmentName } from '../domain/spec/environment-names.js';
import { readRepoSpecFile, writeSpecDocument } from '../domain/spec/repo-spec-file.js';
import { readRepoBindingsFile } from '../domain/spec/repo-bindings-file.js';
import { projectSpecSchema } from '../domain/spec/spec.schema.js';
import { stripRetiredSpecFields } from '../domain/spec/retired-spec-fields.js';
import { HvError } from './results.js';
import type { CommandContext } from './context.js';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The final Google cleanup keeps project/region identifiers and an empty workload map for history.
 * Anything else may still own a resource (e.g. DNS, a backup or shared state). Fail closed. */
function retiredGoogleBindings(bindings: Record<string, unknown>): boolean {
  const marker = record(bindings.gcp);
  const empty = (value: unknown) => value === undefined || !!record(value) && !Object.keys(record(value)!).length;
  return !!marker && Object.keys(marker).length === 1 && typeof marker.tornDownAt === 'string'
    && Number.isFinite(Date.parse(marker.tornDownAt))
    && (!bindings.provider || bindings.provider === 'cloudrun') && empty(bindings.services) && empty(bindings.engine)
    && Object.keys(bindings).every(field => ['gcp', 'provider', 'projectId', 'environmentId', 'region', 'services', 'engine'].includes(field));
}

export function requireVacantName(ctx: CommandContext, project: Project | null, name: string, bindings?: Record<string, unknown>): void {
  const existing = project && ctx.repos.environments.findByProjectAndName(project.id, name);
  if ((existing && (!retiredGoogleBindings(existing.platformBindings) || ctx.repos.components.findByEnvironmentId(existing.id).length))
    || (bindings && !retiredGoogleBindings(bindings))) {
    throw new HvError('VALIDATION', `The name "${name}" is occupied or still holds resource bindings. Finish its reviewed retirement or choose another name.`);
  }
}

export function renameEnvironment(ctx: CommandContext, project: Project, from: string, to: string) {
  const journal = new ProjectSpecRepository();
  return journal.withWriteTransaction(() => {
    const file = readRepoSpecFile();
    if (file && file.spec.project !== project.name) throw new HvError('VALIDATION', 'Open the checkout for the selected project before renaming its environment.');
    if (!file && project.gitRemoteUrl) throw new HvError('VALIDATION', 'Open the project checkout containing .hypervibe/spec.json so the rename can be shared.');
    const latest = journal.findLatest(project.id);
    const raw = record(file?.document ?? latest?.document);
    if (!raw) throw new HvError('NOT_FOUND', 'Save this project’s desired state before renaming an environment.');
    const spec = projectSpecSchema.parse(stripRetiredSpecFields(raw).document);
    if (file && latest && !isDeepStrictEqual(record(latest.document)?.environmentNames, spec.environmentNames)) {
      throw new HvError('VALIDATION', 'This checkout and the recorded revision use different environment names. Review the current checkout with hv_spec before renaming.');
    }
    const key = environmentKey(spec.environmentNames, from);
    if (!Object.hasOwn(spec.environments, key)) throw new HvError('NOT_FOUND', `The project has no environment named "${from}".`);
    const current = environmentName(spec.environmentNames, key);
    if (current !== from && current !== to) throw new HvError('VALIDATION', `That environment is now named "${current}". Read hv_spec and use its current name.`);
    const occupied = () => new HvError('VALIDATION', `The name "${to}" is occupied or still holds resource bindings. Finish its reviewed retirement or choose another name.`);
    if (to !== key && (Object.hasOwn(spec.environments, to) || (current !== to && Object.values(spec.environmentNames ?? {}).includes(to)))) throw occupied();
    if (to !== key) {
      const exported = file ? readRepoBindingsFile(project.name, file.root)?.document.environments[to]?.platformBindings : undefined;
      requireVacantName(ctx, project, to, exported);
      if (file && lstatSync(releaseWorkflowPath(file.root, to), { throwIfNoEntry: false })) {
        throw new HvError('VALIDATION', `A release workflow still uses "${to}". Finish retiring that workflow in the project repository or choose another name.`);
      }
    }
    if (current === to) return { environment: to, environmentKey: key, revision: latest?.revision ?? 0, changed: false };
    if (getDb().prepare("SELECT 1 FROM runs WHERE project_id = ? AND type = 'apply' AND status = 'running' LIMIT 1").get(project.id)) {
      throw new HvError('VALIDATION', 'An infrastructure apply is in progress for this project. Wait for its result before renaming.');
    }
    const names = { ...spec.environmentNames, [key]: to };
    if (to === key) delete names[key];
    const document = { ...raw, environmentNames: Object.keys(names).length ? names : undefined };
    const saved = projectSpecSchema.parse(stripRetiredSpecFields(document).document);
    if (file) {
      if (!isDeepStrictEqual(readRepoSpecFile(file.root)?.document, raw)) throw new HvError('VALIDATION', 'The checkout settings changed. Read hv_spec and retry the rename.');
      writeSpecDocument(file.path, document);
    }
    const row = journal.insert(project.id, (latest?.revision ?? 0) + 1, saved);
    return { environment: to, environmentKey: key, revision: row.revision, changed: true };
  });
}
