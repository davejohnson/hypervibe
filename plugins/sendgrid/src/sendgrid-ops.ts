import type {
  PluginConnectionSummary,
  PluginReadContext,
  SendGridClientResolution,
} from '@hypervibe/hypervibe/plugin';
import { SendGridAdapter, type SendGridCredentials } from './sendgrid.adapter.js';

function normalizeScope(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'global') return null;
  return trimmed;
}

function scopeMatchRank(connectionScope: string | null, hint: string): number | null {
  const normalizedConn = normalizeScope(connectionScope);
  const normalizedHint = normalizeScope(hint);
  if (!normalizedHint) return null;
  if (normalizedConn === normalizedHint) return 0;
  if (normalizedConn?.endsWith('/*') && normalizedHint.startsWith(normalizedConn.slice(0, -1))) return 1;
  return null;
}

function pickConnection(
  pool: PluginConnectionSummary[],
  scopeHints?: string[]
): PluginConnectionSummary | undefined {
  const hints = (scopeHints ?? []).map((h) => h.trim()).filter(Boolean);
  for (const hint of hints) {
    const matches = pool
      .map((connection) => ({ connection, rank: scopeMatchRank(connection.scope, hint) }))
      .filter((entry): entry is { connection: PluginConnectionSummary; rank: number } => entry.rank !== null)
      .sort((a, b) => a.rank - b.rank);
    if (matches[0]) return matches[0].connection;
  }
  return pool.find((entry) => entry.scope === null);
}

/**
 * Resolve a SendGridAdapter through the host-owned provider-scoped PluginReadContext,
 * matching ConnectionRepository.findBestMatchFromHints / findBestVerifiedMatchFromHints.
 */
export function resolveSendGridClient(
  ctx: PluginReadContext,
  scopeHints?: string[],
  options?: { verifiedOnly?: boolean }
): SendGridClientResolution {
  const all = ctx.listConnections('sendgrid');
  const pool = options?.verifiedOnly
    ? all.filter((entry) => entry.status === 'verified')
    : all;
  const chosen = pickConnection(pool, scopeHints);

  if (!chosen) {
    if (options?.verifiedOnly) {
      const unverified = pickConnection(all, scopeHints);
      if (unverified) {
        return {
          error: ctx.connectionVerificationMessage(unverified),
          connectionMissing: true,
        };
      }
      return {
        error: 'No verified SendGrid connection matches this project and email domain.',
        connectionMissing: true,
      };
    }
    return {
      error: 'No SendGrid connection found. Run hv_connections provider="sendgrid" action="connect" to connect SendGrid.',
      connectionMissing: true,
    };
  }

  const decrypted = ctx.decryptConnection<SendGridCredentials>(chosen);
  if (decrypted.kind !== 'ok' || !decrypted.credentials.apiKey) {
    return {
      error: 'Saved SendGrid connection could not be decrypted. Reconnect it before continuing.',
      unreadable: true,
    };
  }

  const adapter = new SendGridAdapter();
  adapter.connect(decrypted.credentials);
  return {
    transport: adapter,
    connectionId: chosen.id,
    scope: chosen.scope,
  };
}
