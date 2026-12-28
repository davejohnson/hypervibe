import { isScalar, parseDocument } from 'yaml';
import { isDeepStrictEqual } from 'node:util';
import type { PlanFieldDiff } from '../plan/plan.types.js';
import { PINNED_ACTIONS } from './pinned-actions.js';

const sections: Record<string, string> = {on: 'event triggers', permissions: 'permissions', concurrency: 'concurrency', env: 'workflow environment', defaults: 'defaults', name: 'display name', 'run-name': 'run display name'};
const jobSections: Record<string, string> = {steps: 'job steps', permissions: 'job permissions', needs: 'job dependencies', if: 'job conditions', 'runs-on': 'runner selection', strategy: 'job strategy', environment: 'deployment environment', env: 'job environment', uses: 'reusable workflows', with: 'workflow inputs', secrets: 'secret references'};
const knownSections = new Set([...Object.values(sections), ...Object.values(jobSections), 'workflow settings', 'job membership', 'job settings']);

const actionNames: Record<string, string> = {
  codex: 'the OpenAI action', googleAuth: 'the Google authentication action', setupGcloud: 'the Google Cloud CLI setup action',
};
const actionPins = Object.entries(PINNED_ACTIONS).flatMap(([key, reference]) => {
  const [pinned, release] = reference.split(' # ');
  const [action, commit] = pinned.split('@');
  return [...new Set([release, release.split('.')[0]])].map(tag => ({
    action, release, before: action + '@' + tag, after: pinned, comment: `Pin ${action} from ${tag} to commit ${commit}`,
    display: `Pin ${actionNames[key] ?? action} to revision ${commit.slice(0, 7)} so this step keeps using it even if ${tag} changes.`,
  }));
});

// Match the entire generated install step. A command that merely mentions the package is not evidence of an install.
const runners = [
  { name: 'environment task runner', purpose: 'environment tasks', prefix: 'npm install --prefix "$RUNNER_TEMP/hypervibe-environment-task" --omit=dev --no-audit --no-fund @hypervibe/hypervibe@' },
  { name: 'release runner', purpose: 'releases', prefix: 'npm install --prefix "$RUNNER_TEMP/hypervibe-ci" --no-audit --no-fund @hypervibe/hypervibe@' },
  { name: 'runtime observer', purpose: 'runtime observation', prefix: 'npm install --prefix "$RUNNER_TEMP/hv-observer-cli" --registry=https://registry.npmjs.org --no-audit --no-fund @hypervibe/hypervibe@' },
];
const stableVersion = /^(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}$/;
const runnerChange = (runner: string, before: string, after: string) =>
  `Update the Hypervibe ${runner} (@hypervibe/hypervibe) from ${before} to ${after}`;

const headerChange = 'Update the generator header from hv_spec_set to hv_spec; behavior stays the same';
const uncomparable = 'Workflow contents change; syntax could not be compared';
const workflowChange = 'Workflow contents change';
const formattingChange = 'Only YAML comments or formatting change';
const otherFormatting = 'Also changes YAML comments or formatting';
const remainingUnknown = 'The remaining file contents could not be compared.';
const fileChange = 'Update file contents';
const unreadFile = 'Read the file before changing it';
const newFile = 'Create the declared file';
const removedFile = 'Remove the retired file';
const noChange = 'No change';
const unavailable = 'The saved plan has no comparison details for this file.';
const existingFileComments = new Set([headerChange, uncomparable, workflowChange, formattingChange, otherFormatting, remainingUnknown, fileChange, noChange]);
const maxWorkflowLength = 512_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stepDependency(step: unknown) {
  if (!isRecord(step)) return;
  if (typeof step.uses === 'string' && !Object.hasOwn(step, 'run')) {
    const pin = actionPins.find(pin => step.uses === pin.before || step.uses === pin.after);
    if (pin) return { name: pin.action, field: 'uses' as const, version: step.uses };
  }
  if (typeof step.run === 'string' && !Object.hasOwn(step, 'uses')) {
    const command = step.run.replace(/\n$/, '');
    const runner = runners.find(runner => command.startsWith(runner.prefix));
    if (!runner) return;
    const version = command.slice(runner.prefix.length);
    if (stableVersion.test(version)) return { name: runner.name, field: 'run' as const, version };
  }
}

