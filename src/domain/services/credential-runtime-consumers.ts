import type { ProjectSpec } from '../spec/spec.schema.js';
import type { CredentialTracking } from '../spec/credential.schema.js';
import { secretServiceScopeProblems, secretServicesFor } from './secret-service-scope.js';

export function credentialRuntimeServices(spec: ProjectSpec, environment: string, variable: string, descriptor?: CredentialTracking): string[] {
  const desired = spec.environments[environment];
  if (!desired) return [];
  if (descriptor?.runtimeConsumers) {
    const names = descriptor.runtimeConsumers.filter(consumer => consumer.environment === environment && consumer.variable === variable).map(consumer => consumer.service);
    if (names.some(name => !desired.services[name])) throw new Error('A credential consumer names an undeclared service.');
    return [...new Set(names)].sort();
  }
  if (descriptor?.stripeWebhook) {
    const webhook = desired.payments?.stripe?.webhooks[descriptor.stripeWebhook.webhook];
    return descriptor.stripeWebhook.environment === environment && webhook?.envVar === variable ? [webhook.service] : [];
  }
  // Callers on a provider that cannot limit a secret to named services must stop, not widen it.
  const unsupported = secretServiceScopeProblems(spec, environment).find(problem => problem.startsWith(`Secret ${variable} `));
  if (unsupported) throw new Error(unsupported);
  return secretServicesFor(spec, environment, variable);
}

/** Private templates are frozen inside the encrypted plan, never in metadata. */
export type CredentialConsumerTemplate = { format: 'reference'; value: string };
export function credentialConsumerValue(value: string, template?: CredentialConsumerTemplate): string {
  if (!template) return value;
  return template.value;
}
