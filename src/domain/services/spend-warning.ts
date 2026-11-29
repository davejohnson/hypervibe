import type { EngineResourceMapping } from '../ports/infrastructure-engine.port.js';
import type { EnvironmentSpec } from '../spec/spec.schema.js';

export type SpendWarning = NonNullable<EnvironmentSpec['spendWarning']>;

export function budgetMapping(warning: SpendWarning | undefined, currency: string): EngineResourceMapping {
  return { actionId: 'billing:monthly-warning', kind: 'environment', requiresConfirm: true,
    name: warning ? `Email ${warning.ownerEmail} when this environment’s tagged monthly spend crosses ${warning.monthlyAmount} ${currency} (warning only)`
      : 'Remove the monthly spend warning and its notifications' };
}

/** The managed resource prefix identifies the app/environment in the owner's email. */
export function environmentBudgetName(prefix: string, environmentId: string): string {
  return 'hv-budget-' + prefix.slice(0, 52 - environmentId.length) + '-' + environmentId.toLowerCase();
}