function dependenciesByName(steps: unknown[]) {
  const dependencies = new Map<string, { index: number; field: 'uses' | 'run'; version: string }[]>();
  steps.forEach((step, index) => {
    const dependency = stepDependency(step);
    if (!dependency) return;
    const matches = dependencies.get(dependency.name) ?? [];
    matches.push({ ...dependency, index });
    dependencies.set(dependency.name, matches);
  });
  return dependencies;
}

interface DependencyEdit { job: string; field: 'run' | 'uses'; before: number; after: number }

/** Account for exact dependency edits, then compare all remaining step fields and ordering. */
function compareSteps(before: unknown, after: unknown, job: string, comments: Set<string>, edits: DependencyEdit[]): boolean {
  if (!Array.isArray(before) || !Array.isArray(after)) return false;
  const accounted = [...before];
  const desired = dependenciesByName(after);
  for (const [name, previous] of dependenciesByName(before)) {
    const next = desired.get(name);
    if (!next || next.length !== previous.length) continue;
    for (const [i, oldStep] of previous.entries()) {
      const newStep = next[i];
      // A single occurrence can be tracked through an insertion. Repeated dependencies need a stable position.
      if (oldStep.version === newStep.version || (previous.length > 1 && oldStep.index !== newStep.index)) continue;
      const comment = oldStep.field === 'uses'
        ? actionPins.find(pin => pin.before === oldStep.version && pin.after === newStep.version)?.comment
        : runnerChange(name, oldStep.version, newStep.version);
      if (!comment) continue;
      comments.add(comment);
      edits.push({ job, field: oldStep.field, before: oldStep.index, after: newStep.index });
      accounted[oldStep.index] = { ...before[oldStep.index], [oldStep.field]: after[newStep.index][oldStep.field] };
    }
  }
  return isDeepStrictEqual(accounted, after);
}

/** Keep the bytes outside the compared YAML scalars local. They can include arbitrary repository text. */
function outsideDependencyEdits(text: string, doc: ReturnType<typeof parseDocument>, edits: DependencyEdit[], side: 'before' | 'after') {
  const ranges: [number, number][] = [];
  for (const edit of edits) {
    const node = doc.getIn(['jobs', edit.job, 'steps', edit[side], edit.field], true);
    if (!isScalar(node) || !node.range) return;
    const [start, valueEnd, nodeEnd] = node.range;
    let end = valueEnd;
    const pin = edit.field === 'uses' && actionPins.find(pin => node.value === pin.after);
    if (pin) {
      const suffix = text.slice(valueEnd, nodeEnd);
      const releaseComment = ' # ' + pin.release;
      if (suffix.replace(/\r?\n$/, '') === releaseComment) end += releaseComment.length;
    }
    ranges.push([start, end]);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    parts.push(text.slice(cursor, start));
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts;
}

function describeWorkflow(before: string, after: string): string {
  // Never echo repository text, job IDs, commands or environment values.
  if (Math.max(before.length, after.length) > maxWorkflowLength) return workflowChange;
  try {
    const documents = [before, after].map(bytes => parseDocument(bytes, {uniqueKeys: true}));
    if (documents.some(doc => doc.errors.length || doc.warnings.length)) return uncomparable;
    const [left, right] = documents.map(doc => doc.toJS({maxAliasCount: 0}));
    if (!isRecord(left) || !isRecord(right)) return workflowChange;
    if (isDeepStrictEqual(left, right)) return formattingChange;
    const comments = new Set<string>();
    const edits: DependencyEdit[] = [];
    const changed = new Set<string>();
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (isDeepStrictEqual(left[key], right[key])) continue;
      if (key !== 'jobs') { changed.add(Object.hasOwn(sections, key) ? sections[key] : 'workflow settings'); continue; }
      const previous = left.jobs ?? {};
      const desired = right.jobs ?? {};
      if (!isRecord(previous) || !isRecord(desired)) { changed.add('job settings'); continue; }
      for (const id of new Set([...Object.keys(previous), ...Object.keys(desired)])) {
        if (!Object.hasOwn(previous, id) || !Object.hasOwn(desired, id)) { changed.add('job membership'); continue; }
        const oldJob = previous[id];
        const newJob = desired[id];
        if (isDeepStrictEqual(oldJob, newJob)) continue;
        if (!isRecord(oldJob) || !isRecord(newJob)) { changed.add('job settings'); continue; }
        for (const field of new Set([...Object.keys(oldJob), ...Object.keys(newJob)])) {
          if (isDeepStrictEqual(oldJob[field], newJob[field])) continue;
          if (field === 'steps' && compareSteps(oldJob.steps, newJob.steps, id, comments, edits)) continue;
          changed.add(Object.hasOwn(jobSections, field) ? jobSections[field] : 'job settings');
        }
      }
    }
    if (changed.size) comments.add((comments.size ? 'Also changes ' : 'Changes ') + [...changed].join(', '));
    else if (edits.length) {
      const oldText = outsideDependencyEdits(before, documents[0], edits, 'before');
      const newText = outsideDependencyEdits(after, documents[1], edits, 'after');
      if (!oldText || !newText) comments.add(remainingUnknown);
      else if (!isDeepStrictEqual(oldText, newText)) comments.add(otherFormatting);
    }
    return [...comments].join('\n') || workflowChange;
  } catch { return uncomparable; }
}

