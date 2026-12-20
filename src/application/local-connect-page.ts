import { CloudflareAdapter } from '../adapters/providers/cloudflare/cloudflare.adapter.js';
import { ConnectionRepository } from '../adapters/db/repositories/connection.repository.js';
import {
  normalizeTestmailNamespace,
  TestmailAdapter,
  testmailAddressPattern,
} from '../adapters/providers/testmail/testmail.adapter.js';
import { findCloudflareZone } from '../domain/services/cloudflare-ops.service.js';
import { connectionSetupDetails, type ConnectionSetupDetails } from '../domain/services/connection-guidance.js';
import { saveConnection, verifyConnection } from '../domain/services/connection-ops.service.js';
import { pastedKeyRole, type PastedKeyRole } from '../domain/services/connection-roles.js';
import { normalizeConnectionScope } from '../domain/entities/connection.entity.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { dnsZoneScopeForDomain } from '../domain/services/domain-scope.js';
import { escapeHtml, servePastePage, type LocalPasteResult } from './local-paste-page.js';
import { requestingAgent } from './requesting-agent.js';
import { contextRows, type ConnectContext } from '../presentation/local-page-shell.js';

export { contextRows, type ConnectContext };

/** A provider key pasted on Hypervibe's local page: Cloudflare's token, or one of the keys in connection-roles. */
export type LocalConnectResult = LocalPasteResult & { connectionSetup?: ConnectionSetupDetails };

function keyPageSetup(provider: string, credentialKey: string, context: ConnectContext, scope?: string) {
  const setup = connectionSetupDetails(provider, {
    project: context.project, environment: context.environment, scope, requiredCredentialKeys: [credentialKey],
  });
  if (!setup.recommendedSetupUrl) throw new Error(`Missing key form for ${provider}.`);
  return { ...setup, recommendedSetupUrl: setup.recommendedSetupUrl };
}

/** What the requested token can do, and why Hypervibe needs each part. */
const CLOUDFLARE_PERMISSIONS: Array<{ name: string; why: string }> = [
  { name: 'DNS: Edit', why: 'point your domain at your app' },
  { name: 'Zone and Zone Settings: Read', why: 'find the domain and check its settings' },
  { name: 'Workers Routes and Scripts: Edit', why: 'show a maintenance page and move traffic during a migration' },
  { name: 'Single Redirect: Edit', why: 'redirect one hostname to another, such as www to the main domain' },
  { name: 'Account Settings: Read', why: 'find the Cloudflare account the domain belongs to' },
];

/** Checks that the token can read the zone and its DNS records before anything is saved. */
async function checkCloudflareToken(token: string, domain: string): Promise<{ ok: true; zone: string } | { ok: false; error: string }> {
  const adapter = new CloudflareAdapter();
  let zoneName: string;
  try {
    adapter.connect({ apiToken: token });
    const verified = await adapter.verify();
    if (!verified.success) return { ok: false, error: 'Cloudflare did not accept that token. Copy it again from Cloudflare and paste the whole value.' };
    const zone = await findCloudflareZone(adapter, domain);
    if (!zone) return { ok: false, error: `That token cannot see ${dnsZoneScopeForDomain(domain)}. In Cloudflare, edit the token and include this zone under Zone Resources.` };
    await adapter.listRecords(zone.id);
    zoneName = zone.name;
  } catch {
    return { ok: false, error: 'That token cannot read DNS records for this domain. Make sure it has the DNS Edit permission.' };
  }
  // Maintenance pages and migration cutovers run as a Worker on the app's hostname.
  const workers = await adapter.observeMaintenanceEdge(domain).catch(() => undefined);
  if (!workers || /cannot manage Workers/.test(workers.reason ?? '')) {
    return { ok: false, error: 'That token cannot manage Cloudflare Workers, which Hypervibe uses for maintenance pages and moving traffic. Create it again from the button above and keep the Workers Routes and Workers Scripts permissions.' };
  }
  return { ok: true, zone: zoneName };
}

/**
 * Opens (or reuses) the Cloudflare connect page for a domain and waits for the
 * person to finish; see servePastePage.
 */
