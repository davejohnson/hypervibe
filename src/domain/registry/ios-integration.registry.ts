import type { Environment } from '../entities/environment.entity.js';
import type { Project } from '../entities/project.entity.js';
import type { PlanAction } from '../plan/plan.types.js';
import {
  missingAppStorePluginMessage,
  validateAppStoreCiSecrets,
  validateIosActionForSpec,
  validateIosPluginActions,
} from '../plan/ios-action.contract.js';
import type { EnvironmentSpec } from '../spec/spec.schema.js';

export interface AppStoreSubmissionClient {
  findAppByBundleId(bundleId: string): Promise<{ id: string; bundleId: string; name: string } | null>;
  getEditableAppStoreVersion(
    appId: string,
    platform?: 'IOS' | 'MAC_OS' | 'TV_OS'
  ): Promise<{ id: string; versionString: string; platform: string; appStoreState: string } | null>;
  getAppStoreVersionBuild(versionId: string): Promise<{ id: string; version: string } | null>;
  submitForReview(input: {
    appId: string;
    appStoreVersionId: string;
    platform: 'IOS' | 'MAC_OS' | 'TV_OS';
  }): Promise<{ reviewSubmission: { id: string; state: string }; reusedExistingSubmission: boolean }>;
}

export interface IosIntegrationHandler {
  /** Plugin or built-in source name for diagnostics/ownership. */
  owner: string;
  plan(params: {
    project: Project;
    environmentSpec: EnvironmentSpec;
    environment: Environment | null;
  }): Promise<{ actions: PlanAction[]; warnings: string[] }>;
  applyAction(params: {
    project: Project;
    envName: string;
    environmentSpec: EnvironmentSpec;
    action: PlanAction;
  }): Promise<{ success: boolean; status?: 'pending' | 'blocked'; message: string; error?: string; data?: Record<string, unknown> }>;
  ciSecrets(params: {
    environmentSpec: EnvironmentSpec;
  }): { secrets: Array<{ name: string; value: string }>; error?: string };
  submissionClient(scopeHint?: string):
    | { client: AppStoreSubmissionClient }
    | { error: string; connectionMissing?: true; pluginMissing?: true };
}

let pluginIosIntegration: IosIntegrationHandler | undefined;
let builtinIosIntegration: IosIntegrationHandler | undefined;

export function registerPluginIosIntegration(handler: IosIntegrationHandler): void {
  if (pluginIosIntegration) {
    throw new Error(`An iOS App Store Connect integration is already registered by "${pluginIosIntegration.owner}".`);
  }
  pluginIosIntegration = handler;
}

export function unregisterPluginIosIntegration(owner: string): void {
  if (pluginIosIntegration?.owner === owner) {
    pluginIosIntegration = undefined;
  }
}

/** Built-in fallback bridge used while App Store Connect is transitioning to an opt-in plugin. */
export function registerBuiltinIosIntegration(handler: IosIntegrationHandler | undefined): void {
  builtinIosIntegration = handler;
}

export function getActiveIosIntegration(): IosIntegrationHandler | undefined {
  return pluginIosIntegration ?? builtinIosIntegration;
}

export function hasActiveIosIntegration(): boolean {
  return Boolean(pluginIosIntegration ?? builtinIosIntegration);
}

export async function planIosThroughRegistry(params: {
  project: Project;
  environmentSpec: EnvironmentSpec;
  environment: Environment | null;
}): Promise<{ actions: PlanAction[]; warnings: string[] }> {
  if (!params.environmentSpec.ios) {
    return { actions: [], warnings: [] };
  }
  const active = getActiveIosIntegration();
  if (!active) {
    return {
      actions: [],
      warnings: [missingAppStorePluginMessage()],
    };
  }
  const result = await active.plan(params);
  return {
    actions: validateIosPluginActions(result.actions, params.environmentSpec.ios.bundleId),
    warnings: result.warnings,
  };
}

export async function applyIosActionThroughRegistry(params: {
  project: Project;
  envName: string;
  environmentSpec: EnvironmentSpec;
  action: PlanAction;
}): Promise<{ success: boolean; status?: 'pending' | 'blocked'; message: string; error?: string; data?: Record<string, unknown> }> {
  const active = getActiveIosIntegration();
  if (!active) {
    const message = missingAppStorePluginMessage();
    return { success: false, status: 'blocked', message, error: message };
  }
  const spec = params.environmentSpec.ios;
  if (!spec) {
    return {
      success: false,
      message: 'iOS action without ios spec',
      error: 'The spec no longer declares an ios section for this environment.',
    };
  }
  const checked = validateIosActionForSpec(params.action, spec.bundleId);
  if (!checked.ok) {
    return {
      success: false,
      message: checked.message,
      error: checked.error,
    };
  }
  return active.applyAction(params);
}

export function resolveAppStoreCiSecretsThroughRegistry(params: {
  environmentSpec: EnvironmentSpec;
}): { secrets: Array<{ name: string; value: string }>; error?: string } {
  if (!params.environmentSpec.ios?.release || params.environmentSpec.ios.release.promoteFrom) {
    return { secrets: [] };
  }
  const active = getActiveIosIntegration();
  if (!active) {
    return { secrets: [], error: missingAppStorePluginMessage('Syncing App Store Connect CI secrets') };
  }
  const resolved = active.ciSecrets(params);
  if (resolved.error) {
    return { secrets: [], error: resolved.error };
  }
  return {
    secrets: validateAppStoreCiSecrets(resolved.secrets),
  };
}

export function resolveAppStoreSubmissionClientThroughRegistry(scopeHint?: string):
  | { client: AppStoreSubmissionClient }
  | { error: string; connectionMissing?: true; pluginMissing?: true } {
  const active = getActiveIosIntegration();
  if (!active) {
    return { error: missingAppStorePluginMessage('App Store review submission'), pluginMissing: true };
  }
  return active.submissionClient(scopeHint);
}
