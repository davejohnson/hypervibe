import type { PlanAction } from './plan.types.js';

export const APPSTORE_PLUGIN_PACKAGE = '@hypervibe/plugin-appstoreconnect';

export const APPSTORE_PROVIDER = 'appstoreconnect';

export const APPSTORE_CI_SECRET_NAMES = [
  'APP_STORE_CONNECT_KEY_ID',
  'APP_STORE_CONNECT_ISSUER_ID',
  'APP_STORE_CONNECT_PRIVATE_KEY',
] as const;

export const APPSTORE_CI_SECRET_NAME_SET: ReadonlySet<string> = new Set(APPSTORE_CI_SECRET_NAMES);

export const IOS_OPERATIONS = {
  bundleIdRegister: 'iosBundleIdRegister',
  capabilitiesEnable: 'iosCapabilitiesEnable',
  appRecord: 'iosAppRecord',
  betaGroupEnsure: 'iosBetaGroupEnsure',
  groupTestersEnsure: 'iosGroupTestersEnsure',
} as const;

export const IOS_OPERATION_SET: ReadonlySet<string> = new Set<string>(Object.values(IOS_OPERATIONS));

export function isIosAction(action: PlanAction): boolean {
  const operation = action.metadata?.operation;
  return typeof operation === 'string' && IOS_OPERATION_SET.has(operation);
}

export function missingAppStorePluginMessage(purpose = 'iOS App Store Connect management'): string {
  return `${purpose} requires ${APPSTORE_PLUGIN_PACKAGE}. Install it with: hypervibe plugin add ${APPSTORE_PLUGIN_PACKAGE}`;
}

/**
 * Validate one iOS action against the target environment spec's declared bundle ID.
 * Used at both plan time and apply time so a plugin can never emit or execute
 * mutations targeting another provider, forged engine segments, or a different Apple app.
 */
export function validateIosActionForSpec(
  action: PlanAction,
  expectedBundleId: string
): { ok: true } | { ok: false; message: string; error: string } {
  if (
    action.resource.kind !== 'ios'
    || action.resource.provider !== APPSTORE_PROVIDER
    || !isIosAction(action)
  ) {
    return {
      ok: false,
      message: `Invalid iOS action "${action.id}"`,
      error: `App Store Connect plugin emitted an invalid iOS action "${action.id}" (${action.resource.kind}/${action.resource.provider}).`,
    };
  }
  if (action.metadata?.engineSegment !== undefined) {
    return {
      ok: false,
      message: `Invalid iOS action "${action.id}"`,
      error: `App Store Connect plugin action "${action.id}" may not attach an engineSegment.`,
    };
  }
  const plannedBundleId = typeof action.metadata?.bundleId === 'string'
    ? action.metadata.bundleId
    : '';
  if (!plannedBundleId || plannedBundleId !== expectedBundleId) {
    return {
      ok: false,
      message: `iOS action "${action.id}" has stale or mismatched bundle identity`,
      error: `The iOS action "${action.id}" targets bundle ID "${plannedBundleId || '(missing)'}", which does not match the current environment spec bundle ID "${expectedBundleId}". Re-run hv_plan.`,
    };
  }
  return { ok: true };
}

/**
 * Strictly validate every PlanAction emitted by an iOS integration plugin before
 * combining it into a Hypervibe plan. Prevents a plugin from emitting actions
 * targeting other providers, other Apple apps, unrelated capabilities, or forged engine segments.
 */
export function validateIosPluginActions(actions: PlanAction[], expectedBundleId: string): PlanAction[] {
  const knownIds = new Set(actions.map((action) => action.id));
  for (const action of actions) {
    const checked = validateIosActionForSpec(action, expectedBundleId);
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    if (action.dependsOn?.some((dep) => !knownIds.has(dep))) {
      throw new Error(`App Store Connect plugin action "${action.id}" references a dependency outside its own iOS actions.`);
    }
  }
  return actions;
}

/**
 * Strictly validate App Store Connect CI secrets returned by a plugin so only
 * the complete, non-empty set of three documented App Store Connect secret names
 * can enter GitHub staging.
 */
export function validateAppStoreCiSecrets(
  secrets: Array<{ name: string; value: string }>
): Array<{ name: string; value: string }> {
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (!APPSTORE_CI_SECRET_NAME_SET.has(secret.name)) {
      throw new Error(`App Store Connect plugin attempted to stage unexpected CI secret "${secret.name}".`);
    }
    if (seen.has(secret.name)) {
      throw new Error(`App Store Connect plugin returned duplicate CI secret "${secret.name}".`);
    }
    if (typeof secret.value !== 'string' || secret.value.trim().length === 0) {
      throw new Error(`App Store Connect plugin returned an empty value for CI secret "${secret.name}".`);
    }
    seen.add(secret.name);
  }
  const missing = APPSTORE_CI_SECRET_NAMES.filter((name) => !seen.has(name));
  if (missing.length > 0) {
    throw new Error(`App Store Connect plugin returned incomplete CI credentials; missing ${missing.join(', ')}.`);
  }
  return secrets;
}
