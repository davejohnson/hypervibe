import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { createServer } from '../../server.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
} from '../../test/sendgrid-plugin-fixture.js';
import { connectionSetupUrl, CLOUDFLARE_TOKEN_URLS } from '../../domain/services/connection-guidance.js';
import { connectToolClient, setupToolDatabase } from './tool-client.js';
import { parseToolEnvelope } from './tool-result.js';
import { buildRailwayGitHubRepoAccessHelp } from '../../domain/services/railway-help.js';
import { missingProviderSecretsMessage } from '../../domain/services/ci-deploy.service.js';
import { splitActionScopedConnectionBlocks } from '../../application/apply-plan.js';
import { cloudflareRegistrarCredentialRequirement } from '../../domain/services/domain-registration.service.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';

beforeEach(async () => {
  setupToolDatabase();
  await registerCloudflarePluginForTest();
  await registerSendGridPluginForTest();
});
afterEach(() => {
  unregisterCloudflarePluginForTest();
  unregisterSendGridPluginForTest();
});

async function withClient(run: (tools: Awaited<ReturnType<typeof connectToolClient>>) => Promise<void>) {
  const tools = await connectToolClient(createServer(), 'form-link-contract');
  try { await run(tools); }
  finally { await tools.close(); }
}

// Expected browser parameters come from the official provider sources reviewed
// in docs/connection-form-links.md, not request-derived API response fixtures.
// No credential creation or authenticated provider browser is exercised here.
describe('contextual credential forms through MCP', () => {
  it.each([
    ['cloudflare', 'dash.cloudflare.com'],
    ['railway', 'railway.com'],
    ['sendgrid', 'app.sendgrid.com'],
  ])('hands the %s form to the person on both discovery and a missing connection', async (provider, host) => {
    await withClient(async ({ call }) => {
      for (const action of ['describe', 'verify']) {
        const body = await call('hv_connections', { provider, action, scope: 'shop.example.com' });
        const result = action === 'describe' ? body.data : body.error?.details;
        expect(result).toMatchObject({ connectionSetup: {
          recommendedSetupUrl: expect.stringContaining('https://' + host + '/'),
          setupDocsUrl: expect.stringMatching(/^https:\/\//),
        } });
        expect(body.agentInstruction).toMatchObject({ action: 'ask_user', message: expect.stringContaining('recommendedSetupUrl') });
        expect(body.agentInstruction?.message).toContain('setupDocsUrl');
        expect(body.agentInstruction?.message).toContain('Never use browser automation');
      }
    });
  });

  it('requires contextual setup in the tool description and discovery hint', async () => {
    await withClient(async ({ client, call, rawCall }) => {
      const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'hv_connections')!;
      const { hint } = await call('hv_connections');
      for (const guidance of [tool.description, hint]) {
        expect(guidance).toContain('call hv_connections with action="describe", provider and the known non-secret scope');
        expect(guidance).toContain('before presenting a credential form');
        expect(guidance).toContain('Do not supply credentials, credentialsRef or confirmation to describe');
        expect(guidance).toContain('Copy the returned recommendedSetupUrl verbatim');
        expect(guidance).toContain('setupDocsUrl');
        expect(guidance).toContain('Do not initialize a project solely to obtain setup guidance');
      }
      expect(hint).toContain('not completed scoped setup');
      expect(hint).toContain('Provider-owned bootstrap takes precedence');
      const missing = await rawCall('hv_connections', { provider: 'github', scope: 'acme/storefront' });
      expect(missing.structuredContent).toHaveProperty('error.details.connectionSetup.credentialExample');
    });
  });

  it.each(['add', 'verify'])('answers a GitHub %s without a connection with the browser sign-in, never a key form', async action => {
    await withClient(async ({ rawCall }) => {
      const response = await rawCall('hv_connections', { provider: 'github', action, scope: 'acme/storefront' });
      const body = parseToolEnvelope(response);
      const setup = (body.error?.details as { connectionSetup: { setupUrls: string[]; recommendedSetupUrl?: string; credentialExample: string } }).connectionSetup;
      expect(setup.credentialExample).toBe('hv_connections provider="github" scope="acme/storefront" action="connect"');
      expect(setup.setupUrls).toEqual([]);
      expect(setup.recommendedSetupUrl).toBeUndefined();
      expect(body.hint).toContain(setup.credentialExample);
      const text = JSON.stringify(response.content);
      expect(text).not.toContain('github.com/settings/');
      expect(text).not.toMatch(/HYPERVIBE_GITHUB_TOKEN|read:packages/);
    });
  });

  it('uses selected-project context in the GitHub sign-in command without changing credential scope', async () => {
    const project = new ProjectRepository().create({
      name: 'storefront', defaultPlatform: 'railway', gitRemoteUrl: 'git@github.com:acme/storefront.git',
    });
    await withClient(async ({ call }) => {
      for (const action of ['describe', 'verify']) {
        const body = await call('hv_connections', { project: project.name, provider: 'github', action });
        const setup = (action === 'describe' ? body.data : body.error?.details).connectionSetup;
        expect(setup.credentialExample).toBe('hv_connections project="storefront" provider="github" action="connect"');
        expect(setup.scope).toBeUndefined();
        expect(JSON.stringify(body)).not.toContain('github.com/settings/');
      }
    });
  });

  it('bounds names and keeps credential-shaped labels and unreviewed URLs out of prefill', () => {
    const cloudflare = new URL(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.user, { project: 'x'.repeat(1500) }));
    expect(cloudflare.searchParams.get('name')!.length).toBe(120);
    expect(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.user, { project: 'github_pat_secretshouldnotbeemitted' })).toBe(CLOUDFLARE_TOKEN_URLS.user);
    expect(connectionSetupUrl('https://example.test/form?existing=true', { project: 'storefront' })).toBe('https://example.test/form?existing=true');
  });

  it('narrows the Cloudflare user template to verified resource IDs only', () => {
    const context = { scope: 'shop.example.com', accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32) };
    const user = new URL(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.user, context));
    expect(user.searchParams.get('zoneId')).toBe(context.zoneId);
    expect(user.searchParams.get('accountId')).toBe(context.accountId);
    const account = new URL(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.account, context));
    expect(account.searchParams.has('zoneId')).toBe(false);
    expect(account.searchParams.has('accountId')).toBe(false);
    const invalid = new URL(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.user, { ...context, zoneId: 'unverified' }));
    expect(invalid.searchParams.get('zoneId')).toBe('all');
  });

  it('does not ask for a GitHub key when Railway cannot see the repository', () => {
    const help = JSON.stringify(buildRailwayGitHubRepoAccessHelp('acme/storefront'));
    expect(help).toContain('https://github.com/apps/railway-app/installations/new');
    expect(help).not.toMatch(/settings\/tokens|HYPERVIBE_GITHUB_TOKEN|classic/);
  });

  it('gives a signed-in Railway app a labelled read:packages link in CI setup and apply blockers', () => {
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null,
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'synthetic-access', login: 'acme' }) }]);
    const context = { project: 'storefront', scope: 'acme/storefront' };
    const messages = [
      missingProviderSecretsMessage('railway', ['IMAGE_REGISTRY_TOKEN'], context),
      ...splitActionScopedConnectionBlocks([], [{
        id: 'ci:deploy', type: 'update', verified: true,
        resource: { kind: 'ci', name: 'deploy', provider: 'github' }, reason: 'Missing package-read role',
        metadata: { operation: 'githubActionsDeployBranch', provider: 'railway', missingProviderSecrets: ['IMAGE_REGISTRY_TOKEN'] },
      }], context).actionScopedBlocked.map(block => block.reason ?? ''),
    ];
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      const link = message.match(/https:\/\/github\.com\/settings\/tokens\/new\?[^\s)]+/)![0];
      const form = new URL(link);
      expect(form.searchParams.get('description')).toBe('storefront: HYPERVIBE_GITHUB_PACKAGES_TOKEN (read:packages)');
      expect(form.searchParams.get('scopes')).toBe('read:packages');
      expect(message).toContain('Railway needs one pasted GitHub key (read:packages) to pull the app\'s private image.');
      expect(message).toContain('https://docs.github.com/en/packages/');
      // The key goes on the sign-in, which has no scope.
      expect(message).toContain('hv_connections project="storefront" provider="github" action="connect" role="packageReadToken"');
    }
  });

  it('preserves the known Cloudflare account in the registrar credential form', () => {
    const accountId = 'a'.repeat(32);
    const repository = new ConnectionRepository();
    const connection = repository.create({
      provider: 'cloudflare', scope: 'storefront.example',
      credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'cfat_fake_test_credential', accountId }),
    });
    repository.updateStatus(connection.id, 'verified');
    const requirement = cloudflareRegistrarCredentialRequirement('storefront.example')!;
    const form = new URL(requirement.reason.match(/https:\/\/dash\.cloudflare\.com\/[^\s,]+/)![0]);
    expect(form.searchParams.get('name')).toBe('Hypervibe DNS and domains: storefront.example');
    expect(form.searchParams.get('accountId')).toBe(accountId);
    expect(form.searchParams.get('zoneId')).toBe('all');
    expect(requirement.reason).not.toContain('cfat_fake_test_credential');
    expect(requirement.reason).toContain('https://developers.cloudflare.com/');
    const accountForm = new URL(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.account, { accountId }));
    expect(accountForm.searchParams.has('accountId')).toBe(false);
    expect(accountForm.searchParams.has('zoneId')).toBe(false);
    const userForm = new URL(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.user, { accountId }));
    expect(userForm.searchParams.get('accountId')).toBe(accountId);
    expect(connectionSetupUrl(CLOUDFLARE_TOKEN_URLS.user, { accountId: 'not-a-native-id' })).toBe(CLOUDFLARE_TOKEN_URLS.user);
  });
});