export function reviewGitHubFile(path: string, before: string | null | undefined, after: string | null): PlanFieldDiff {
  const field = 'file:' + path;
  if (before === undefined) return {field, from: 'unknown', to: unreadFile};
  if (before === after) return {field, from: before === null ? 'Absent' : 'Existing file', to: noChange};
  if (after === null) return {field, from: 'Managed file', to: removedFile};
  if (before === null) return {field, from: 'Absent', to: newFile};
  const oldHeader = before.split('\n', 1)[0];
  const newHeader = oldHeader.replace(/\bhv_spec_set\b/, 'hv_spec');
  const onlyHeader = /^# Managed by Hypervibe\. Change desired state with hv_spec_set\b/.test(oldHeader) && oldHeader !== newHeader
    && newHeader + before.slice(oldHeader.length) === after;
  const summary = onlyHeader ? headerChange
    : /^\.github\/workflows\/.+\.ya?ml$/.test(path) ? describeWorkflow(before, after) : fileChange;
  return {field, from: 'Existing file', to: summary};
}

export type GitHubFileChangeStatus = 'create' | 'remove' | 'noop' | 'unread' | 'update' | 'unavailable';

export interface GitHubFileReview {
  status: GitHubFileChangeStatus;
  formattingOnly?: boolean;
  changedSections: string[];
  pinsDependencies: boolean;
  updatesHypervibeHelper: boolean;
  comments: string[];
}

interface ParsedFileComment {
  display: string;
  formattingOnly?: boolean;
  sections?: string[];
  pinsDependency?: boolean;
  updatesHelper?: boolean;
}

function parseFileComment(comment: string): ParsedFileComment | undefined {
  if (existingFileComments.has(comment)) {
    return { display: comment, ...(comment === formattingChange ? { formattingOnly: true } : {}) };
  }
  const pin = actionPins.find(entry => entry.comment === comment);
  if (pin) return { display: pin.display, pinsDependency: true };
  const sectionPrefix = ['Changes ', 'Also changes '].find(prefix => comment.startsWith(prefix));
  if (sectionPrefix) {
    const list = comment.slice(sectionPrefix.length).split(', ');
    if (list.every(section => knownSections.has(section))) return { display: comment, sections: list };
  }
  const versions = / from ([0-9.]{5,14}) to ([0-9.]{5,14})$/.exec(comment);
  if (!versions) return;
  const [, before, after] = versions;
  if (before === after || !stableVersion.test(before) || !stableVersion.test(after)) return;
  const runner = runners.find(entry => comment === runnerChange(entry.name, before, after));
  if (runner) return { display: `Update the Hypervibe helper for ${runner.purpose} from ${before} to ${after}.`, updatesHelper: true };
}

