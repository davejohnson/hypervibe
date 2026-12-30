import {
  registerBuiltinSendGridIntegration,
  type SendGridIntegrationHandler,
} from '../../../domain/registry/sendgrid-integration.registry.js';
import { formatConnectionGuidance } from '../../../domain/services/connection-guidance.js';
import { ConnectionRepository } from '../../db/repositories/connection.repository.js';
import { getSecretStore } from '../../secrets/secret-store.js';
import { SendGridAdapter, type SendGridCredentials } from './sendgrid.adapter.js';

/**
 * Temporary built-in SendGrid integration bridge (PR 2).
 * Routes all core SendGrid consumers through `sendgrid-integration.registry.ts`
 * so PR 3 can move the implementation into `@hypervibe/plugin-sendgrid` and delete this file.
 */
export function createBuiltinSendGridIntegration(): SendGridIntegrationHandler {
  return {
    owner: 'builtin:sendgrid',
    client(scopeHints, options) {
      const repo = new ConnectionRepository();
      const connection = options?.verifiedOnly
        ? repo.findBestVerifiedMatchFromHints('sendgrid', scopeHints ?? [])
        : repo.findBestMatchFromHints('sendgrid', scopeHints);
      if (!connection) {
        return {
          error: options?.verifiedOnly
            ? 'No verified SendGrid connection matches this project and email domain.'
            : `No SendGrid connection found. ${formatConnectionGuidance('sendgrid')}`,
          connectionMissing: true as const,
        };
      }
      let credentials: SendGridCredentials;
      try {
        credentials = getSecretStore().decryptObject<SendGridCredentials>(connection.credentialsEncrypted);
      } catch {
        return {
          error: 'Saved SendGrid connection could not be decrypted. Reconnect it before continuing.',
          unreadable: true as const,
        };
      }
      if (!credentials?.apiKey) {
        return {
          error: 'Saved SendGrid connection is missing an API key. Reconnect it before continuing.',
          unreadable: true as const,
        };
      }
      const adapter = new SendGridAdapter();
      adapter.connect(credentials);
      return { transport: adapter, connectionId: connection.id, scope: connection.scope };
    },
    clientForApiKey(apiKey) {
      const adapter = new SendGridAdapter();
      adapter.connect({ apiKey });
      return adapter;
    },
  };
}

export function registerBuiltinSendGridBridge(): void {
  registerBuiltinSendGridIntegration(createBuiltinSendGridIntegration());
}

registerBuiltinSendGridBridge();
