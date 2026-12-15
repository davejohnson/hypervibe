import { hashEnvValue } from '../domain/ports/observe.port.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { ProjectSpec } from '../domain/spec/spec.schema.js';
import { recaptchaRuntimeValues, recaptchaSlotAvailable, type RecaptchaSlots, type RecaptchaValues } from '../domain/spec/recaptcha.js';
import { issuedPairLabel, issuedPairSlots, type IssuedPairSource } from '../domain/spec/turnstile.js';
import { isEngineManaged } from '../domain/services/infrastructure-engine-selection.js';
import { protectedRuntimeKeys } from '../domain/services/infrastructure-env-keys.js';
import { isReservedRuntimeEnvKey } from '../domain/services/runtime-env-policy.js';
import { engineSecretStore, isBuildTokenKey } from './engine-secrets.js';
import type { CommandContext } from './context.js';

export type RecaptchaDeliveryTarget = { project: Project; spec: ProjectSpec; environmentName: string; specRevision: number };
type Blocked = { kind: 'blocked'; message: string };
type DeliveryReview = Blocked | { kind: 'engine'; evidence: string; changedSlots: string[] }
  | { kind: 'railway'; planId: string; changedSlots: string[];
      confirmActions: string[]; actions: { id: string; type: string; change: string }[] };

function destinations({ spec, environmentName }: RecaptchaDeliveryTarget, slots: RecaptchaSlots, values: RecaptchaValues, source: IssuedPairSource) {
  const env = spec.environments[environmentName];
  const declared = issuedPairSlots(env, source);
  const issuer = issuedPairLabel[source];
  const desired = recaptchaRuntimeValues(slots, values);
  if (!desired || !declared || slots.siteKeySlot !== declared.siteKeySlot || slots.legacySecretSlot !== declared.legacySecretSlot) {
    return blocked(`The verified ${issuer} values must match the declared runtime settings.`);
  }
  const managed = protectedRuntimeKeys(env);
  for (const key of Object.keys(desired)) {
    const slot = spec.secrets[key];
    if (!slot || slot.ownership !== 'delegated' || !slot.environments.includes(environmentName)
      || slot.githubActions?.repository || slot.githubActions?.environments.length
      || isReservedRuntimeEnvKey(key) || isBuildTokenKey(key) || !recaptchaSlotAvailable(env, key, managed)
      || env.removeEnvVars?.includes(key) || Object.hasOwn(env.envVars ?? {}, key) || Object.values(env.services).some(service => service.removeEnvVars?.includes(key))) {
      return blocked(`Each destination must be a delegated runtime setting for this environment and available for ${issuer}.`);
    }
    if (slot.services) return blocked(`Private ${issuer} installation currently supports environment-wide runtime slots. The narrower service access boundary cannot be verified by this operation.`);
  }
  return { desired };
}

const blocked = (message: string): Blocked => ({ kind: 'blocked', message });
const unknown = 'The selected runtime secret destinations or their current values could not be verified. Check the hosting connection and complete any required secret container setup.';

async function engineDelivery(ctx: CommandContext, target: RecaptchaDeliveryTarget, desired: Record<string, string>) {
  const { project, environmentName, spec, specRevision } = target;
  const environment = ctx.repos.environments.findByProjectAndName(project.id, environmentName);
  if (!environment || !isEngineManaged(spec.environments[environmentName])) return blocked('Select an existing Google Cloud, AWS or Azure app environment.');
  const store = await engineSecretStore(ctx, project, spec, environmentName);
  if ('blocked' in store || !store.nativeSecretId || !store.inspectValueHash) return blocked(unknown);
  const nativeId = store.nativeSecretId;
  const imported = (environment.platformBindings.engine as { importedSecrets?: string[]; pendingImportedSecrets?: string[]; retainedDatabaseAliasImports?: string[] } | undefined);
  const env = spec.environments[environmentName]!;
  const names = new Set([...protectedRuntimeKeys(env), ...Object.keys(spec.secrets).filter(key => spec.secrets[key]!.environments.includes(environmentName)),
    ...(imported?.importedSecrets ?? []), ...(imported?.pendingImportedSecrets ?? []), ...(imported?.retainedDatabaseAliasImports ?? [])]);
  const selected = [];
  for (const [key, value] of Object.entries(desired)) {
    const destination = nativeId(key);
    if (!destination || (imported?.retainedDatabaseAliasImports ?? []).some(other => nativeId(other) === destination) || [...names].some(other => key !== other && nativeId(other) === destination)) {
      return blocked('The selected runtime slots must each have a distinct native secret destination.');
    }
    const previous = await store.inspectValueHash(key);
    if (previous === undefined) return blocked(unknown);
    selected.push({ key, destination, previous, desired: hashEnvValue(value) });
  }
  const evidence = hashEnvValue(JSON.stringify({ project: project.id, environment: environment.id, environmentName, specRevision, selected }));
  return { kind: 'engine' as const, store, selected, desired, evidence };
}

