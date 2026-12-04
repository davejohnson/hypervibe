/** Native identities from the managed resources a teardown actually deletes. */
export function destroyedResourceIds(shown: unknown, types: readonly string[], identify: (type: string, before: Record<string, unknown>) => string): string[] {
  const rows = (shown as { resource_changes?: Array<{ type: string; mode: string; change: { actions: string[]; before?: Record<string, unknown> } }> }).resource_changes ?? [];
  return rows.filter(row => row.mode === 'managed' && types.includes(row.type) && row.change.actions.includes('delete'))
    .map(row => identify(row.type, row.change.before ?? {}));
}
