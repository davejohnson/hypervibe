import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../test/imperative-fixture-provider.js';
import { expectActionableConnectionSetup, parseToolEnvelope } from './tool-result.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpCommandRegistrar } from '../../interfaces/mcp/adapter.js';
import { CommandRegistry } from '../../application/commands.js';
import { runCli } from '../../interfaces/cli/run.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { providerRegistry } from '../../domain/registry/provider.registry.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { ProjectRepository } from '../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../adapters/db/repositories/environment.repository.js';
import { ServiceRepository } from '../../adapters/db/repositories/service.repository.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { createToolContext } from '../../application/context.js';
import { registerHvObservabilityTools } from '../hv-observability.tools.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { adapterFactory } from '../../domain/services/adapter.factory.js';
import * as awsEngine from '../../application/infrastructure-engine-aws.js';
import { BatchGetBuildsCommand, BatchGetProjectsCommand, CodeBuildClient } from '@aws-sdk/client-codebuild';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CloudRunAdapter } from '../../adapters/providers/gcp/cloudrun.adapter.js';
import {
  registerSendGridPluginForTest,
  unregisterSendGridPluginForTest,
} from '../../test/sendgrid-plugin-fixture.js';
import {
  registerStripePluginForTest,
  unregisterStripePluginForTest,
  type StripePluginModule,
} from '../../test/stripe-plugin-fixture.js';

beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

let tempDir: string;
let stripePlugin: StripePluginModule;

beforeEach(async () => {
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
  SqliteAdapter.resetInstance();
  tempDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-hv-obs-'));
  SqliteAdapter.getInstance(path.join(tempDir, 'test.db')).migrate();
  await registerSendGridPluginForTest();
  stripePlugin = await registerStripePluginForTest();
});

afterEach(() => {
  unregisterSendGridPluginForTest();
  unregisterStripePluginForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  SqliteAdapter.resetInstance();
  rmSync(tempDir, { recursive: true, force: true });
});

