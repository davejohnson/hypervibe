import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';
import * as dnsAccess from '../../adapters/dns-observation/connections.js';
import * as discover from '../../adapters/dns-observation/discover-zone.js';
import * as awsSetup from '../../adapters/providers/aws/aws-setup.client.js';
import * as infrastructure from '../infrastructure-engine.js';
import * as handoff from '../domain-handoff.js';
import * as handoffGuard from '../../domain/services/domain-handoff-guard.js';

const gcpBootstrap = vi.fn();
const connectAzure = vi.fn();
const resolveAzureConnection = vi.fn();
const connectAws = vi.fn();
const resolveAwsEngineContext = vi.fn();
vi.mock('../../domain/services/gcp-bootstrap.service.js', () => ({ runGcpBootstrap: gcpBootstrap }));
vi.mock('../azure-connect.js', () => ({ connectAzure }));
vi.mock('../infrastructure-engine-azure.js', async (original) => ({ ...(await original<object>()), resolveAzureConnection }));
vi.mock('../aws-connect.js', () => ({ connectAws }));
vi.mock('../infrastructure-engine-aws.js', async (original) => ({ ...(await original<object>()), resolveAwsEngineContext }));

const { launchEnvironment, estimateAwsMonthlyCost, estimateAzureMonthlyCost } = await import('../launch.js');

const setupPreviewId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const project = { id: 'p1', name: 'demo' } as never;
const ctx = { repos: { projects: { findById: () => undefined }, environments: { findByProjectAndName: () => undefined } } } as never;
const environment = (provider: 'aws' | 'azure' | 'cloudrun', extra: Record<string, unknown> = {}) => ({
  hosting: { provider, engine: 'opentofu' }, envVars: {}, services: { web: { workloadKind: 'web' } }, ...extra,
});
const launch = (provider: 'aws' | 'azure' | 'cloudrun', name = 'dev', extra: Record<string, unknown> = {}, params: Record<string, unknown> = {}) =>
  launchEnvironment(ctx, { project, spec: { environments: { [name]: environment(provider, extra) } } as never, specRevision: 1, environmentName: name, ...params });

