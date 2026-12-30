import type { EnvironmentSpec } from './spec.schema.js';

/** A private backend reserves the name for verification only. */
export function publicGoogleFrontend(env: EnvironmentSpec) {
  const route = env.googleHttpsLoadBalancer;
  return route && env.services[route.service]?.public !== false ? route : undefined;
}

/** Google prices the first group of global forwarding rules per project at $0.025/hour.
 * Estimate each dedicated frontend independently. Existing discounts and sharing are not assumed. */
const hourlyUsd = 0.025;
export const googleForwardingMonthlyUsd = 730 * hourlyUsd;
const longestMonthUsd = 744 * hourlyUsd;

export function googleRoutingBudgetProblem(spec: {
  googleRoutingBudgetUsd?: number;
  environments: Record<string, { googleHttpsLoadBalancer?: unknown }>;
}, retainedEnvironments: readonly string[] = []): string | undefined {
  const declared = Object.keys(spec.environments).filter(key => spec.environments[key]!.googleHttpsLoadBalancer);
  const count = new Set([...declared, ...retainedEnvironments]).size;
  const modeled = count * googleForwardingMonthlyUsd;
  if (count && spec.googleRoutingBudgetUsd !== undefined && spec.googleRoutingBudgetUsd < count * longestMonthUsd) {
    return `The selected Google HTTPS frontend(s) need a routing budget of at least $${modeled.toFixed(2)} per 730-hour month, rising to $${(count * longestMonthUsd).toFixed(2)} for 31 days before traffic charges. The app's googleRoutingBudgetUsd is $${spec.googleRoutingBudgetUsd}. Keep the existing route or remove googleHttpsLoadBalancer.`;
  }
}