async function makeClient() {
  const server = new McpServer({ name: 'hv-obs-test', version: '1.0.0' });
  registerHvObservabilityTools(createMcpCommandRegistrar(server), createToolContext());
  const client = new Client({ name: 'hv-obs-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args });
      return parseToolEnvelope(result) as Record<string, any>;
    },
    async text(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      return (result.content as Array<{type:string;text?:string}>).flatMap(entry => entry.type === 'text' ? [entry.text] : []).join('\n');
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

describe('hv_logs', () => {
  it('offers only addressable workloads when a worker has two targets during recovery', async () => {
    const project = new ProjectRepository().create({ name: 'readable-logs', defaultPlatform: 'cloudrun' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production',
      platformBindings: { provider: 'cloudrun', projectId: 'example-cloud', environmentId: 'us-west1',
        services: { future: {}, busy: { serviceId: 'old', workerPoolName: 'new' }, pool: { workerPoolName: 'worker-abc' } } } });
    const client = await makeClient();
    try {
      const result = await client.call('hv_logs', { project: project.name, env: 'production', source: 'service', service: 'busy' });
      expect(result).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', details: { available: ['pool'] } } });
    } finally { await client.close(); }
  });

  async function incidentClient() {
    const project = new ProjectRepository().create({ name: 'example-logs', defaultPlatform: 'cloudrun' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production',
      platformBindings: { provider: 'cloudrun', projectId: 'example-cloud', environmentId: 'us-west1',
        services: { web: { serviceId: 'web-prod', workloadKind: 'web' } } } });
    const adapter = new CloudRunAdapter();
    await adapter.connectProjectOperator('example-cloud', 'us-west1', 'deploy@example-cloud.iam.gserviceaccount.com',
      'runtime@example-cloud.iam.gserviceaccount.com', async () => ({ token: 'test', expiresAt: Date.now() + 300_000 }));
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter });
    return makeClient();
  }
  const service = { project: 'example-logs', env: 'production', service: 'web', source: 'service' };
  const interval = { since: '2026-11-01T01:00:00-07:00', until: '2026-11-01T01:05:00-07:00' };

  it('reads the requested Cloud Run interval even through an empty page, without exposing request URLs or client data', async () => {
    const t = await incidentClient();
    const pages: { filter: string; pageToken?: string }[] = [];
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      if (String(input).startsWith('https://run.googleapis.com/')) return Response.json({}, { status: 404 });
      expect(String(input)).toBe('https://logging.googleapis.com/v2/entries:list');
      pages.push(JSON.parse(String(init?.body)));
      if (pages.length === 1) return Response.json({ nextPageToken: 'second' });
      return Response.json({ entries: [{ timestamp: '2026-11-01T08:03:30Z', severity: 'ERROR',
        resource: { type: 'cloud_run_revision', labels: { project_id: 'example-cloud', location: 'us-west1', service_name: 'web-prod' } },
        httpRequest: { requestMethod: 'POST', status: 503, requestSize: '1024', responseSize: '23', latency: '1.25s',
          requestUrl: 'https://example.org/reset/private-value?email=private-value', remoteIp: '192.0.2.50', userAgent: 'private-agent' } }] });
    });
    try {
      const result = await t.call('hv_logs', { ...service, ...interval, errorsOnly: true, limit: 3 });
      expect(result.data).toMatchObject({ count: 1, window: { since: '2026-11-01T08:00:00.000Z', until: '2026-11-01T08:05:00.000Z' } });
      expect(result.data.logs[0].message).toBe('HTTP POST 503 · 1024 B in · 23 B out · 1.25s');
      expect(JSON.stringify(result)).not.toMatch(/private-value|192\.0\.2\.50|private-agent/);
      expect(pages).toHaveLength(2);
      expect(pages[1]).toMatchObject({ pageToken: 'second', filter: pages[0].filter });
      for (const clause of ['resource.labels.service_name="web-prod"', 'resource.labels.location="us-west1"', 'severity>=WARNING',
        'timestamp >= "2026-11-01T08:00:00.000Z"', 'timestamp < "2026-11-01T08:05:00.000Z"']) expect(pages[0].filter).toContain(clause);
    } finally { await t.close(); }
  });

  it.each([
    ['a different service', 'web-staging', '2026-11-01T08:01:00Z'],
    ['the exclusive end', 'web-prod', '2026-11-01T08:05:00Z'],
    ['a missing timestamp', 'web-prod', undefined],
  ])('rejects historical entries with %s', async (_reason, serviceName, timestamp) => {
    const t = await incidentClient();
    vi.stubGlobal('fetch', async () => Response.json({ entries: [{ timestamp, textPayload: 'outside-scope',
      resource: { type: 'cloud_run_revision', labels: { project_id: 'example-cloud', location: 'us-west1', service_name: serviceName } } }] }));
    try {
      const result = await t.call('hv_logs', { ...service, ...interval });
      expect(result.error.message).toContain('outside the requested workload or time window');
      expect(JSON.stringify(result)).not.toContain('outside-scope');
    } finally { await t.close(); }
  });

  it('reports a repeated Cloud Logging continuation as incomplete instead of an empty incident', async () => {
    const t = await incidentClient();
    const read = vi.fn(async () => Response.json({ nextPageToken: 'repeated' }));
    vi.stubGlobal('fetch', read);
    try {
      const result = await t.call('hv_logs', { ...service, ...interval });
      expect(result.error.message).toContain('Results are incomplete');
      expect(read).toHaveBeenCalledTimes(2);
    } finally { await t.close(); }
  });

  it('rejects a malformed response instead of reporting an empty incident', async () => {
    const t = await incidentClient();
    vi.stubGlobal('fetch', async () => Response.json(false));
    try {
      const result = await t.call('hv_logs', { ...service, ...interval });
      expect(result.error?.message).toContain('unreadable entry list');
    } finally { await t.close(); }
  });

  it('stops after the requested warning and preserves HTTP context for a platform error', async () => {
    const t = await incidentClient();
    let pages = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url !== 'https://logging.googleapis.com/v2/entries:list') return Response.json({}, { status: 404 });
      pages++;
      return Response.json({ entries: [{ severity: 'WARNING', timestamp: '2026-11-01T08:00:00.000Z',
        resource: { type: 'cloud_run_revision', labels: { project_id: 'example-cloud', location: 'us-west1', service_name: 'web-prod' } },
        textPayload: 'Instance unavailable.', httpRequest: { requestMethod: 'GET', status: 503, requestUrl: 'https://example.org/private-data' } }],
        nextPageToken: 'more' });
    });
    try {
      const result = await t.call('hv_logs', { ...service, ...interval, limit: 1, errorsOnly: true });
      expect(pages).toBe(1);
      expect(result.data.logs[0].message).toBe('HTTP GET 503 · Instance unavailable.');
      expect(JSON.stringify(result)).not.toContain('private-data');
    } finally { await t.close(); }
  });

  it('shows safe HTTP facts for an existing unfiltered call and omits malformed metadata', async () => {
    const t = await incidentClient();
    vi.stubGlobal('fetch', async (url: string) => url.startsWith('https://run.googleapis.com/') ? Response.json({}, { status: 404 })
      : Response.json({ entries: [{ timestamp: '2026-11-01T08:01:00Z', severity: 'WARNING',
        httpRequest: { requestMethod: 'private-data', status: 404, requestSize: 'private-data', latency: 'private-data' } }] }));
    try {
      const result = await t.call('hv_logs', service);
      expect(result.data.logs[0].message).toBe('HTTP 404');
      expect(result.data.window).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('private-data');
    } finally { await t.close(); }
  });

  it('prevents a bad Cloud Run window from silently reading current logs', async () => {
    const t = await incidentClient();
    const read = vi.fn();
    vi.stubGlobal('fetch', read);
    try {
      for (const range of [{ since: interval.since }, { ...interval, until: interval.since },
        { ...interval, since: '2026-11-01T08:00:01.123456Z' }, { ...interval, since: 'not a date' }]) {
        expect((await t.call('hv_logs', { ...service, ...range })).error?.code).toBe('VALIDATION');
      }
      expect(read).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it('reads the exact AWS image build before its first workload is created', async () => {
    const project = new ProjectRepository().create({ name: 'build-test', defaultPlatform: 'fixture-imperative', gitRemoteUrl: 'https://github.com/example/build-test' });
    const region = 'us-west-2';
    const accountId = '111122223333';
    const prefix = 'hv-build-test-preview';
    const deploymentId = prefix + '-images:003dd4cd-dcd6-4a7c-92f9-8cb07f5b78e3';
    const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'preview' });
    const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
      preview: { hosting: { provider: 'aws', region }, services: { web: {} } },
    } });
    vi.spyOn(SpecStore.prototype, 'preview').mockReturnValue(spec);
    const context = vi.spyOn(awsEngine, 'resolveAwsEngineContext').mockResolvedValue({
      prefix, connection: { accountId, region }, auth: { redact: ['synthetic-private-token'] }, credentials: {}, environment,
    } as never);
    const logGroup = '/hypervibe/' + prefix + '/builds';
    const logStream = 'the-build-log-stream';
    let owner = environment.id;
    const codebuild = vi.spyOn(CodeBuildClient.prototype, 'send').mockImplementation(async command => {
      if (command instanceof BatchGetProjectsCommand) {
        const arn = `arn:aws:codebuild:${region}:${accountId}:project/${prefix}-images`;
        expect(command.input).toEqual({ names: [arn] });
        return { projects: [{ arn, tags: [{ key: 'managed-by', value: 'hypervibe' }, { key: 'hv-environment', value: owner }] }] } as never;
      }
      if (!(command instanceof BatchGetBuildsCommand)) throw new Error('Unexpected CodeBuild request');
      expect(command.input).toEqual({ ids: [deploymentId] });
      return { builds: [{ id: deploymentId, arn: `arn:aws:codebuild:${region}:${accountId}:build/${deploymentId}`,
        projectName: prefix + '-images', buildStatus: 'FAILED', startTime: new Date('2026-12-04T01:00:00Z'),
        logs: { groupName: logGroup, streamName: logStream }, phases: [{ phaseType: 'BUILD', phaseStatus: 'FAILED', contexts: [{ statusCode: 'COMMAND_EXECUTION_ERROR', message: 'Docker exited' }] }],
      }] } as never;
    });
    const fakeNpmToken = 'npm_' + '0'.repeat(36);
    const logs = vi.spyOn(CloudWatchLogsClient.prototype, 'send').mockImplementation(async command => {
      if (!(command instanceof FilterLogEventsCommand)) throw new Error('Unexpected CloudWatch request');
      expect(command.input).toMatchObject({ logGroupName: logGroup, logStreamNames: [logStream] });
      return { events: [{ message: `Build error: synthetic-private-token ${fakeNpmToken}` }] } as never;
    });
    const client = await makeClient();
    const call = (id: string) => client.call('hv_logs', { project: project.name, env: 'preview', source: 'build', deploymentId: id });
    try {
      const accepted = await call(deploymentId);
      expect(accepted).toMatchObject({ ok: true, data: { provider: 'aws', status: 'FAILED', deploymentId } });
      expect(JSON.stringify(accepted.data)).toContain('Docker exited');
      expect(JSON.stringify(accepted.data)).toContain('Build error');
      expect(JSON.stringify(accepted)).not.toContain('synthetic-private-token');
      expect(JSON.stringify(accepted)).not.toContain(fakeNpmToken);
      expect(context).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ id: project.id }), environment.name, spec, undefined, { recoverImageRecord: false });
      owner = 'different-environment';
      expect((await call(deploymentId)).ok).toBe(false);
      expect((await call(deploymentId.replace(prefix, 'hv-other-app'))).ok).toBe(false);
      expect(codebuild).toHaveBeenCalledTimes(3);
      expect(logs).toHaveBeenCalledOnce();
    } finally { await client.close(); }
  });

  it('keeps application delivery separate from a provider-confirmed receipt for the same request', async () => {
    const project = new ProjectRepository().create({ name: 'receipt-trace', defaultPlatform: 'fixture-imperative', gitRemoteUrl: 'https://github.com/example/receipt-trace' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'production',
      platformBindings: { provider: 'fixture-imperative', services: { worker: { serviceId: 'worker-id' } } } });
    new ConnectionRepository().create({ provider: 'sendgrid', scope: 'example/receipt-trace',
      credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'synthetic-project-key' }) });
    const reference = 'b45ae515-422b-45e2-8aa5-60aaeb6f6c8f';
    const other = '5ce8bb38-c7f3-4905-8501-b5aad65a2ad9';
    const nonce = '9f34772a-bd77-4f21-8e21-70016fc2ff94';
    const messageId = 'synthetic-full-message-id';
    const markers = [`hv.trace ${other} sendgrid-receipt 1 other-message ${other}`, `hv.trace ${reference} delivered 2`];
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter: { readProviderLogs: async () => ({
      logs: markers.map((message, second) => ({ timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(), severity: 'info', message })),
    }) } as never });
    const args = { hv_reference: reference, hv_receipt_nonce: nonce, hv_project: project.name, hv_environment: 'production' };
    const receipt = { sg_message_id: messageId, custom_args: args, to_email: 'recipient@example.test', status: 'delivered',
      events: [{ event: 'delivered', timestamp: 1767225610, sg_message_id: messageId }] };
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://api.sendgrid.com/v3/logs/' + messageId);
      expect(init.method).toBe('GET');
      return Response.json(receipt);
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = await makeClient();
    const lookup = (verifyReceipt?: boolean) => client.call('hv_logs', {
      project: project.id, env: 'production', source: 'request', reference, ...(verifyReceipt && { verifyReceipt }),
    });
    try {
      expect((await lookup()).data).toMatchObject({ delivery: 'unknown', appReportedDelivery: 'delivered' });
      expect((await lookup(true)).data).toMatchObject({ delivery: 'unknown', receiptStatus: 'no_link' });
      expect(fetchMock).not.toHaveBeenCalled();
      markers.push(`hv.trace ${reference} sendgrid-receipt 2 ${messageId} ${nonce}`);
      expect((await lookup()).data.delivery).toBe('unknown');
      expect(fetchMock).not.toHaveBeenCalled();
      const linked = await lookup(true);
      expect(linked.data).toMatchObject({ delivery: 'delivered', appReportedDelivery: 'delivered',
        receipt: { provider: 'sendgrid', stage: 'delivered', at: '2026-01-01T00:00:10.000Z' } });
      expect(JSON.stringify(linked)).not.toMatch(/synthetic-full-message-id|recipient@|other-message|9f34772a/);
      receipt.status = 'processed';
      receipt.events[0]!.event = 'processed';
      expect((await lookup(true)).data).toMatchObject({ delivery: 'unknown', receipt: { stage: 'provider-accepted' } });
      receipt.status = 'bounced';
      receipt.events[0]!.event = 'bounce';
      expect((await lookup(true)).data).toMatchObject({ delivery: 'delivery-failed', receipt: { stage: 'delivery-failed' } });
      receipt.status = 'delivered';
      receipt.events[0]!.event = 'delivered';
      args.hv_reference = other;
      expect((await lookup(true)).data).toMatchObject({ delivery: 'unknown', receiptStatus: 'unverified' });
      args.hv_reference = reference;
      args.hv_receipt_nonce = other;
      expect((await lookup(true)).data.delivery).toBe('unknown');
      args.hv_receipt_nonce = nonce;
      args.hv_environment = 'staging';
      expect((await lookup(true)).data.delivery).toBe('unknown');
      args.hv_environment = 'production';
      receipt.events.push({ event: 'bounce', timestamp: 1767225611, sg_message_id: messageId });
      expect((await lookup(true)).data.delivery).toBe('unknown');
      markers.push(`hv.trace ${reference} sendgrid-receipt 3 second-message ${nonce}`);
      fetchMock.mockClear();
      expect((await lookup(true)).data).toMatchObject({ delivery: 'unknown', receiptStatus: 'ambiguous' });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { await client.close(); }
  });

  it('follows only the supplied support reference across a retry and preserves unknown delivery', async () => {
    const project = new ProjectRepository().create({ name: 'trace-test', defaultPlatform: 'fixture-imperative' });
    const environment = new EnvironmentRepository().create({ projectId: project.id, name: 'production',
      platformBindings: { provider: 'fixture-imperative', services: { web: { serviceId: 'w' }, worker: { serviceId: 'j' } } } });
    const reference = 'b45ae515-422b-45e2-8aa5-60aaeb6f6c8f';
    const other = '5ce8bb38-c7f3-4905-8501-b5aad65a2ad9';
    const readProviderLogs = vi.fn(async ({ serviceName, environment: scope }) => {
      expect(scope.id).toBe(environment.id);
      const rows = serviceName === 'web' ? [[reference, 'received', 1], [other, 'received', 1], [reference, 'queued', 1]] :
        [[reference, 'worker-failed', 1], [reference, 'worker-started', 2], [other, 'delivered', 1],
          [reference, 'provider-accepted', 2], [reference, 'delivered sensitive@example.test', 2]];
      return { logs: rows.map(([id, stage, attempt], i) => ({ timestamp: new Date(Date.UTC(2026, 0, 1, 1, serviceName === 'web' ? 1 : 2, i)).toISOString(),
        severity: 'info', message: ['hv.trace', id, stage, attempt].join(' ') })) };
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({ success: true, adapter: { readProviderLogs } as never });
    const client = await makeClient();
    try {
      const result = await client.call('hv_logs', { source: 'request', project: project.id, env: 'production', reference });
      expect(result.data.events.map((e: { stage: string }) => e.stage)).toEqual(['received', 'queued', 'worker-failed', 'worker-started', 'provider-accepted']);
      expect(result.data.lastObserved).toMatchObject({ stage: 'provider-accepted', attempt: 2 });
      expect(result.data.delivery).toBe('unknown');
      const text = await client.text('hv_logs', { source: 'request', project: project.id, env: 'production', reference });
      const registry = new CommandRegistry();
      registerHvObservabilityTools(registry, createToolContext());
      let cli = '';
      expect(await runCli(['logs','--project',project.name,'--env','production','--source','request','--reference',reference], {
        registry, initialize: false, io: { stdinIsTTY: false, readStdin: async () => '', confirm: async () => false, writeOut: line => { cli += line; }, writeErr: () => {} },
      })).toBe(0);
      for (const output of [cli,text]) {
        expect(output).toContain('5 request events');
        expect(output).toContain('provider-accepted');
        expect(output).not.toContain('0 log entries');
      }
      expect(JSON.stringify(result.data)).not.toContain('sensitive@example.test');
      expect(JSON.stringify(result.data)).not.toContain(other);
    } finally { await client.close(); }
  });
  it('keeps the reviewed email provider roster explicit for delivery diagnostics', () => {
    expect(providerRegistry.getByCategory('email').map((provider) => provider.metadata.name).sort()).toEqual(['sendgrid']);
  });

  it('reads SendGrid delivery evidence in explicit account scope without exposing a recipient', async () => {
    const project = new ProjectRepository().create({ name: 'sendgrid-logs-app', gitRemoteUrl: 'https://github.com/example/sendgrid-logs-app' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {} });
    new ConnectionRepository().create({ provider: 'sendgrid', scope: 'example/sendgrid-logs-app', credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'synthetic-project-key' }) });
    new ConnectionRepository().create({ provider: 'sendgrid', scope: 'example/unrelated', credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'synthetic-unrelated-key' }) });
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ messages: [{ sg_message_id: 'safe-message-id', status: 'dropped', to_email: 'recipient@example.test', reason: 'private reason' }] }));
    vi.stubGlobal('fetch', fetchMock);
    SqliteAdapter.getInstance().getDb().pragma('query_only = ON');
    const t = await makeClient();
    try {
      const result = await t.call('hv_logs', { project: project.name, env: 'staging', source: 'sendgrid', recipient: 'recipient@example.test', limit: 5 });
      expect(result).toMatchObject({ ok: true, data: {
        source: 'sendgrid', evidenceSource: 'sendgrid-email-logs-api', persisted: false,
        project: project.name, environment: 'staging', scope: { kind: 'provider-account', environmentAttribution: 'unverified' },
        messages: [{ messageId: 'safe-message-id', status: 'dropped' }],
      } });
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer synthetic-project-key');
      expect(result.warnings.join(' ')).toContain('account');
      expect(JSON.stringify(result)).not.toMatch(/recipient@|private reason|synthetic-project-key|synthetic-unrelated-key/);
      const registry = new CommandRegistry();
      registerHvObservabilityTools(registry, createToolContext());
      const logEvidence = providerRegistry.getMetadata('sendgrid')?.maturity?.integration?.emailLogs?.summary;
      expect(logEvidence).toContain('2026-10-15');
      let stdout = '';
      let stderr = '';
      const exitCode = await runCli(['logs', '--project', project.name, '--env', 'staging', '--source', 'sendgrid', '--recipient', 'recipient@example.test', '--limit', '5', '--json'], {
        registry, initialize: false, io: {
          stdinIsTTY: false, readStdin: async () => '', confirm: async () => false,
          writeOut: (text) => { stdout += text; }, writeErr: (text) => { stderr += text; },
        },
      });
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout).data).toMatchObject({ scope: result.data.scope, messages: result.data.messages });
      expect(stdout + stderr).not.toMatch(/recipient@|private reason|synthetic-project-key/);
    } finally { await t.close(); }
  });

  it('requires explicit SendGrid project and environment before reading', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const t = await makeClient();
    try {
      const result = await t.call('hv_logs', { source: 'sendgrid' });
      expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION', message: expect.stringContaining('explicit project and env') } });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it('keeps SendGrid denied access distinct from an empty message list', async () => {
    const project = new ProjectRepository().create({ name: 'sendgrid-denied-app' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {} });
    new ConnectionRepository().create({ provider: 'sendgrid', credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'synthetic-key' }) });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ errors: [{ message: 'recipient@example.test synthetic-key' }] }, { status: 403 })));
    const t = await makeClient();
    try {
      const result = await t.call('hv_logs', { project: project.name, env: 'staging', source: 'sendgrid' });
      expect(result).toMatchObject({ ok: false, error: { code: 'PROVIDER_ERROR', details: { category: 'access_denied', status: 403 } } });
      expect(JSON.stringify(result)).not.toMatch(/recipient@|synthetic-key|upgrade|purchase/i);
    } finally { await t.close(); }
  });

  it('never borrows another project connection to read SendGrid history', async () => {
    const project = new ProjectRepository().create({ name: 'sendgrid-no-access', gitRemoteUrl: 'https://github.com/example/sendgrid-no-access' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {} });
    new ConnectionRepository().create({ provider: 'sendgrid', scope: 'example/unrelated', credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'synthetic-unrelated-key' }) });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const t = await makeClient();
    try {
      const result = await t.call('hv_logs', { project: project.name, env: 'staging', source: 'sendgrid' });
      expect(result).toMatchObject({ ok: false, error: { code: 'MISSING_CONNECTION' } });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it('preserves safe SendGrid validation metadata through the command boundary', async () => {
    const project = new ProjectRepository().create({ name: 'sendgrid-shape-app' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {} });
    new ConnectionRepository().create({ provider: 'sendgrid', credentialsEncrypted: getSecretStore().encryptObject({ apiKey: 'synthetic-key' }) });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ sg_message_id: 'safe-message-id', events: [{ timestamp: 'recipient@example.test' }] })));
    const t = await makeClient();
    try {
      const result = await t.call('hv_logs', { project: project.name, env: 'staging', source: 'sendgrid', messageId: 'safe-message-id' });
      expect(result).toMatchObject({ ok: false, error: { code: 'PROVIDER_ERROR', details: {
        category: 'invalid_response', validation: { stage: 'events', reason: 'schema', fields: ['events.*.timestamp'] },
      } } });
      expect(JSON.stringify(result)).not.toMatch(/recipient@|synthetic-key/);
    } finally { await t.close(); }
  });

  it('returns project-scoped hosting setup before reading provider logs', async () => {
    const project = new ProjectRepository().create({
      name: 'provider-logs-app',
      defaultPlatform: 'fixture-imperative',
      gitRemoteUrl: 'https://github.com/davejohnson/provider-logs-app',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'fixture-imperative', services: { web: { serviceId: 'svc-web' } } },
    });
    const t = await makeClient();
    const result = await t.call('hv_logs', { project: project.name, env: 'staging', source: 'service' });

    expect(result.error.code).toBe('MISSING_CONNECTION');
    expectActionableConnectionSetup(result.error.details.connectionSetup, {
      provider: 'fixture-imperative',
      project: project.name,
      scope: 'davejohnson/provider-logs-app',
    });
    await t.close();
  });

  it('returns a provider error with the failed operation and network cause', async () => {
    const project = new ProjectRepository().create({
      name: 'provider-error-app',
      defaultPlatform: 'fixture-imperative',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'project-1',
        environmentId: 'environment-1',
        services: { worker: { serviceId: 'service-1' } },
      },
    });
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND backboard.railway.app'), {
      code: 'ENOTFOUND',
    });
    const fetchError = Object.assign(new TypeError('fetch failed'), { cause });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        readProviderLogs: vi.fn(async () => { throw fetchError; }),
      } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      service: 'worker',
      source: 'service',
      errorsOnly: true,
      limit: 50,
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'PROVIDER_ERROR',
        details: {
          provider: 'fixture-imperative',
          operation: 'service log read',
          message: 'fetch failed',
          cause: 'getaddrinfo ENOTFOUND backboard.railway.app',
          causeCode: 'ENOTFOUND',
        },
      },
    });
    expect(result.error.message).toContain('fixture-imperative service log read failed');
    await t.close();
  });

  it('returns environment-scoped Stripe setup before reading webhook status', async () => {
    const project = new ProjectRepository().create({ name: 'stripe-setup-app' });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'fixture-imperative', services: {} },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { workloadKind: 'web' } },
          payments: {
            stripe: {
              services: ['web'],
              credentials: { secretKeyEnvVar: 'STRIPE_SECRET_KEY' },
            },
          },
        },
      },
    }));
    const t = await makeClient();
    const result = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      source: 'stripe-webhooks',
    });

    expect(result.error.code).toBe('MISSING_CONNECTION');
    expectActionableConnectionSetup(result.error.details.connectionSetup, {
      provider: 'stripe',
      project: project.name,
      scope: 'staging',
    });
    await t.close();
  });

  it('errors when the environment is missing', async () => {
    new ProjectRepository().create({ name: 'obs-app' });
    const t = await makeClient();
    const result = await t.call('hv_logs', { project: 'obs-app', env: 'staging', source: 'service' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    await t.close();
  });

  it('hints at hv_apply when no services are bound', async () => {
    const project = new ProjectRepository().create({ name: 'obs-empty-app' });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'fixture-imperative', projectId: 'rp-1', services: {} },
    });
    const t = await makeClient();
    const result = await t.call('hv_logs', { project: 'obs-empty-app', env: 'staging', source: 'service' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.hint).toContain('hv_apply');
    await t.close();
  });

  it('reports stripe-webhooks errors as structured envelopes', async () => {
    const t = await makeClient();
    const result = await t.call('hv_logs', { source: 'stripe-webhooks' });
    expect(result.ok).toBe(false);
    expect(result.error.message).toContain('Stripe');
    await t.close();
  });

  it('reads Stripe webhooks through the selected environment-scoped connection', async () => {
    const project = new ProjectRepository().create({ name: 'stripe-observability-app' });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: { provider: 'fixture-imperative', services: {} },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'fixture-imperative' },
          services: { web: { workloadKind: 'web' } },
          payments: {
            stripe: {
              environment: 'production',
              services: ['web'],
              credentials: { secretKeyEnvVar: 'STRIPE_SECRET_KEY' },
            },
          },
        },
      },
    }));

    const connections = new ConnectionRepository();
    const global = connections.create({
      provider: 'stripe',
      credentialsEncrypted: getSecretStore().encryptObject({ secretKey: 'sk_test_global' }),
    });
    connections.updateStatus(global.id, 'verified');
    const production = connections.create({
      provider: 'stripe',
      scope: 'production',
      credentialsEncrypted: getSecretStore().encryptObject({ secretKey: 'sk_live_production' }),
    });
    connections.updateStatus(production.id, 'verified');
    const listWebhooks = vi.spyOn(stripePlugin.StripeAdapter.prototype, 'listWebhookEndpoints').mockResolvedValue([{
      id: 'we_live',
      url: 'https://example.com/stripe',
      status: 'enabled',
      enabled_events: ['invoice.paid'],
      created: 1,
      description: 'Production webhook',
      metadata: {},
    }]);

    const t = await makeClient();
    const result = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      source: 'stripe-webhooks',
      mode: 'live',
    });
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      project: project.name,
      environment: 'staging',
      stripeEnvironment: 'production',
      mode: 'live',
      webhooks: [{ id: 'we_live', enabledEvents: 1 }],
    });
    expect(listWebhooks).toHaveBeenCalledWith('live');

    const mismatch = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      source: 'stripe-webhooks',
      mode: 'sandbox',
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error.code).toBe('VALIDATION');

    const foreignSelector = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      source: 'stripe-webhooks',
      service: 'web',
    });
    expect(foreignSelector.ok).toBe(true);
    expect(foreignSelector.warnings).toEqual([
      'Ignored option for hv_logs source="stripe-webhooks": service. The requested read still completed.',
    ]);
    await t.close();
  });

  it('uses limit as a build-log tail and warns instead of failing on harmless extra selectors', async () => {
    const project = new ProjectRepository().create({
      name: 'build-log-app',
      defaultPlatform: 'fixture-imperative',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'project-1',
        environmentId: 'environment-1',
        services: { web: { serviceId: 'service-1' } },
      },
    });
    const readProviderBuildLogs = vi.fn(async () => ({
      deploymentId: 'deployment-1',
      buildLogs: 'install\nbuild\ntest\ndeploy',
    }));
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: { readProviderBuildLogs } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      service: 'web',
      source: 'build',
      deploymentId: 'deployment-1',
      limit: 2,
      errorsOnly: true,
    });

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      source: 'build',
      deploymentId: 'deployment-1',
      buildLogs: 'test\ndeploy',
      lineCount: 4,
      returnedLines: 2,
      truncated: true,
    });
    expect(result.warnings).toEqual([
      'Ignored option for hv_logs source="build": errorsOnly. The requested read still completed.',
    ]);
    expect(readProviderBuildLogs).toHaveBeenCalledWith(expect.objectContaining({
      serviceName: 'web',
      deploymentId: 'deployment-1',
    }));
    await t.close();
  });

  it('does not count a build log terminal newline as an empty tail line', async () => {
    const project = new ProjectRepository().create({
      name: 'newline-build-log-app',
      defaultPlatform: 'fixture-imperative',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'project-1',
        environmentId: 'environment-1',
        services: { web: { serviceId: 'service-1' } },
      },
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        readProviderBuildLogs: vi.fn(async () => ({
          deploymentId: 'deployment-1',
          buildLogs: 'install\nbuild\n',
        })),
      } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      source: 'build',
      limit: 1,
    });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      buildLogs: 'build',
      lineCount: 2,
      returnedLines: 1,
      truncated: true,
    });
    await t.close();
  });

  it('applies errorsOnly to Railway service logs and enforces the requested output limit', async () => {
    const project = new ProjectRepository().create({
      name: 'filtered-service-log-app',
      defaultPlatform: 'fixture-imperative',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'project-1',
        environmentId: 'environment-1',
        services: { web: { serviceId: 'service-1' } },
      },
    });
    const readProviderLogs = vi.fn(async () => ({
      deploymentId: 'deployment-1',
      deploymentStatus: 'SUCCESS',
      logs: [
        { timestamp: '2026-09-03T00:00:00.000Z', severity: 'info', message: 'listening' },
        { timestamp: '2026-09-03T00:00:01.000Z', severity: 'error', message: 'request failed' },
        { timestamp: '2026-09-03T00:00:02.000Z', severity: 'warn', message: 'retry failed' },
        { timestamp: '2026-09-03T00:00:03.000Z', severity: 'error', message: 'provider over-returned' },
      ],
    }));
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: { readProviderLogs } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      service: 'web',
      source: 'service',
      limit: 2,
      errorsOnly: true,
    });

    expect(result.ok).toBe(true);
    expect(readProviderLogs).toHaveBeenCalledWith(expect.objectContaining({
      serviceName: 'web',
      limit: 500,
      errorsOnly: true,
    }));
    expect(result.data.logs).toEqual([
      { timestamp: '2026-09-03T00:00:02.000Z', severity: 'warn', message: 'retry failed' },
      { timestamp: '2026-09-03T00:00:03.000Z', severity: 'error', message: 'provider over-returned' },
    ]);
    await t.close();
  });

  it('does not broaden an unknown service selector to all deployments', async () => {
    const project = new ProjectRepository().create({
      name: 'deployment-service-selector-app',
      defaultPlatform: 'fixture-imperative',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        projectId: 'project-1',
        environmentId: 'environment-1',
        services: { web: { serviceId: 'service-1' } },
      },
    });
    const listProviderDeployments = vi.fn(async () => []);
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: { listProviderDeployments } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_logs', {
      project: project.name,
      env: 'staging',
      service: 'typo',
      source: 'deployments',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({
      code: 'NOT_FOUND',
      details: { available: ['web'] },
    });
    expect(listProviderDeployments).not.toHaveBeenCalled();
    await t.close();
  });
});

