import type { PluginReadContext } from '@hypervibe/hypervibe/plugin';
import {
  AppStoreConnectAdapter,
  type AppStoreBetaGroup,
  type AppStoreConnectBuild,
  type AppStoreConnectCredentials,
} from './appstoreconnect.adapter.js';

export interface BetaTesterInput {
  email: string;
  firstName?: string;
  lastName?: string;
}

/**
 * Resolve verified App Store Connect credentials through the host-owned
 * provider-scoped PluginReadContext.
 */
export function resolveAppStoreConnectCredentials(
  ctx: PluginReadContext,
  scopeHint?: string
): { credentials: AppStoreConnectCredentials } | { error: string; connectionMissing?: true; unreadable?: true } {
  const resolved = ctx.resolveVerifiedConnection<AppStoreConnectCredentials>('appstoreconnect', scopeHint);
  if (resolved.kind === 'ok') {
    return { credentials: resolved.credentials };
  }
  if (resolved.kind === 'missing') {
    return { connectionMissing: true, error: resolved.error };
  }
  if (resolved.kind === 'unreadable') {
    return { unreadable: true, error: resolved.error };
  }
  return { error: resolved.error };
}

/**
 * Resolve a connected AppStoreConnectAdapter through PluginReadContext.
 */
export function resolveAppStoreConnectAdapter(
  ctx: PluginReadContext,
  scopeHint?: string
): { adapter: AppStoreConnectAdapter } | { error: string; connectionMissing?: true; unreadable?: true } {
  const result = resolveAppStoreConnectCredentials(ctx, scopeHint);
  if ('error' in result) return result;
  const adapter = new AppStoreConnectAdapter();
  adapter.connect(result.credentials);
  return { adapter };
}

/**
 * Create-or-find testers and ensure they are in the given beta group.
 * Shared by the iOS desired-state converge path and managed release workflow support.
 */
export async function addTestersToGroup(
  adapter: AppStoreConnectAdapter,
  appId: string,
  group: AppStoreBetaGroup,
  testers: BetaTesterInput[],
): Promise<Array<Record<string, unknown>>> {
  if (testers.length === 0) return [];
  const existing = await adapter.listBetaTesters({ groupId: group.id, complete: true });
  const existingEmails = new Set(existing.map((t) => t.email?.toLowerCase()).filter(Boolean));
  const results: Array<Record<string, unknown>> = [];

  for (const input of testers) {
    const resolution = await adapter.getOrCreateBetaTester({
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      appIds: [appId],
      groupIds: [group.id],
    });
    const alreadyInGroup = existingEmails.has(input.email.toLowerCase());
    if (!resolution.created && !alreadyInGroup) {
      await adapter.addBetaTesterToBetaGroups(resolution.tester.id, [group.id]);
    }
    results.push({
      ...resolution.tester,
      created: resolution.created,
      addedToGroup: resolution.created || !alreadyInGroup,
    });
  }
  return results;
}

export function summarizeBuild(build: AppStoreConnectBuild): Record<string, unknown> {
  return {
    id: build.id,
    version: build.version,
    buildNumber: build.buildNumber,
    processingState: build.processingState,
    usesNonExemptEncryption: build.usesNonExemptEncryption,
    uploadedDate: build.uploadedDate,
    appId: build.appId,
  };
}