/** Secret retrieval, when required, must have its own approval before preview. */
export async function previewRecaptchaDelivery(ctx: CommandContext, target: RecaptchaDeliveryTarget, slots: RecaptchaSlots, values: RecaptchaValues,
  source: IssuedPairSource = 'recaptcha'): Promise<DeliveryReview> {
  try {
    const result = destinations(target, slots, values, source);
    if ('kind' in result) return result;
    if (target.spec.environments[target.environmentName]!.hosting.provider === 'railway') {
      if (source !== 'recaptcha') return blocked(`Private ${issuedPairLabel[source]} installation is available for Google Cloud, AWS and Azure environments, not Railway.`);
      const { PlanService } = await import('../domain/plan/plan.service.js');
      const plan = await new PlanService().planRecaptchaSecrets(target.project, target.environmentName, target.specRevision, slots, values);
      if ('error' in plan) {
        if (target.spec.environments[target.environmentName]!.deploy?.trigger !== 'ci') return blocked('Private Railway installation requires an existing app deployed through managed CI.');
        return blocked('The Railway runtime settings could not be verified. Check the Railway connection and hosting bindings.');
      }
      const changed = plan.actions.filter(action => action.type !== 'noop');
      return { kind: 'railway', planId: plan.planRunId, changedSlots: changed.map(action => action.resource.name),
        confirmActions: changed.map(action => action.id),
        actions: plan.actions.map(({ id, type, reason }) => ({ id, type, change: reason })) };
    }
    const review = await engineDelivery(ctx, target, result.desired);
    if (review.kind === 'blocked') return review;
    return { kind: 'engine', evidence: review.evidence, changedSlots: review.selected.filter(slot => slot.previous !== slot.desired).map(slot => slot.key) };
  } catch { return blocked(unknown); }
}

/** Run only inside the reserved and confirmed apply. Never start a rollout. */
export async function applyRecaptchaDelivery(ctx: CommandContext, target: RecaptchaDeliveryTarget, slots: RecaptchaSlots, values: RecaptchaValues, evidence: string,
  source: IssuedPairSource = 'recaptcha'): Promise<{ success: boolean; message: string }> {
  const partial = { success: false, message: 'Installation could not verify the runtime settings. A value may have been saved. Prepare a fresh private installation to review the remaining changes before releasing the app.' };
  try {
    const result = destinations(target, slots, values, source);
    if ('kind' in result) return { success: false, message: result.message };
    const review = await engineDelivery(ctx, target, result.desired);
    if (review.kind === 'blocked' || review.evidence !== evidence) return { success: false, message: 'The runtime settings, their destinations, or the reviewed values changed. Prepare a fresh private installation.' };
    const store = review.store;
    for (const slot of review.selected) {
      if (slot.previous === slot.desired) continue;
      if (await store.inspectValueHash!(slot.key) !== slot.previous) return partial;
      const failure = await store.write(slot.key, review.desired[slot.key]!);
      if (failure || await store.inspectValueHash!(slot.key) !== slot.desired) return partial;
    }
    for (const slot of review.selected) if (await store.inspectValueHash!(slot.key) !== slot.desired) return partial;
    if (!slots.legacySecretSlot) return { success: true, message: 'The website key matches Google. No legacy secret was read or changed. Activate the key through the normal release workflow.' };
    return { success: true, message: `Both runtime settings match the verified ${source === 'turnstile' ? 'Cloudflare' : 'Google'} pair. Activate them through the environment’s normal release workflow.` };
  } catch { return partial; }
}
