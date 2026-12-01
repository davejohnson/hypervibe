import { createHash } from 'node:crypto';

const KEY = 'releaseWorkflows';
/** Enough for years of template changes; the list grows only when the written file changes. */
const KEPT = 50;

const digest = (content: string) => createHash('sha256').update(content).digest('hex');

/**
 * Fingerprints of the release workflow files Hypervibe wrote for an environment,
 * kept in its committed bindings. A later Hypervibe recognizes an earlier file
 * from this list after its own template has changed, on any computer with the
 * repository. Whoever can push to the release branch can already release, so
 * the list guards against accidental edits, not against that person.
 */
export function recordedReleaseWorkflows(platformBindings: Record<string, unknown>): string[] {
  const value = platformBindings[KEY];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && /^[0-9a-f]{64}$/.test(item)) : [];
}

export function wroteReleaseWorkflow(platformBindings: Record<string, unknown>, content: string): boolean {
  return recordedReleaseWorkflows(platformBindings).includes(digest(content));
}

/** The binding update that adds this file, or undefined when it is already recorded. */
export function releaseWorkflowRecord(platformBindings: Record<string, unknown>, content: string): Record<string, unknown> | undefined {
  const recorded = recordedReleaseWorkflows(platformBindings);
  const fingerprint = digest(content);
  if (recorded.includes(fingerprint)) return;
  return { [KEY]: [...recorded, fingerprint].slice(-KEPT) };
}
