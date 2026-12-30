import '../providers.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { isProviderOnlyDeployEnvKey } from '../../domain/services/deploy-env-file.js';
import {
  connectionLocalEnvInputs,
  connectPageEnvKeys,
  connectionRecoveryDetails,
  connectionRecoveryHint,
  splitActionScopedConnectionBlocks,
} from '../apply-plan.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
} from '../../test/sendgrid-plugin-fixture.js';

describe('connection local env inputs', () => {
  // Package-key guidance reads saved GitHub connections; never the developer's own.
  let directory: string;
  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'hv-connection-local-env-'));
    vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
    SqliteAdapter.resetInstance();
    SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
    await registerCloudflarePluginForTest();
    await registerSendGridPluginForTest();
  });
  afterEach(() => {
    unregisterCloudflarePluginForTest();
    unregisterSendGridPluginForTest();
    vi.unstubAllEnvs(); SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true });
  });

  it('keeps every provider-declared local credential out of deploy env files', () => {
    const declared = providerRegistry.all().flatMap((provider) =>
      (provider.metadata.credentials?.localEnvInputs ?? []).map((input) => ({
        provider: provider.metadata.name,
        envKey: input.envKey,
      }))
    );

    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((input) => !isProviderOnlyDeployEnvKey(input.envKey))).toEqual([]);
  });

  it('writes no slot for a key Hypervibe takes on its local page, and keeps slots only a file can fill', () => {
    const slots = (provider: string, requiredCredentialKeys: string[]) =>
      connectionLocalEnvInputs([{ provider, requiredCredentialKeys }]).map((input) => input.envKey);

    expect(slots('github', ['apiToken'])).toEqual([]);
    expect(slots('github', ['apiToken', 'packageReadToken'])).toEqual([]);
    expect(slots('railway', ['apiToken'])).toEqual([]);
    expect(slots('sendgrid', ['apiKey'])).toEqual([]);
    expect(slots('cloudflare', ['apiToken'])).toEqual([]);
    expect(slots('cloudflare', ['registrarApiToken'])).toEqual(['CLOUDFLARE_REGISTRAR_API_TOKEN']);
    // The page takes only the token: a connection that also needs a file-only value keeps every slot its one file reference reads.
    expect(slots('cloudflare', ['apiToken', 'accountId'])).toEqual(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN']);
    expect(connectPageEnvKeys()).toEqual(['CLOUDFLARE_API_TOKEN', 'HYPERVIBE_GITHUB_PACKAGES_TOKEN', 'HYPERVIBE_RAILWAY_TOKEN', 'HYPERVIBE_SENDGRID_API_KEY']);
  });

  it('exposes safe role-specific slots and connect commands in recovery details', () => {
    const [setup] = connectionRecoveryDetails([{
      provider: 'github',
      scope: 'owner/repository',
      requiredCredentialKeys: ['apiToken', 'packageReadToken'],
    }], { project: 'example' }).connectionSetup;

    // GitHub access is the browser sign-in and the Railway image key is pasted on the local page: nothing to fill in a file.
    expect(setup.localEnvInputs).toBeUndefined();
    expect(setup.credentialExample).toBe('hv_connections project="example" provider="github" scope="owner/repository" action="connect"');
    expect(JSON.stringify(setup)).not.toContain('HYPERVIBE_GITHUB_TOKEN');
  });

  it('names each provider and role needed to set up missing deploy inputs', () => {
    const { actionScopedBlocked } = splitActionScopedConnectionBlocks([], [{
      id: 'ci:deploy',
      type: 'update',
      resource: { kind: 'ci', name: 'deploy', provider: 'github' },
      verified: true,
      reason: 'CI image credential is missing',
      metadata: {
        operation: 'githubActionsDeployBranch',
        provider: 'railway',
        missingProviderSecrets: ['RAILWAY_API_TOKEN', 'IMAGE_REGISTRY_TOKEN'],
      },
    }]);

    expect(actionScopedBlocked).toContainEqual(expect.objectContaining({
      provider: 'github',
      requiredCredentialKeys: ['apiToken', 'packageReadToken'],
    }));
    expect(actionScopedBlocked).toContainEqual(expect.objectContaining({ provider: 'railway', reason: expect.stringContaining('RAILWAY_API_TOKEN') }));
    expect(connectionLocalEnvInputs(actionScopedBlocked)).toEqual([]);
  });

  it('ignores an action-scoped connection block when its exact action is already a no-op', () => {
    const result = splitActionScopedConnectionBlocks([{
      provider: 'github',
      policy: 'action-scoped-if-independent-actions',
      actionIds: ['secret:github:repository:CI_TOKEN'],
      reason: 'GitHub is not connected',
    }], [{
      id: 'secret:github:repository:CI_TOKEN',
      type: 'noop',
      resource: { kind: 'secret', name: 'CI_TOKEN', provider: 'github' },
      verified: false,
      reason: 'Preserve accepted GitHub Actions secret because observation is unknown',
    }]);

    expect(result).toEqual({ hardBlocked: [], actionScopedBlocked: [] });
  });

  it('builds an executable value-free Cloudflare Registrar replacement command', () => {
    const [setup] = connectionRecoveryDetails([{
      provider: 'cloudflare',
      scope: 'example.com',
      requiredCredentialKeys: ['apiToken', 'accountId', 'registrarApiToken'],
    }], { project: 'example' }).connectionSetup;

    expect(setup.localEnvInputs?.map((input) => input.envKey)).toEqual([
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_REGISTRAR_API_TOKEN',
    ]);
    expect(setup.credentialExample).toBe(
      'hv_connections project="example" provider="cloudflare" scope="example.com" credentialsRef="dotenv:/absolute/path/.env" credentialsMap={"apiToken":"CLOUDFLARE_API_TOKEN","accountId":"CLOUDFLARE_ACCOUNT_ID","registrarApiToken":"CLOUDFLARE_REGISTRAR_API_TOKEN"}'
    );
  });

  it('uses structured credential roles rather than failure prose for package guidance', () => {
    const misleadingReason = connectionRecoveryHint([{
      provider: 'github',
      requiredCredentialKeys: ['apiToken'],
      reason: 'GHCR and IMAGE_REGISTRY_TOKEN appear in provider prose',
    }]);
    const packageRole = connectionRecoveryHint([{
      provider: 'github',
      requiredCredentialKeys: ['packageReadToken'],
      reason: 'Repository connection needs another credential',
    }]);

    // A sign-in has nothing to save, so the hint does not talk about files or keys.
    expect(misleadingReason).toContain('hv_connections provider="github" action="connect"');
    expect(misleadingReason).not.toMatch(/read:packages|dotenv|\/absolute\/path/);
    expect(packageRole).toContain('Railway needs one pasted GitHub key (read:packages)');
    // The key is pasted on the local page, so there is no file path to fill in.
    expect(packageRole).toContain('action="connect" role="packageReadToken"');
    expect(packageRole).not.toMatch(/dotenv|\/absolute\/path/);
  });
});