describe('hv_health', () => {
  it('warns when project selectors are irrelevant to an explicit URL health check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    const t = await makeClient();
    const result = await t.call('hv_health', {
      url: 'https://example.com/health',
      project: 'ignored-project',
      env: 'staging',
      service: 'web',
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      'Ignored options for hv_health with explicit url: project, env, service. The requested read still completed.',
    ]);
    await t.close();
  });

  it('surfaces failing checks with a logs hint', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    const t = await makeClient();
    const result = await t.call('hv_health', { url: 'https://example.com/health' });
    expect(result.ok).toBe(true);
    expect(result.data.check.ok).toBe(false);
    expect(result.hint).toContain('hv_logs');
    await t.close();
  });

  it('errors when the service has no URL binding', async () => {
    const project = new ProjectRepository().create({ name: 'health-app' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: { provider: 'fixture-imperative', services: {} } });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    const t = await makeClient();
    const result = await t.call('hv_health', { project: 'health-app', env: 'staging', service: 'web' });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('NOT_FOUND');
    await t.close();
  });

  it('checks the selected primary endpoint when a preview is named production', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    const project = new ProjectRepository().create({ name: 'primary-health' });
    new ServiceRepository().create({ projectId: project.id, name: 'web', buildConfig: {}, envVarSpec: {} });
    const services = { production: 'web', storefront: 'shop' };
    for (const [name, service] of Object.entries(services)) {
      new EnvironmentRepository().create({ projectId: project.id, name, platformBindings: {
        provider: 'fixture-imperative', services: { [service]: { serviceId: 'svc-' + name, url: `https://${name}.example.com` } },
      } });
    }
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1, project: project.name, primaryEnvironment: 'storefront',
      environments: Object.fromEntries(Object.entries(services).map(([name, service]) => [name, { hosting: { provider: 'fixture-imperative' }, services: { [service]: {} } }])),
    }));
    const t = await makeClient();
    try {
      const check = await t.call('hv_health', { project: project.name });
      expect(check.data?.baseUrl).toBe('https://storefront.example.com');
      const preview = await t.call('hv_health', { project: project.name, env: 'production' });
      expect(preview.data?.baseUrl).toBe('https://production.example.com');
    } finally { await t.close(); }
  });

  it('checks a repo-backed service without a cached service row or provider connection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    const project = new ProjectRepository().create({ name: 'fresh-clone-health' });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'fixture-imperative',
        services: {
          web: { serviceId: 'svc-web', url: 'https://web.example.com' },
        },
      },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'fixture-imperative' },
          services: {
            web: {
              workloadKind: 'web',
              public: true,
              healthCheckPath: '/healthz',
            },
          },
        },
      },
    }));

    const t = await makeClient();
    const result = await t.call('hv_health', {
      project: project.name,
      env: 'staging',
      service: 'web',
    });

    expect(result.ok).toBe(true);
    expect(result.data.service).toBe('web');
    expect(result.data.baseUrl).toBe('https://web.example.com');
    expect(result.data.check.url).toBe('https://web.example.com/healthz');
    expect(result.data.check.ok).toBe(true);
    await t.close();
  });

  it('checks only the bound public service for a menu refresh, without a project-wide deployment read', async () => {
    const request = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', request);
    const project = new ProjectRepository().create({ name: 'menu-health' });
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {
      provider: 'cloudrun', services: { api: { serviceId: 'api', url: 'https://api.example.com' },
        private: { serviceId: 'private', url: 'https://private.example.com' } },
    } });
    new SpecStore().replace(project, projectSpecSchema.parse({ version: 1, project: project.name, environments: {
      staging: { hosting: { provider: 'cloudrun' }, domain: 'shop.example.com', domainService: 'web',
        services: { web: {}, other: {}, api: { healthCheckPath: '/ready' }, private: { public: false }, mail: { workloadKind: 'worker' } } },
    } }));
    const t = await makeClient();
    const check = (service: string) => t.call('hv_health', { project: project.name, env: 'staging', service, publicEndpointOnly: true });
    const api = await check('api');
    expect(api.data?.check?.url).toBe('https://api.example.com/ready');
    expect(api.data).not.toHaveProperty('deploymentHealth');
    for (const service of ['private', 'other', 'mail', 'web']) expect((await check(service)).ok).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    await t.close();
  });

  it('checks a declared domain without a provider-specific URL binding', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    const project = new ProjectRepository().create({ name: 'domain-health' });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        services: {
          web: { serviceId: 'cloudrun-web' },
        },
      },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun' },
          services: {
            web: {
              workloadKind: 'web',
              public: true,
              healthCheckPath: '/healthz',
            },
          },
          domain: 'staging.example.com',
        },
      },
    }));

    const t = await makeClient();
    const result = await t.call('hv_health', {
      project: project.name,
      env: 'staging',
      service: 'web',
    });

    expect(result.ok).toBe(true);
    expect(result.data.baseUrl).toBe('https://staging.example.com');
    expect(result.data.check.url).toBe('https://staging.example.com/healthz');
    await t.close();
  });

  it('surfaces production deployment failures after a successful staging endpoint check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok', { status: 200 })));
    const project = new ProjectRepository().create({
      name: 'cross-environment-health',
      defaultPlatform: 'fixture-imperative',
    });
    for (const environment of ['staging', 'production']) {
      new EnvironmentRepository().create({
        projectId: project.id,
        name: environment,
        platformBindings: {
          provider: 'fixture-imperative',
          services: {
            web: {
              serviceId: `${environment}-web`,
              url: `https://${environment}.example.com`,
            },
            worker: { serviceId: `${environment}-worker` },
          },
        },
      });
    }
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: Object.fromEntries(['staging', 'production'].map((environment) => [
        environment,
        {
          hosting: { provider: 'fixture-imperative' },
          services: {
            web: { workloadKind: 'web', public: true, healthCheckPath: '/health' },
            worker: { workloadKind: 'worker' },
          },
          deploy: environment === 'production'
            ? { strategy: 'manual' }
            : { strategy: 'branch', trigger: 'ci', branch: 'main' },
        },
      ])),
    }));
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'fixture-imperative',
        getDeployStatus: async (_environment: unknown, serviceId: string) => ({
          status: serviceId.startsWith('production-') ? 'CRASHED' : 'deployed',
        }),
      } as never,
    });

    const t = await makeClient();
    const result = await t.call('hv_health', {
      project: project.name,
      env: 'staging',
      service: 'web',
    });

    expect(result.ok).toBe(true);
    expect(result.data.check.ok).toBe(true);
    expect(result.data.deploymentHealth.state).toBe('failed');
    expect(result.data.deploymentHealth.failures).toEqual([
      { environment: 'production', provider: 'fixture-imperative', service: 'web', status: 'CRASHED' },
      { environment: 'production', provider: 'fixture-imperative', service: 'worker', status: 'CRASHED' },
    ]);
    expect(result.hint).toContain('production/web');
    await t.close();
  });

  it('authenticates private Cloud Run web service checks with an OIDC identity token without leaking the token', async () => {
    const request = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer secret-oidc-token-123');
      return new Response(JSON.stringify({ status: 'ok', trace: 'secret-oidc-token-123' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-trace': 'secret-oidc-token-123' },
      });
    });
    vi.stubGlobal('fetch', request);
    const project = new ProjectRepository().create({
      name: 'private-cloudrun-health',
      defaultPlatform: 'cloudrun',
    });
    const serviceUrl = 'https://transcoder-7aae2f0da4-ccwf67k3ja-uc.a.run.app';
    new ServiceRepository().create({ projectId: project.id, name: 'transcoder', buildConfig: { healthCheckPath: '/stale' }, envVarSpec: {} });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'sequence-papercut-stg',
        environmentId: 'us-central1',
        services: {
          transcoder: { serviceId: 'transcoder-7aae2f0da4', url: serviceUrl },
        },
      },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpProjectId: 'sequence-papercut-stg', region: 'us-central1' },
          services: {
            transcoder: { workloadKind: 'web', public: false, healthCheckPath: '/health' },
          },
        },
      },
    }));
    const engineIdToken = vi.fn(async () => 'secret-oidc-token-123');
    let observed: { status: string; url?: string } = { status: 'deployed', url: serviceUrl };
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'cloudrun',
        engineIdToken,
        getDeployStatus: async () => observed,
      } as never,
    });

    const t = await makeClient();
    try {
      const result = await t.call('hv_health', {
        project: project.name,
        env: 'staging',
        service: 'transcoder',
      });
      expect(result.ok).toBe(true);
      expect(engineIdToken).toHaveBeenCalledTimes(1);
      expect(engineIdToken).toHaveBeenCalledWith(serviceUrl);
      expect(request).toHaveBeenCalledTimes(1);
      expect(String(request.mock.calls[0]?.[0])).toBe(`${serviceUrl}/health`);
      expect(result.data.check.ok).toBe(true);
      expect(result.data.check.status).toBe(200);
      expect(JSON.stringify(result)).not.toContain('secret-oidc-token-123');
      for (const observation of [{ status: 'deployed', url: 'https://other.a.run.app' }, { status: 'unknown', url: serviceUrl }, { status: 'deployed' }]) {
        observed = observation;
        const changed = await t.call('hv_health', { project: project.name, env: 'staging', service: 'transcoder' });
        expect(changed.data.check.ok).toBe(false);
        expect(engineIdToken).toHaveBeenCalledTimes(1);
        expect(request).toHaveBeenCalledTimes(1);
      }
    } finally {
      await t.close();
    }
  });

  it('fails loudly without calling the endpoint unauthenticated when OIDC token minting fails for a private Cloud Run service', async () => {
    const request = vi.fn(async () => new Response('forbidden', { status: 403 }));
    vi.stubGlobal('fetch', request);
    const project = new ProjectRepository().create({
      name: 'private-cloudrun-health-fail',
      defaultPlatform: 'cloudrun',
    });
    const serviceUrl = 'https://transcoder-fail-uc.a.run.app';
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'sequence-papercut-stg',
        environmentId: 'us-central1',
        services: {
          transcoder: { serviceId: 'transcoder-fail', url: serviceUrl },
        },
      },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpProjectId: 'sequence-papercut-stg', region: 'us-central1' },
          services: {
            transcoder: { workloadKind: 'web', public: false, healthCheckPath: '/health' },
          },
        },
      },
    }));
    const engineIdToken = vi.fn(async () => {
      throw new Error('could not mint OIDC identity token for private health check (HTTP 403).');
    });
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'cloudrun',
        engineIdToken,
        getDeployStatus: async () => ({ status: 'deployed', url: serviceUrl }),
      } as never,
    });

    const t = await makeClient();
    try {
      const result = await t.call('hv_health', {
        project: project.name,
        env: 'staging',
        service: 'transcoder',
      });
      expect(result.ok).toBe(true);
      expect(request).not.toHaveBeenCalled();
      expect(result.data.check.ok).toBe(false);
      expect(result.data.check.status).toBeUndefined();
      expect(result.data.check.error).toContain('OIDC identity token');
      expect(result.data.check.error).toContain('HTTP 403');
      expect(result.hint).toContain('hv_connections');
    } finally {
      await t.close();
    }
  });

  it('never mints or attaches a Cloud Run OIDC token for explicit url checks', async () => {
    const request = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBeNull();
      return new Response('ok', { status: 200 });
    });
    vi.stubGlobal('fetch', request);
    const project = new ProjectRepository().create({
      name: 'explicit-url-no-oidc',
      defaultPlatform: 'cloudrun',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'sequence-papercut-stg',
        environmentId: 'us-central1',
        services: {
          transcoder: { serviceId: 'transcoder', url: 'https://transcoder-uc.a.run.app' },
        },
      },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpProjectId: 'sequence-papercut-stg', region: 'us-central1' },
          services: {
            transcoder: { workloadKind: 'web', public: false, healthCheckPath: '/health' },
          },
        },
      },
    }));
    const adapterSpy = vi.spyOn(adapterFactory, 'getProviderAdapter');

    const t = await makeClient();
    try {
      const result = await t.call('hv_health', {
        url: 'https://transcoder-uc.a.run.app/health',
        project: project.name,
        env: 'staging',
        service: 'transcoder',
      });
      expect(result.ok).toBe(true);
      expect(result.data.check.ok).toBe(true);
      expect(adapterSpy).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      await t.close();
    }
  });

  it('does not mint a Cloud Run service-audience OIDC token for gcpIap-protected private services', async () => {
    const request = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBeNull();
      return new Response('redirect', { status: 302 });
    });
    vi.stubGlobal('fetch', request);
    const project = new ProjectRepository().create({
      name: 'iap-cloudrun-health',
      defaultPlatform: 'cloudrun',
    });
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'staging',
      platformBindings: {
        provider: 'cloudrun',
        projectId: 'sequence-papercut-stg',
        environmentId: 'us-central1',
        services: {
          admin: { serviceId: 'admin', url: 'https://admin-uc.a.run.app' },
        },
      },
    });
    new SpecStore().replace(project, projectSpecSchema.parse({
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'cloudrun', gcpProjectId: 'sequence-papercut-stg', region: 'us-central1' },
          services: {
            admin: { workloadKind: 'web', public: false, gcpIap: true, healthCheckPath: '/health' },
          },
        },
      },
    }));
    const engineIdToken = vi.fn(async () => 'should-not-be-called');
    vi.spyOn(adapterFactory, 'getProviderAdapter').mockResolvedValue({
      success: true,
      adapter: {
        name: 'cloudrun',
        engineIdToken,
        getDeployStatus: async () => ({ status: 'deployed' }),
      } as never,
    });

    const t = await makeClient();
    try {
      const result = await t.call('hv_health', {
        project: project.name,
        env: 'staging',
        service: 'admin',
      });
      expect(result.ok).toBe(true);
      expect(engineIdToken).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(1);
      expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/redirect.*app/i)]));
    } finally {
      await t.close();
    }
  });
});