export async function connectCloudflareInBrowser(params: {
  domain: string;
  /** Who asked and why; shown on the page. Defaults to the detected coding agent. */
  context?: Partial<ConnectContext>;
  waitMs?: number;
  openBrowser?: (url: string) => void;
  /** Overrides the token check and save, for tests. */
  complete?: (token: string, domain: string) => Promise<{ ok: true; message: string } | { ok: false; error: string }>;
}): Promise<LocalConnectResult> {
  const domain = params.domain.trim().toLowerCase();
  const scope = dnsZoneScopeForDomain(domain);
  const context: ConnectContext = { ...params.context, agent: params.context?.agent ?? requestingAgent() };
  const zone = escapeHtml(scope);
  const accept = params.complete ? (token: string) => params.complete!(token, domain) : async (token: string) => {
    const checked = await checkCloudflareToken(token, domain);
    if (!checked.ok) return checked;
    const saved = await saveConnection('cloudflare', { apiToken: token }, scope, { credentialsSource: 'local-connect-page' });
    if (!saved.success) return { ok: false as const, error: 'Hypervibe could not save the connection. Try again.' };
    const verified = await verifyConnection('cloudflare', scope);
    if (verified.kind !== 'verified') return { ok: false as const, error: 'Cloudflare accepted the token, but Hypervibe could not verify it. Try again.' };
    return { ok: true as const, message: `Hypervibe can now manage DNS for ${checked.zone}.` };
  };
  const connectionSetup = keyPageSetup('cloudflare', 'apiToken', context, domain);
  const result = await servePastePage({
    key: `cloudflare:${scope}`, provider: 'cloudflare', scope, accept,
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
    ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    spec: {
      tabTitle: 'Connect Cloudflare',
      eyebrow: 'Connect Cloudflare',
      titleHtml: `Let Hypervibe manage <span class="nowrap">${zone}</span> on Cloudflare`,
      leadHtml: `${escapeHtml(context.agent)} needs a Cloudflare token to ${escapeHtml(context.purpose ?? `manage DNS and traffic for ${domain}`)}.`,
      rows: [...contextRows(context), ['Domain', domain]],
      link: { url: connectionSetup.recommendedSetupUrl, label: "Open Cloudflare's token form",
        hintHtml: `1. Under <strong>Account Resources</strong>, pick <em>Include → Specific account → your account</em> (or leave your account selected).<br>2. Under <strong>Zone Resources</strong>, pick <em>Include → Specific zone → <strong>${zone}</strong></em>.<br>3. Click <strong>Continue to summary → Create Token</strong>, then paste the token below.<br><strong>Permissions:</strong> pre-selected; keep them all (${CLOUDFLARE_PERMISSIONS.map((entry) => escapeHtml(entry.name)).join(', ')}).` },
      input: { label: 'Cloudflare API token', placeholder: 'Paste your Cloudflare token', button: 'Connect', missing: 'Paste the token Cloudflare showed you.' },
      details: { summary: 'What this token can do', items: CLOUDFLARE_PERMISSIONS, note: 'Revoke it any time under My Profile → API Tokens.' },
      done: { title: 'Cloudflare is connected', note: 'The token is stored encrypted on this computer.' },
      agent: context.agent, checkedAgainst: scope, storedWhere: 'Saved encrypted on this computer',
    },
  });
  return result.status === 'waiting' ? { ...result, connectionSetup } : result;
}

const COMPLETED_TESTMAIL_TTL_MS = 5 * 60 * 1000;
const completedTestmailConnects = new Map<string, { result: LocalConnectResult; expiresAt: number }>();

/**
 * Opens (or reuses) the local Testmail.app connect page collecting namespace + API key,
 * verifies them live against Testmail's JSON API once, and stores the verified connection encrypted.
 */
