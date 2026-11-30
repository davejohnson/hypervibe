type Project = {
  primaryEnvironment?: string;
  environments: Record<string, { production?: boolean }>;
};

/** A hostname on a preview or a proposed DNS change cannot establish which site the user means. */
export function primaryEnvironment(spec: Project): string | undefined {
  if (spec.primaryEnvironment) return spec.primaryEnvironment;
  const entries = Object.entries(spec.environments);
  if (entries.length === 1) return entries[0]![0];
  const live = entries.filter(([, env]) => env.production === true);
  if (live.length) return live.length === 1 ? live[0]![0] : undefined;
  const possible = entries.filter(([, env]) => env.production !== false);
  return possible.length === 1 ? possible[0]![0] : undefined;
}

/** Record initial choices without rewriting an existing environment during an unrelated edit. */
export function recordEnvironmentPurpose(spec: Project, previous?: Project) {
  const entries = Object.entries(spec.environments);
  for (const [name, env] of entries) {
    const previousRole = previous?.environments[name]?.production;
    if (env.production === undefined && previousRole !== undefined) env.production = previousRole;
  }
  const current = primaryEnvironment(spec);
  if (!current) return;
  const added = entries.filter(([name]) => !previous?.environments[name]);
  if (added.length && spec.environments[current]?.production !== false) spec.primaryEnvironment = current;
  for (const [name, env] of added) env.production ??= name === current;
}
