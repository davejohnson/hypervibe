import { registerBuiltinIosIntegration } from '../registry/ios-integration.registry.js';
import { getAppStoreConnectAdapter, getVerifiedAppStoreConnectCredentials } from './appstore-ops.service.js';
import { applyIosAction, planIos } from './appstore-plan.service.js';

/**
 * Temporary PR 1 bridge keeping built-in App Store Connect working through the
 * new domain iOS integration registry until PR 2 extracts plugins/appstoreconnect.
 */
export function registerBuiltinAppStoreBridge(): void {
  registerBuiltinIosIntegration({
    owner: 'builtin:appstoreconnect',
    plan: (params) => planIos(params),
    applyAction: (params) => applyIosAction(params),
    ciSecrets: ({ environmentSpec }) => {
      if (!environmentSpec.ios?.release || environmentSpec.ios.release.promoteFrom) return { secrets: [] };
      const resolved = getVerifiedAppStoreConnectCredentials(environmentSpec.ios.bundleId);
      if ('error' in resolved) return { secrets: [], error: resolved.error };
      return {
        secrets: [
          { name: 'APP_STORE_CONNECT_KEY_ID', value: resolved.credentials.keyId },
          { name: 'APP_STORE_CONNECT_ISSUER_ID', value: resolved.credentials.issuerId },
          { name: 'APP_STORE_CONNECT_PRIVATE_KEY', value: resolved.credentials.privateKey },
        ],
      };
    },
    submissionClient: (scopeHint) => {
      const apple = getAppStoreConnectAdapter(scopeHint);
      if ('error' in apple) return apple;
      return { client: apple.adapter };
    },
  });
}

registerBuiltinAppStoreBridge();