function emptyFileReview(status: GitHubFileChangeStatus, comments: string[]): GitHubFileReview {
  return { status, changedSections: [], pinsDependencies: false, updatesHypervibeHelper: false, comments };
}

/** Stored plans are also untrusted: only display the vocabulary and exact public dependencies this version recognizes. */
export function reviewGitHubFileDetails(diff: unknown): GitHubFileReview | undefined {
  if (!isRecord(diff) || typeof diff.field !== 'string' || !diff.field.startsWith('file:')) return undefined;
  if (diff.from === 'unknown') return emptyFileReview('unread', [unreadFile]);
  if (diff.from === 'Absent' && diff.to === newFile) return emptyFileReview('create', [newFile]);
  if (diff.from === 'Absent' && diff.to === noChange) return emptyFileReview('noop', [noChange]);
  if (diff.from === 'Managed file' && diff.to === removedFile) return emptyFileReview('remove', [removedFile]);
  if (diff.from !== 'Existing file' || typeof diff.to !== 'string' || diff.to.length > maxWorkflowLength) {
    return emptyFileReview('unavailable', [unavailable]);
  }
  const parsed = diff.to.split('\n').map(parseFileComment);
  if (!parsed.every((entry): entry is ParsedFileComment => entry !== undefined)) {
    return emptyFileReview('unavailable', [unavailable]);
  }
  const comments = parsed.map(entry => entry.display);
  if (comments.length === 1 && comments[0] === noChange) return emptyFileReview('noop', comments);
  const changedSections = [...new Set(parsed.flatMap(entry => entry.sections ?? []))];
  return {
    status: 'update',
    ...(parsed.length === 1 && parsed[0]!.formattingOnly ? { formattingOnly: true } : {}),
    changedSections,
    pinsDependencies: parsed.some(entry => entry.pinsDependency === true),
    updatesHypervibeHelper: parsed.some(entry => entry.updatesHelper === true),
    comments,
  };
}

/** Reconstruct structured workflow facts from legacy persisted `{ path, comments }` records. */
export function legacyGitHubFileReview(comments: readonly string[]): GitHubFileReview {
  if (comments.includes(newFile)) return emptyFileReview('create', [...comments]);
  if (comments.includes(removedFile)) return emptyFileReview('remove', [...comments]);
  if (comments.includes(unreadFile)) return emptyFileReview('unread', [...comments]);
  if (comments.includes(noChange)) return emptyFileReview('noop', [...comments]);
  if (comments.includes(unavailable)) return emptyFileReview('unavailable', [...comments]);
  const sections = comments.flatMap(comment => {
    const prefix = ['Changes ', 'Also changes '].find(candidate => comment.startsWith(candidate));
    return prefix ? comment.slice(prefix.length).split(', ') : [];
  });
  return {
    status: 'update',
    ...(comments.length === 1 && comments[0] === formattingChange ? { formattingOnly: true } : {}),
    changedSections: [...new Set(sections)],
    pinsDependencies: comments.some(comment => comment.startsWith('Pin ') && comment.includes(' to revision ')),
    updatesHypervibeHelper: comments.some(comment => comment.startsWith('Update the Hypervibe helper for ')),
    comments: [...comments],
  };
}

/** Stored plans are also untrusted: only display the vocabulary and exact public dependencies this version recognizes. */
export function githubFileReviewComments(diff: unknown): string[] {
  return reviewGitHubFileDetails(diff)?.comments ?? [];
}