describe('hv_launch on AWS and Azure', () => {
  beforeEach(async () => {
    for (const mock of [gcpBootstrap, connectAzure, resolveAzureConnection, connectAws, resolveAwsEngineContext]) mock.mockReset();
    await registerCloudflarePluginForTest();
  });
  afterEach(() => {
    unregisterCloudflarePluginForTest();
  });

  it('stops a new app before billing or sign-in when the requested locations conflict', async () => {
    const adapter = vi.spyOn(infrastructure, 'engineGcpAdapter').mockResolvedValue(undefined);
    gcpBootstrap.mockResolvedValue({ success: true, target: { projectId: 'demo-shop' }, openBillingAccounts: [{ name: 'billingAccounts/example' }] });
    await expect(launch('cloudrun', 'shop', { hosting: { provider: 'cloudrun', allowedRegions: ['northamerica-northeast1'] } }))
      .resolves.toMatchObject({ status: 'blocked', message: expect.stringContaining('allowedRegions') });
    resolveAzureConnection.mockReturnValue({ blocked: 'No access' });
    connectAzure.mockResolvedValue({ status: 'needs_approval', changes: [] });
    await expect(launch('azure', 'shop', { hosting: { provider: 'azure', region: 'northeurope' },
      storage: { photos: { type: 'bucket', provider: 'azureblob', region: 'canadaeast', injectInto: ['web'] } } }))
      .resolves.toMatchObject({ status: 'blocked', message: expect.stringContaining('photos') });
    adapter.mockRestore();
    expect(gcpBootstrap).not.toHaveBeenCalled();
    expect(connectAzure).not.toHaveBeenCalled();
  });

  it('returns the public app address for a new live site after release', async () => {
    resolveAwsEngineContext.mockResolvedValue({ credentials: {}, connection: { accountId: '123456789012' } });
    const planner = vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue({ actions: [] } as never);
    const release = vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [
      { service: 'web', status: 'released', message: 'verified', url: 'https://app.example.org' },
    ] } as never);
    try {
      const result = await launch('aws', 'demo', { production: true });
      expect(result).toMatchObject({ status: 'live', primaryUrl: 'https://app.example.org' });
    } finally { release.mockRestore(); planner.mockRestore(); }
  });

  it('plans AWS resource-only monitoring on an existing connection without requiring the GitHub workload role', async () => {
    resolveAwsEngineContext.mockResolvedValue({ credentials: {}, connection: { accountId: '123456789012' } });
    const access = vi.spyOn(awsSetup, 'awsAccessCurrent').mockResolvedValue({ unknown: 'Should not need workload OIDC.' });
    const planner = vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue({ blocked: ['Reached native infrastructure planning.'] });
    try {
      const result = await launch('aws', 'dev', { services: {}, alarms: true });
      expect(result).toMatchObject({ status: 'blocked', message: 'Reached native infrastructure planning.' });
      expect(access).not.toHaveBeenCalled();
    } finally { access.mockRestore(); planner.mockRestore(); }
  });

  it('keeps service URLs when a service is named custom or edge', async () => {
    resolveAwsEngineContext.mockResolvedValue({ credentials: {}, connection: { accountId: '123456789012' } });
    const access = vi.spyOn(awsSetup, 'awsAccessCurrent').mockResolvedValue('current');
    const dnsAccessCheck = vi.spyOn(dnsAccess, 'resolveDnsConnection').mockResolvedValue({} as never);
    const planner = vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue({
      actions: [], customDomains: [{ name: domain, status: 'serving' }],
    } as never);
    const services = { web: { workloadKind: 'web' }, custom: { workloadKind: 'web' }, edge: { workloadKind: 'web' } };
    const urls = Object.fromEntries(Object.keys(services).map(name => [name, `https://${name}.provider.example`]));
    const release = vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({
      results: Object.entries(urls).map(([service, url]) => ({ service, url, status: 'released', message: 'verified' })), applyRunId: 'release',
    });
    const edge = vi.spyOn(handoff, 'publicEdgeStatus').mockResolvedValue({
      state: 'serving', publicUrl: 'https://edge.example.org', service: 'web', nativeOrigin: urls.web!,
    });
    const completedTransfer = vi.spyOn(handoffGuard, 'domainHandoffBlocker').mockReturnValue(undefined);
    try {
      const site = { services, domain, domainService: 'web', dns };
      expect(await launch('aws', 'site', site)).toMatchObject({ status: 'live', primaryUrl: `https://${domain}`, urls });
      expect(await launch('aws', 'site', { ...site, edgeDomain: { hostname: 'edge.example.org', service: 'web', fromEnvironment: 'old' } }))
        .toMatchObject({ status: 'live', primaryUrl: 'https://edge.example.org', urls });
    } finally { completedTransfer.mockRestore(); edge.mockRestore(); release.mockRestore(); planner.mockRestore(); dnsAccessCheck.mockRestore(); access.mockRestore(); }
  });

  it('connects AWS through its own sign-in, never Google Cloud setup', async () => {
    resolveAwsEngineContext.mockResolvedValue({ blocked: 'no access' });
    connectAws.mockResolvedValueOnce({ status: 'waiting', url: 'http://127.0.0.1:1/aws', message: 'Sign in' });
    await expect(launch('aws')).resolves.toEqual({ status: 'needs_connection', provider: 'aws', url: 'http://127.0.0.1:1/aws', message: 'Sign in' });
    connectAws.mockResolvedValueOnce({ status: 'needs_approval', setupPreviewId, accountId: '123456789012', region: 'us-west-2', signedInAs: 'me', changes: [], message: 'Approve' });
    await expect(launch('aws')).resolves.toMatchObject({ status: 'needs_access', accessId: 'aws-setup', grants: { accountId: '123456789012' } });
    expect(connectAws.mock.lastCall?.[0]).not.toHaveProperty('approveAccountId');
    await expect(launch('aws', 'dev', {}, { approveAccess: ['aws-setup'] })).resolves.toMatchObject({ status: 'blocked', message: expect.stringMatching(/awsAccountId/) });
    connectAws.mockResolvedValueOnce({ status: 'failed', message: 'nope' });
    await launch('aws', 'dev', {}, { approveAccess: ['aws-setup'], awsAccountId: '123456789012', setupPreviewId });
    expect(connectAws).toHaveBeenLastCalledWith(expect.objectContaining({ approveAccountId: '123456789012', setupPreviewId }));
    expect(gcpBootstrap).not.toHaveBeenCalled();
  });

  it('continues to a separate www plan only when the canonical site is serving', async () => {
    const { registerHvLaunchTools } = await import('../../tools/hv-launch.tools.js');
    const { CommandRegistry } = await import('../commands.js');
    const { SpecStore } = await import('../../domain/spec/spec.store.js');
    const site = environment('aws', { domain: 'example.org',
      dns: { provider: 'cloudflare', zone: { id: 'zone', accountId: 'owner', name: 'example.org' } } });
    const saved = vi.spyOn(SpecStore.prototype, 'get').mockReturnValue({
      spec: { environments: { shop: site } }, revision: 1, source: { kind: 'local' },
    } as never);
    resolveAwsEngineContext.mockResolvedValue({ credentials: {}, connection: { accountId: '123456789012' } });
    const access = vi.spyOn(awsSetup, 'awsAccessCurrent').mockResolvedValue('current');
    const dnsCheck = vi.spyOn(dnsAccess, 'resolveDnsConnection').mockResolvedValue({} as never);
    const planner = vi.spyOn(infrastructure, 'planInfrastructureEngine');
    const release = vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [
      { service: 'web', status: 'released', message: 'verified', url: 'https://service.example.org' },
    ] } as never);
    try {
      const commands = new CommandRegistry();
      registerHvLaunchTools(commands, Object.assign({}, ctx, { resolveProjectOrThrow: () => project }));
      for (const status of ['pending', 'serving']) {
        planner.mockResolvedValue({ actions: [], customDomains: [{ name: 'example.org', status }] } as never);
        const reply = await commands.execute('hv_launch', { project: 'demo', env: 'shop' });
        expect(reply.data).toMatchObject({ status: 'live' });
        if (status === 'pending') {
          expect(reply.data).not.toHaveProperty('suggestedCall');
          expect(reply.hint).toContain('pending');
        } else {
          expect(reply.data).toMatchObject({ suggestedCall: { command: 'hv_plan',
            input: { project: 'demo', env: 'shop', scope: 'domain-redirects' } } });
          expect(reply.agentInstruction?.action).toBe('continue');
          expect(reply.hint).toContain('www.example.org');
        }
      }
    } finally { saved.mockRestore(); access.mockRestore(); dnsCheck.mockRestore(); planner.mockRestore(); release.mockRestore(); }
  });

  it('shows the role authority and setup cost in the registered AWS launch approval', async () => {
    const { registerHvLaunchTools } = await import('../../tools/hv-launch.tools.js');
    const { CommandRegistry } = await import('../commands.js');
    const { SpecStore } = await import('../../domain/spec/spec.store.js');
    const access = 'Setup costs nothing. This role can read sensitive data on existing resources.';
    resolveAwsEngineContext.mockResolvedValue({ blocked: 'no access' });
    connectAws.mockResolvedValueOnce({ status: 'needs_approval', setupPreviewId, accountId: '123456789012', region: 'us-east-1',
      signedInAs: 'operator', changes: [], message: access });
    const dev = environment('aws', { hosting: { provider: 'aws', region: 'us-east-1', allowedRegions: ['us-east-1'] } });
    const spec = vi.spyOn(SpecStore.prototype, 'get').mockReturnValue({ spec: { environments: { dev } },
      revision: 1, source: { kind: 'local' } } as never);
    try {
      const commands = new CommandRegistry();
      registerHvLaunchTools(commands, Object.assign({}, ctx, { resolveProjectOrThrow: () => project }));
      const reply = await commands.execute('hv_launch', { project: 'demo', env: 'dev' });
      expect(reply.data).toMatchObject({ status: 'needs_access', access, grants: { setupPreviewId } });
      expect(reply.warnings).toContainEqual(expect.stringMatching(/dev.*us-east-1.*Parameter Store/));
      expect(reply.hint).toContain(setupPreviewId);
      for (const instruction of [reply.hint, reply.agentInstruction?.message]) {
        expect(instruction).toContain('data.access');
        expect(instruction).toMatch(/read, change or delete/i);
        expect(instruction).toMatch(/each proposed change and the setup cost/i);
      }
    } finally { spec.mockRestore(); }
  });

  it.each(['aws', 'azure'] as const)('launches the live app on %s independently of its label', async provider => {
    const resolve = provider === 'aws' ? resolveAwsEngineContext : resolveAzureConnection;
    const connect = provider === 'aws' ? connectAws : connectAzure;
    resolve.mockReturnValue({ blocked: 'no access' });
    connect.mockResolvedValue({ status: 'waiting', url: 'http://localhost/sign-in', message: 'Sign in' });
    for (const name of ['production', 'staging', 'storefront']) {
      await expect(launch(provider, name, { production: true })).resolves.toMatchObject({ status: 'needs_connection', provider });
    }
  });

  it.each(['aws', 'azure'] as const)('refuses %s environments it cannot finish before connecting anything', async (provider) => {
    await expect(launch(provider, 'staging', { production: false, deploy: { strategy: 'branch' } })).resolves.toMatchObject({ status: 'blocked', message: expect.stringMatching(/gitRemoteUrl/) });
    await expect(launch(provider, 'dev', { deploy: { strategy: 'branch' } })).resolves.toMatchObject({ status: 'blocked', message: expect.stringMatching(/gitRemoteUrl/) });
    expect(connectAzure).not.toHaveBeenCalled();
    expect(connectAws).not.toHaveBeenCalled();
    expect(gcpBootstrap).not.toHaveBeenCalled();
  });

  it.each(['aws', 'azure'] as const)('refuses private %s branch health before access setup', async (provider) => {
    await expect(launch(provider, 'dev', { deploy: { strategy: 'branch' }, services: { web: { workloadKind: 'web', public: false } } }))
      .resolves.toMatchObject({ status: 'blocked', message: expect.stringMatching(/Private web CI/) });
    expect(connectAzure).not.toHaveBeenCalled(); expect(connectAws).not.toHaveBeenCalled();
  });
  it.each(['aws', 'azure'] as const)('refuses %s branch release commands before access setup', async (provider) => {
    await expect(launch(provider, 'dev', { deploy: { strategy: 'branch' }, services: { web: { releaseCommand: 'npm run migrate' } } }))
      .resolves.toMatchObject({ status: 'blocked', message: expect.stringMatching(/Release-command migrations/) });
    expect(connectAzure).not.toHaveBeenCalled(); expect(connectAws).not.toHaveBeenCalled();
  });

  it('admits distinct AWS web commands and proceeds to the ordinary access check', async () => {
    resolveAwsEngineContext.mockResolvedValue({ blocked: 'no access' });
    connectAws.mockResolvedValueOnce({ status: 'needs_approval', setupPreviewId, accountId: '123456789012', changes: [] });
    const dev = environment('aws', { deploy: { strategy: 'branch' }, services: {
      api: { workloadKind: 'web', startCommand: 'node api.js' }, admin: { workloadKind: 'web', startCommand: 'node admin.js' },
    } });
    await expect(launch('aws', 'dev', {}, { spec: { gitRemoteUrl: 'https://github.com/fixture/demo.git', environments: { dev } } }))
      .resolves.toMatchObject({ status: 'needs_access', accessId: 'aws-setup' });
    expect(connectAws).toHaveBeenCalled();
  });

  it('connects Azure through its own sign-in and stops at each choice the person makes', async () => {
    resolveAzureConnection.mockReturnValue({ blocked: 'no access' });
    connectAzure.mockResolvedValueOnce({ status: 'needs_subscription', message: 'Which one?', subscriptions: [{ subscriptionId: 's1', displayName: 'Pay-As-You-Go', state: 'Enabled' }] });
    await expect(launch('azure')).resolves.toEqual({ status: 'needs_subscription', message: 'Which one?', subscriptions: [{ subscriptionId: 's1', displayName: 'Pay-As-You-Go' }] });

    connectAzure.mockResolvedValueOnce({ status: 'needs_approval', setupPreviewId, subscriptionId: 's1', subscriptionName: 'Pay-As-You-Go', location: 'eastus2', signedInAs: 'me', changes: [], message: 'Approve' });
    await expect(launch('azure', 'dev', {}, { azureSubscriptionId: 's1' })).resolves.toMatchObject({ status: 'needs_access', accessId: 'azure-setup', grants: { subscriptionId: 's1', setupPreviewId } });
    expect(connectAzure).toHaveBeenLastCalledWith(expect.objectContaining({ subscriptionId: 's1' }));
    expect(connectAzure.mock.lastCall?.[0]).not.toHaveProperty('approved');

    await expect(launch('azure', 'dev', {}, { approveAccess: ['azure-setup'] })).resolves.toMatchObject({ status: 'blocked', message: expect.stringMatching(/azureSubscriptionId/) });
    connectAzure.mockResolvedValueOnce({ status: 'failed', message: 'Test stopped after confirmation' });
    await launch('azure', 'dev', {}, { approveAccess: ['azure-setup'], azureSubscriptionId: 's1', setupPreviewId });
    expect(connectAzure).toHaveBeenLastCalledWith(expect.objectContaining({ approved: true, subscriptionId: 's1', setupPreviewId }));
    expect(gcpBootstrap).not.toHaveBeenCalled();
  });

  const domain = 'shop.example.org';
  const dns = { provider: 'aws' as const, zone: { id: 'Z42', accountId: '123456789012', name: 'example.org' } };

  it.each(['aws', 'azure', 'cloudrun'] as const)('discovers DNS for the selected hostname before %s hosting access', async provider => {
    const discovery = vi.spyOn(discover, 'discoverDnsZone').mockResolvedValue({ dns });
    try {
      await expect(launch(provider, 'shop', { domain })).resolves.toMatchObject({ status: 'needs_dns', dns, hostname: domain });
      await expect(launch(provider, 'shop', { domain, dns, domains: [{ domain: 'api.example.org' }] }))
        .resolves.toMatchObject({ status: 'needs_dns', dns, hostname: 'api.example.org' });
      expect(discovery.mock.lastCall?.[1]).toBe('api.example.org');
      expect(gcpBootstrap).not.toHaveBeenCalled();
      expect(connectAws).not.toHaveBeenCalled();
    } finally { discovery.mockRestore(); }
  });

  it('discovers an additional hostname’s DNS when the primary domain uses registration', async () => {
    const discovery = vi.spyOn(discover, 'discoverDnsZone').mockResolvedValue({ dns });
    try {
      const primary = { domain: 'example.org', domainRegistration: { register: true, provider: 'cloudflare' },
        dns: { provider: 'cloudflare', zone: { id: 'primary-zone', accountId: 'account', name: 'example.org' } } };
      await expect(launch('cloudrun', 'shop', { ...primary, domains: [{ domain: 'shop.example.net' }] }))
        .resolves.toMatchObject({ status: 'needs_dns', hostname: 'shop.example.net' });
      expect(discovery.mock.lastCall?.[1]).toBe('shop.example.net');
    } finally { discovery.mockRestore(); }
  });

  it.each(['aws', 'azure'] as const)('only publishes a %s custom URL after positive hostname verification', async provider => {
    resolveAwsEngineContext.mockResolvedValue({ credentials: {}, connection: { accountId: '123456789012' } });
    resolveAzureConnection.mockReturnValue({ connection: {} });
    const access = vi.spyOn(awsSetup, 'awsAccessCurrent').mockResolvedValue('current');
    const dnsAccessCheck = vi.spyOn(dnsAccess, 'resolveDnsConnection').mockResolvedValue({} as never);
    const saved = { planRunId: 'noop', environmentName: 'shop', specRevision: 1, actions: [], warnings: [], confirmActions: [] };
    const planner = vi.spyOn(infrastructure, 'planInfrastructureEngine').mockResolvedValue(saved);
    const release = vi.spyOn(infrastructure, 'releaseEngineServices').mockResolvedValue({ results: [
      { status: 'released', service: 'web', url: 'https://provider.example.net' } as never,
    ], applyRunId: 'release' });
    try {
      const suggestedDns = { ...dns, adoptRecords: [{ id:'owned-traffic-record',name:domain,type:'A' as const,values:['192.0.2.5'] }] };
      planner.mockResolvedValueOnce({blocked:['Save the exact DNS record before reviewing traffic.'],suggestedDns});
      expect(await launch(provider, 'shop', {domain,dns})).toMatchObject({status:'needs_dns',hostname:domain,dns:suggestedDns});
      expect(release).not.toHaveBeenCalled();
      const names = ['example.org', 'www.example.org', 'api.example.org'];
      const site = { domain: names[0], domainService: 'web', dns, domains: [
        { domain: names[1], dns }, { domain: names[2], dns, service: 'backend' },
      ], services: { web: { workloadKind: 'web' }, backend: { workloadKind: 'web' } } };
      planner.mockResolvedValueOnce({ ...saved, customDomains: names.map(name => ({ name, status: name === names[0] ? 'pending' : 'serving' })) });
      expect(await launch(provider, 'shop', site)).toMatchObject({
        status: 'live', primaryUrl: 'https://provider.example.net',
        domains: names.map(name => ({ name, status: name === names[0] ? 'certificate_pending' : 'serving' })),
      });
      const alias = { domain, dns };
      const other = { domain: 'other.example.org', dns };
      const providerUrl = 'https://provider.example.net';
      for (const [domains, primaryUrl] of [
        [[alias], `https://${domain}`],
        [[alias, other], providerUrl],
      ] as const) {
        planner.mockResolvedValueOnce({ ...saved, customDomains: domains.map(({ domain: name }) => ({ name, status: 'serving' })) });
        const result = await launch(provider, 'shop', { domains });
        expect(result).toMatchObject({ status: 'live', primaryUrl });
        expect(result).not.toHaveProperty('domain');
      }
      planner.mockResolvedValueOnce({ ...saved, customDomains: [{ name: domain, status: 'serving' }] });
      const multiple = await launch(provider, 'shop', { services: site.services, domains: [{ ...alias, service: 'backend' }] });
      expect(multiple).toMatchObject({ status: 'live' });
      expect(multiple).not.toHaveProperty('primaryUrl');
      for (const status of [undefined, 'pending', 'serving'] as const) {
        planner.mockResolvedValueOnce({ ...saved, ...(status && { customDomain: { name: domain, status } }) });
        const result = await launch(provider, 'shop', { domain, dns });
        expect(result).toMatchObject({ status: 'live', domain: { name: domain, status: status === 'serving' ? 'serving' : 'certificate_pending' } });
        if (result.status === 'live') expect(result.urls.custom).toBe(status === 'serving' ? 'https://shop.example.org' : undefined);
      }
    } finally { access.mockRestore(); dnsAccessCheck.mockRestore(); planner.mockRestore(); release.mockRestore(); }
  });

  it('prices AWS with AWS resources', () => {
    const lines = estimateAwsMonthlyCost(environment('aws', { database: { provider: 'rds' } }) as never).map((line) => line.item).join('\n');
    expect(lines).toMatch(/Fargate, always running/);
    expect(lines).toMatch(/Aurora/);
    expect(lines).not.toMatch(/Cloud Run|Cloud SQL/);
  });

  it('prices fixed Azure workers separately from workers with a queue-based scale rule', () => {
    const lines = estimateAzureMonthlyCost(environment('azure', { services: {
      fixed: { workloadKind: 'worker' }, queue: { workloadKind: 'worker', onDemand: { pendingWorkQuery: 'SELECT 1' } },
    } }) as never);
    expect(lines).toContainEqual({ item: 'Worker fixed (always on)', estimate: expect.stringContaining('$5–$20 per month for 1 replica'), fixedMonthlyUsd: 5 });
    expect(lines).toContainEqual({ item: 'Worker queue (on demand)', estimate: expect.stringContaining('$0') });
  });

  it('prices Azure with Azure resources', () => {
    const lines = estimateAzureMonthlyCost(environment('azure', { database: { provider: 'postgres' } }) as never).map((line) => line.item).join('\n');
    expect(lines).toMatch(/Container App/);
    expect(lines).toMatch(/B1ms/);
    expect(lines).not.toMatch(/Cloud Run|Cloud SQL/);
  });
});