export async function connectTestmailInBrowser(params: {
  namespace?: string;
  context?: Partial<ConnectContext>;
  waitMs?: number;
  openBrowser?: (url: string) => void;
  complete?: (apiKey: string, namespace: string) => Promise<{ ok: true; message: string; scope?: string } | { ok: false; error: string }>;
}): Promise<LocalConnectResult> {
  const initialNamespace = normalizeTestmailNamespace(params.namespace);
  const scopeKey = initialNamespace ?? 'default';
  const pageKey = `testmail:${scopeKey}`;
  const recent = completedTestmailConnects.get(pageKey);
  if (recent && recent.expiresAt > Date.now()) {
    completedTestmailConnects.delete(pageKey);
    return recent.result;
  }
  completedTestmailConnects.delete(pageKey);

  const context: ConnectContext = { ...params.context, agent: params.context?.agent ?? requestingAgent() };
  const connectionSetup = keyPageSetup('testmail', 'apiKey', context, initialNamespace);
  const accept = params.complete
    ? async (apiKey: string, namespace?: string) => {
      const outcome = await params.complete!(apiKey, namespace ?? initialNamespace ?? '');
      if (outcome.ok) {
        completedTestmailConnects.set(pageKey, {
          result: { status: 'connected', provider: 'testmail', scope: outcome.scope ?? initialNamespace ?? '', message: outcome.message },
          expiresAt: Date.now() + COMPLETED_TESTMAIL_TTL_MS,
        });
      }
      return outcome;
    }
    : async (apiKey: string, rawNamespace?: string) => {
      const namespace = normalizeTestmailNamespace(rawNamespace ?? initialNamespace);
      if (!namespace) {
        return { ok: false as const, error: 'Enter your Testmail.app namespace (lowercase letters, digits, or dashes, for example "abc12").' };
      }
      const adapter = new TestmailAdapter();
      try {
        adapter.connect({ apiKey, namespace });
        const checked = await adapter.verify(namespace);
        if (!checked.success) {
          return { ok: false as const, error: checked.error ?? 'Testmail.app did not accept that API key and namespace.' };
        }
      } catch {
        return { ok: false as const, error: 'Testmail.app did not accept that API key and namespace. Check both values in the Testmail console.' };
      }
      const saved = await saveConnection('testmail', { apiKey, namespace }, namespace, { credentialsSource: 'local-connect-page' });
      if (!saved.success || !saved.connection) {
        return { ok: false as const, error: 'Hypervibe could not save the Testmail connection. Try again.' };
      }
      // Reuse the live verification evidence gathered right above instead of issuing a second identical API call.
      new ConnectionRepository().updateStatus(saved.connection.id, 'verified');
      const message = `Testmail.app is connected. Send test emails to ${testmailAddressPattern(namespace)}.`;
      completedTestmailConnects.set(pageKey, {
        result: { status: 'connected', provider: 'testmail', scope: namespace, message },
        expiresAt: Date.now() + COMPLETED_TESTMAIL_TTL_MS,
      });
      return { ok: true as const, scope: namespace, message };
    };
  const result = await servePastePage({
    key: pageKey,
    provider: 'testmail',
    scope: initialNamespace ?? '',
    accept,
    ...(params.waitMs !== undefined ? { waitMs: params.waitMs } : {}),
    ...(params.openBrowser ? { openBrowser: params.openBrowser } : {}),
    spec: {
      tabTitle: 'Connect Testmail.app',
      eyebrow: 'Connect Testmail.app',
      titleHtml: 'Connect a temporary test inbox on Testmail.app',
      leadHtml: `${escapeHtml(context.agent)} needs your Testmail.app namespace and API key to ${escapeHtml(context.purpose ?? 'check signup, password-reset, and notification emails in non-production tests')}.`,
      rows: [...contextRows(context), ...(initialNamespace ? [['Namespace', initialNamespace] as [string, string]] : [])],
      link: {
        url: connectionSetup.recommendedSetupUrl,
        label: 'Open Testmail.app console',
        hintHtml: 'Sign in (Free Forever includes 100 emails/month, 1-day retention, and unlimited addresses with zero DNS changes), then copy your <strong>Namespace</strong> and <strong>API Key</strong> below.',
      },
      extraInput: {
        name: 'namespace',
        label: 'Testmail namespace',
        placeholder: 'Testmail namespace (for example abc12)',
        missing: 'Enter the Namespace shown in your Testmail.app console.',
        ...(initialNamespace ? { value: initialNamespace } : {}),
      },
      input: {
        label: 'Testmail API key',
        placeholder: 'Paste your Testmail.app API key',
        button: 'Connect',
        missing: 'Paste the API key shown in your Testmail.app console.',
      },
      done: {
        title: 'Testmail.app is connected',
        note: 'Your API key is stored encrypted on this computer, not in your app\'s files.',
      },
      agent: context.agent,
      checkedAgainst: 'api.testmail.app',
      storedWhere: 'Saved encrypted on this computer',
    },
  });
  return result.status === 'waiting' ? { ...result, connectionSetup } : result;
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
