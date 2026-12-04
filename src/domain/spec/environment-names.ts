import type { ProjectSpec } from './spec.schema.js';

export type EnvironmentNames = Record<string, string>;

/** Keys are permanent coordinates shared by the CLI, CI, provider receipts and secret stores. */
export function environmentKey(names: EnvironmentNames | undefined, name: string): string {
  return Object.entries(names ?? {}).find(([, display]) => display === name)?.[0] ?? name;
}

export function environmentName(names: EnvironmentNames | undefined, key: string): string {
  return names && Object.hasOwn(names, key) ? names[key]! : key;
}

/** Only these desired-state coordinates refer to a Hypervibe environment. Provider scopes, workflow inputs,
 * dotenv contents, resource names, branches and service keys are opaque, even when their text matches. */
const coordinates = [
  'primaryEnvironment', 'devops.canonicalEnvironment', 'github.canonicalEnvironment', 'collaboration.canonicalEnvironment',
  'github.actions.*.environment',
  'environments.*.deploy.promoteFrom', 'environments.*.ios.release.promoteFrom',
  'environments.*.database.hostEnvironment', 'environments.*.domainTarget.environment',
  'environments.*.dataMigration.fromEnvironment', 'environments.*.edgeDomain.fromEnvironment', 'environments.*.inboundTestEmail.fromEnvironment',
  'secrets.*.environments.*', 'secrets.*.credential.database.environment', 'secrets.*.credential.stripeWebhook.environment',
  'secrets.*.credential.runtimeConsumers.*.environment', 'secrets.*.credential.containerPull.*.environment', 'secrets.*.credential.verification.*.environment',
].map(path => path.split('.'));

export function mapSpecEnvironmentNames(document: Record<string, unknown>, map: (name: string) => string): Record<string, unknown> {
  const output = structuredClone(document);
  function visit(node: unknown, path: string[], depth: number): void {
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    const field = path[depth]!;
    for (const key of field === '*' ? Object.keys(record) : [field]) {
      if (!Object.hasOwn(record, key)) continue;
      const value = record[key];
      if (depth + 1 < path.length) visit(value, path, depth + 1);
      else if (typeof value === 'string') record[key] = map(value);
    }
  }
  for (const coordinate of coordinates) visit(output, coordinate, 0);
  if (output.environments && typeof output.environments === 'object' && !Array.isArray(output.environments)) {
    const entries = Object.entries(output.environments).map(([key, value]) => [map(key), value] as const);
    if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error('Two environment selectors in the same edit identify the same environment.');
    output.environments = Object.fromEntries(entries);
  }
  return output;
}

export function publicSpec(spec: ProjectSpec): Record<string, unknown> {
  if (!spec.environmentNames) return spec;
  const { environmentNames, ...desired } = spec;
  return mapSpecEnvironmentNames(desired, key => environmentName(environmentNames, key));
}
