import { connectionSetupDetails, type ConnectionSetupDetails } from '../domain/services/connection-guidance.js';
import { saveConnection, verifyConnection } from '../domain/services/connection-ops.service.js';
import { pastedKeyRole, type PastedKeyRole } from '../domain/services/connection-roles.js';
import { normalizeConnectionScope } from '../domain/entities/connection.entity.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { escapeHtml, servePastePage, type LocalPasteResult } from './local-paste-page.js';
import { requestingAgent } from './requesting-agent.js';
import { contextRows, type ConnectContext } from '../presentation/local-page-shell.js';

export { contextRows, type ConnectContext };

/** A provider key pasted on Hypervibe's local page (keys in connection-roles or plugin connect pages). */
export type LocalConnectResult = LocalPasteResult & { connectionSetup?: ConnectionSetupDetails };

function keyPageSetup(provider: string, credentialKey: string, context: ConnectContext, scope?: string) {
  const setup = connectionSetupDetails(provider, {
    project: context.project, environment: context.environment, scope, requiredCredentialKeys: [credentialKey],
  });
  if (!setup.recommendedSetupUrl) throw new Error(`Missing key form for ${provider}.`);
  return { ...setup, recommendedSetupUrl: setup.recommendedSetupUrl };
}

// ---------------------------------------------------------------- Keys for Hypervibe's own connections


/**
 * Checks a pasted key with its provider, then saves and verifies the connection.
 * A key the provider rejects is never saved, so a working connection stays as it was.
 */
async function saveProviderKey(role: PastedKeyRole, provider: string, value: string, scope?: string): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const credentials = { [role.credentialKey]: value };
  const registered = providerRegistry.get(provider);
  const source = { credentialsSource: 'local-connect-page' };
  // A key added to an existing connection (GitHub's package key) is checked by the save itself, which writes nothing on failure.
  if (registered?.credentialUpdate?.matches(credentials)) {
    const saved = await saveConnection(provider, credentials, scope, source);
    return saved.success && saved.verification?.kind === 'verified'
      ? { ok: true, message: `${role.issuer} accepted the key.` }
      : { ok: false, error: saved.error ?? `${role.issuer} did not accept that key. Copy it again and paste the whole value.` };
  }
  const rejected = { ok: false as const, error: `${role.issuer} did not accept that key. Copy it again from ${role.issuer} and paste the whole value.` };
  const valid = providerRegistry.validateCredentials(provider, credentials);
  if (!registered || !valid.success) return rejected;
  try {
    const adapter = await registered.factory(valid.data) as { verify?: (scope?: string) => Promise<{ success: boolean }> };
    if (typeof adapter.verify === 'function' && !(await adapter.verify(scope)).success) return rejected;
  } catch {
    return rejected;
  }
  const saved = await saveConnection(provider, credentials, scope, source);
  if (!saved.success) return { ok: false, error: 'Hypervibe could not save the connection. Try again.' };
  const verified = await verifyConnection(provider, scope);
  if (verified.kind !== 'verified') return { ok: false, error: `${role.issuer} accepted the key, but Hypervibe could not verify it. Try again.` };
  const warning = typeof verified.data.warning === 'string' ? ` ${verified.data.warning}` : '';
  return { ok: true, message: `Hypervibe can now use ${role.issuer} for you.${warning}` };
}

/**
 * Opens (or reuses) the page that takes one key for a Hypervibe connection
 * (SendGrid, Railway, or GitHub's package key) and waits for the person to
 * finish; see servePastePage. The key is stored encrypted, never in the app's files.
 */
export async function connectProviderKeyInBrowser(params: {
  provider: string;
  /** Which key to ask for; defaults to the provider's management key. */
  credentialKey?: string;
  scope?: string;
  context?: Partial<ConnectContext>;
  waitMs?: number;
  openBrowser?: (url: string) => void;
}): Promise<LocalConnectResult> {
  const role = pastedKeyRole(params.provider, params.credentialKey);
  if (!role?.credentialKey) throw new Error(`Hypervibe has no connect page for ${params.provider}${params.credentialKey ? ` ${params.credentialKey}` : ''}.`);
  const scope = normalizeConnectionScope(params.scope) ?? undefined;
  const context: ConnectContext = { ...params.context, agent: params.context?.agent ?? requestingAgent() };
  const words = role.page;
  // The same pre-filled provider link and key name that action="describe" returns.
  const connectionSetup = keyPageSetup(params.provider, role.credentialKey, context, scope);
  const described = connectionSetup.roles?.find((entry) => entry.credentialKey === role.credentialKey);
  const url = connectionSetup.recommendedSetupUrl;
  const permissions = role.permissions.length ? ` It needs <strong>${escapeHtml(role.permissions.join(', '))}</strong>.` : '';
  const result = await servePastePage({
    key: `${params.provider}:${role.credentialKey}:${scope ?? 'global'}`, provider: params.provider, scope: scope ?? 'global',
    accept: (value) => saveProviderKey(role, params.provider, value, scope),
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
    ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    spec: {
      tabTitle: `Connect ${role.issuer}`,
      eyebrow: `Connect ${role.issuer}`,
      titleHtml: `Give Hypervibe a ${escapeHtml(role.issuer)} key`,
      leadHtml: `${escapeHtml(context.agent)} needs a ${escapeHtml(role.issuer)} key to ${escapeHtml(context.purpose ?? words.purpose)}.`,
      rows: [...contextRows(context), ...(scope ? [['Used for', scope] as [string, string]] : [])],
      link: { url, label: `Open ${role.issuer}'s key page`,
        hintHtml: `Create a key there, then copy it.${permissions}${words.hint ? ` ${escapeHtml(words.hint)}` : ''}`,
        // GitHub's form is pre-filled with the name; the others get it to copy.
        ...(described?.tokenLabel && !url.includes('description=') ? { copy: { label: 'Name it', value: described.tokenLabel } } : {}) },
      input: { label: `${role.issuer} key`, placeholder: `Paste your ${role.issuer} key`, button: 'Connect', missing: `Paste the key ${role.issuer} showed you.` },
      done: { title: `${role.issuer} is connected`, note: 'The key is stored encrypted on this computer, not in your app\'s files.' },
      agent: context.agent, checkedAgainst: role.issuer, storedWhere: 'Saved encrypted on this computer',
    },
  });
  return result.status === 'waiting' ? { ...result, connectionSetup } : result;
}
