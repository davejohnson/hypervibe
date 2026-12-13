// Shared by the planner and generated GitHub deployment gate. Only recognized
// DNS cache durations are independent of a release. Preserve every other input.
export function deploymentAdmissionSpec(spec, environmentName) {
  const environment = spec.environments?.[environmentName];
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!record(environment)) return spec;
  let hasDns = false;
  function route(value) {
    if (!record(value) || !record(value.dns)) return value;
    hasDns = true;
    const { ttl, ...dns } = value.dns;
    if (ttl !== undefined && !(Number.isInteger(ttl) && ttl >= 30 && ttl <= 86400)) return value;
    return { ...value, dns };
  }
  const projected = { ...route(environment) };
  for (const key of ['domains', 'domainRedirects']) {
    if (Array.isArray(environment[key])) projected[key] = environment[key].map(route);
  }
  if (environment.googleHttpsLoadBalancer !== undefined) {
    projected.googleHttpsLoadBalancer = route(environment.googleHttpsLoadBalancer);
  }
  // Domain-separate the new marker. Environments without DNS keep their existing hash.
  if (!hasDns) return spec;
  return { ...spec, version: ['deployment-admission-v3', spec.version],
    environments: { ...spec.environments, [environmentName]: projected } };
}
