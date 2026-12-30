import {
  resolveCloudflareEmailSessionThroughRegistry,
  type CloudflareEmailRoutingRuleSummary,
  type CloudflareEmailRoutingTransport,
  type CloudflareZoneSummary,
} from '../registry/cloudflare-integration.registry.js';
import { formatConnectionGuidance } from './connection-guidance.js';
import { cloudflareScopeHintsForDomain } from './domain-scope.js';

export type CloudflareEmailContext = {
  transport: CloudflareEmailRoutingTransport;
  token: string;
  zone: CloudflareZoneSummary;
  accountId: string;
  provider: 'cloudflare';
};

export async function resolveCloudflareEmailContext(domain: string): Promise<CloudflareEmailContext | { error: string }> {
  const session = await resolveCloudflareEmailSessionThroughRegistry(cloudflareScopeHintsForDomain(domain));
  if ('error' in session) return { error: session.error };

  const zone = await session.transport.findZone({
    domain,
    token: session.token,
    ...(session.accountId ? { accountId: session.accountId } : {}),
  });
  if (!zone) {
    return {
      error: `Domain "${domain}" was not found in Cloudflare. Add the domain to Cloudflare or create a scoped Cloudflare connection for it.`,
    };
  }

  if (!zone.account?.id) {
    return {
      error: `Cloudflare zone "${domain}" did not include an account ID. Use an API token with Zone:Zone:Read plus Account Email Routing permissions. ${formatConnectionGuidance('cloudflare', { scope: domain })}`,
    };
  }
  if (session.accountId && session.accountId.trim() !== zone.account.id) {
    return {
      error: `Cloudflare zone "${domain}" belongs to account ${zone.account.id}, which differs from the saved connection account ${session.accountId.trim()}.`,
    };
  }

  return {
    transport: session.transport,
    token: session.token,
    zone,
    accountId: zone.account.id,
    provider: 'cloudflare',
  };
}

export function routingRuleForAddress(rule: CloudflareEmailRoutingRuleSummary, address: string): boolean {
  return rule.matchers.some((matcher) =>
    matcher.type === 'literal'
    && matcher.field === 'to'
    && matcher.value?.toLowerCase() === address.toLowerCase()
  );
}

export function forwardedTo(rule: CloudflareEmailRoutingRuleSummary): string[] {
  return rule.actions
    .filter((action) => action.type === 'forward')
    .flatMap((action) => action.value ?? []);
}
