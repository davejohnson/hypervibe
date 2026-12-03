import { ListAttachedRolePoliciesCommand, ListRolePoliciesCommand } from '@aws-sdk/client-iam';

export interface AwsSender { send(command: any): Promise<any> }
export const tagged = (tags: unknown) => Array.isArray(tags) && tags.some((tag) => tag?.Key === 'managed-by' && tag?.Value === 'hypervibe');
export class Unreadable extends Error { override name = 'UnreadableAnswer'; }
export const strings = (values: unknown[], key: string): string[] => values.map((value) => {
  const name = (value as Record<string, unknown> | undefined)?.[key];
  if (typeof name !== 'string' || !name) throw new Unreadable();
  return name;
});

/** AWS may return a one-entry list as a bare value and reorder keys; neither is a difference. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    const entries = value.map(canonical);
    return entries.length === 1 ? entries[0] : entries.every((entry) => typeof entry === 'string') ? [...entries as string[]].sort() : entries;
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, entry]) => [key, canonical(entry)]));
  return value;
}
export const decoded = (document: unknown): unknown => { if (typeof document !== 'string') throw new Unreadable(); return JSON.parse(decodeURIComponent(document)); };
export const sameDocument = (document: unknown, expected: unknown) => JSON.stringify(canonical(decoded(document))) === JSON.stringify(canonical(expected));

/** Every page of a list. A list that says more exists without saying where, or is not a list, is unreadable. */
export async function readAwsList(client: AwsSender, command: (marker?: string) => object, pick: (page: any) => unknown): Promise<unknown[]> {
  const all: unknown[] = [];
  let marker: string | undefined;
  for (let page = 0; page < 200; page++) {
    const answer = await client.send(command(marker));
    const entries = pick(answer);
    if (!Array.isArray(entries)) throw new Unreadable();
    all.push(...entries);
    // IAM says IsTruncated; RDS only returns a Marker while more exists.
    const more = typeof answer.IsTruncated === 'boolean' ? answer.IsTruncated : Boolean(answer.Marker);
    if (!more) return all;
    if (typeof answer.Marker !== 'string' || !answer.Marker) throw new Unreadable();
    marker = answer.Marker;
  }
  throw new Unreadable();
}
export async function readRolePolicies(iam: AwsSender, name: string) {
  const attached = strings(await readAwsList(iam, (Marker) => new ListAttachedRolePoliciesCommand({ RoleName: name, Marker }), (page) => page.AttachedPolicies), 'PolicyArn');
  const inline = await readAwsList(iam, (Marker) => new ListRolePoliciesCommand({ RoleName: name, Marker }), (page) => page.PolicyNames);
  return { attached, inline };
}
