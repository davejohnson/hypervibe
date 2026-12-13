import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ACMClient, DescribeCertificateCommand, ListCertificatesCommand, ListTagsForCertificateCommand } from '@aws-sdk/client-acm';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { getSecretStore } from '../../adapters/secrets/secret-store.js';
import { parseEnginePlan, translateEnginePlan } from '../../adapters/engine/opentofu/plan-mapping.js';
import type { EngineConfiguration, EngineSegmentResult } from '../../domain/ports/infrastructure-engine.port.js';
import * as backend from '../../adapters/providers/aws/tofu/aws-engine.backend.js';
import * as setup from '../../adapters/providers/aws/aws-setup.client.js';
import { projectSpecSchema, type ProjectSpec } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { applyInfrastructureEngine } from '../infrastructure-engine.js';
import { awsBinding, planAwsInfrastructureEngine } from '../infrastructure-engine-aws.js';
import * as shared from '../engine-shared.js';

const accountId = '123456789012';
const region = 'eu-west-1';
const dns = { provider: 'aws', zone: { name: 'example.com', id: 'Z123', accountId } };
let directory: string;
beforeEach(() => {
  SqliteAdapter.resetInstance();
  directory = mkdtempSync(path.join(tmpdir(), 'hv-aws-hostnames-'));
  SqliteAdapter.getInstance(path.join(directory, 'db.sqlite')).migrate();
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '1');
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  SqliteAdapter.resetInstance(); rmSync(directory, { recursive: true, force: true });
});

it('plans and applies each certificate independently, preserving the original address and other bindings after retirement', async () => {
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'host-fixture', defaultPlatform: 'aws' });
  const env = ctx.repos.environments.create({ projectId: project.id, name: 'testing', platformBindings: {
    aws: { naming: 2, imageUri: '123456789012.dkr.ecr.eu-west-1.amazonaws.com/hv-host-fixture-testing:fixture1', webImageUri: '123456789012.dkr.ecr.eu-west-1.amazonaws.com/hv-host-fixture-testing:fixture2', imageHasDockerfile: true },
  } });
  const connection = ctx.repos.connections.create({ provider: 'aws', scope: project.name, credentialsEncrypted: getSecretStore().encryptObject({
    accountId, region, roleArn: 'arn:aws:iam::' + accountId + ':role/hypervibe/hypervibe-deploy', accessKeyId: 'LOCALACCESSKEY1234', secretAccessKey: 'private-local-secret-32-characters',
  }) });
  ctx.repos.connections.updateStatus(connection.id, 'verified');
  vi.spyOn(backend, 'awsEngineAuthentication').mockResolvedValue({ env: { AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: 'fixture', AWS_SESSION_TOKEN: 'fixture' }, redact: [] });
  vi.spyOn(setup, 'awsAccessCurrent').mockResolvedValue('current');
  type Values = { domain_name: string; tags_all: Record<string, string>; arn: string };
  const state = new Map<string, Values>();
  const pending = new Map<string, Map<string, Values>>();
  const inspectState = vi.fn(async ({ project }: { project: (doc: unknown) => unknown }) => ({
    ok: true, present: true, value: project({ values: { root_module: { resources: [...state].map(([address, values]) => ({
      mode: 'managed', type: 'aws_acm_certificate', address, values,
    })) } } }),
  }));
  const list = vi.spyOn(CloudFrontClient.prototype, 'send').mockResolvedValue({ DistributionList: { Quantity: 0, IsTruncated: false } } as never);
  const acm = vi.spyOn(ACMClient.prototype, 'send').mockImplementation(async command => {
    if (command instanceof ListCertificatesCommand) return { CertificateSummaryList: [...state.values()].map(v => ({ CertificateArn: v.arn, DomainName: v.domain_name })) };
    const native = [...state.values()].find(v => v.arn === (command.input as { CertificateArn?: string }).CertificateArn)!;
    if (command instanceof ListTagsForCertificateCommand) return { Tags: Object.entries(native.tags_all).map(([Key, Value]) => ({ Key, Value })) };
    if (command instanceof DescribeCertificateCommand) return { Certificate: { CertificateArn: native.arn, Status: 'PENDING_VALIDATION', Type: 'AMAZON_ISSUED',
      DomainName: native.domain_name, SubjectAlternativeNames: [native.domain_name], DomainValidationOptions: [{ DomainName: native.domain_name, ValidationMethod: 'DNS',
        ResourceRecord: { Name: '_token.' + native.domain_name, Type: 'CNAME', Value: '_target.acm-validations.aws' } }] } };
    throw new Error('Unexpected ACM command');
  });
  const plan = async ({ configuration, planId, state: identity }: { configuration: EngineConfiguration; planId: string; state: { environmentId: string } }) => {
    if (identity.environmentId !== env.id) return { ok: true, actions: [], blockers: [], unmanagedDeletes: [] };
    const desired = new Map<string, Values>();
    for (const file of Object.values(configuration.files) as { resource?: { aws_acm_certificate?: Record<string, { domain_name: string; tags: Record<string, string> }> } }[]) {
      for (const [key, certificate] of Object.entries(file.resource?.aws_acm_certificate ?? {})) {
        const address = 'aws_acm_certificate.' + key;
        desired.set(address, { domain_name: certificate.domain_name, tags_all: { 'hv-environment': env.id, 'managed-by': 'hypervibe', ...certificate.tags },
          arn: state.get(address)?.arn ?? 'arn:aws:acm:us-east-1:' + accountId + ':certificate/' + randomUUID() });
      }
    }
    pending.set(planId, desired);
    const changes = [...new Set([...state.keys(), ...desired.keys()])].map(address => ({
      mode: 'managed', address, type: 'aws_acm_certificate', change: { actions: [state.has(address) ? desired.has(address) ? 'no-op' : 'delete' : 'create'] },
    }));
    return { ok: true, ...translateEnginePlan({ provider: 'aws', configuration,
      parsed: parseEnginePlan(JSON.stringify({ format_version: '1.2', resource_changes: changes })),
      segment: { id: 'opentofu:' + planId, engine: 'opentofu', planDigest: 'fixture-digest', configurationDigest: 'fixture-config', engineVersion: '1.13.9', providerVersions: {} } }) };
  };
  const apply = vi.fn(async ({ planId, approvedAddresses }: { planId: string; approvedAddresses: string[] }): Promise<EngineSegmentResult> => {
    const desired = pending.get(planId)!;
    for (const address of approvedAddresses) {
      if (desired.has(address)) state.set(address, desired.get(address)!);
      else state.delete(address);
    }
    return { outcomes: Object.fromEntries(approvedAddresses.map(address => [address, 'succeeded'])), diagnostics: [] };
  });
  vi.spyOn(shared, 'openTofuEngine').mockResolvedValue({ inspectState, plan, apply } as never);
  const specFor = (hosts: string[]) => projectSpecSchema.parse({ version: 1, project: project.name, environments: { testing: {
    hosting: { provider: 'aws', region }, domain: 'example.com', domainService: 'web', dns,
    domains: hosts.map(domain => ({ domain, dns, service: domain.startsWith('api.') ? 'api' : 'web' })),
    services: { web: { startCommand: 'node web.js' }, api: { startCommand: 'node api.js' } },
  } } });
  const read = async (spec: ProjectSpec) => {
    const result = await planAwsInfrastructureEngine(ctx, { project, environmentName: 'testing', specRevision: 1, spec });
    if ('blocked' in result) throw new Error(result.blocked.join(' '));
    return result;
  };
  const run = async (spec: ProjectSpec, result: Awaited<ReturnType<typeof read>>) => {
    const outcome = await applyInfrastructureEngine(ctx, { project, specRevision: 1, spec, planId: result.planRunId, confirmActions: result.confirmActions });
    expect(outcome).toMatchObject({ kind: 'executed', result: { success: true } });
  };
  const single = specFor([]);
  const first = await read(single);
  // A plan reviewed on the previous release stored its sole hostname under domainReview.
  const saved = ctx.repos.runs.findById(first.planRunId)!.plan as { engine: { domainReviews: unknown[] } };
  const { domainReviews, ...engine } = saved.engine;
  ctx.repos.runs.updatePlan(first.planRunId, { ...saved, engine: { ...engine, domainReview: domainReviews[0] } });
  await run(single, first);
  const original = state.get('aws_acm_certificate.site');
  const multi = specFor(['www.example.com', 'api.example.com']);
  inspectState.mockClear(); acm.mockClear(); list.mockClear();
  const add = await read(multi);
  expect(inspectState).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledTimes(1);
  expect(acm.mock.calls.filter(([command]) => command instanceof ListCertificatesCommand)).toHaveLength(1);
  expect(add.confirmActions.sort()).toEqual(['domain:certificate:api.example.com', 'domain:certificate:www.example.com']);
  expect(Object.keys(add.domainObservations!).sort()).toEqual(['api.example.com', 'example.com', 'www.example.com']);
  await run(multi, add);
  const binding = () => awsBinding(ctx.repos.environments.findById(env.id)!);
  expect(binding().customDomains).toEqual(expect.arrayContaining([
    expect.objectContaining({ domain: 'www.example.com', serviceName: 'web' }), expect.objectContaining({ domain: 'api.example.com', serviceName: 'api' }),
  ]));
  const keepApi = specFor(['api.example.com']);
  const remove = await read(keepApi);
  expect(remove.confirmActions).toEqual(['domain:certificate:www.example.com']);
  const apiCert = [...state.values()].find(value => value.domain_name === 'api.example.com');
  await run(keepApi, remove);
  expect(state.size).toBe(2);
  expect([...state.values()]).toContainEqual(apiCert);
  expect(state.get('aws_acm_certificate.site')).toEqual(original);
  expect(binding().customDomains).toEqual([expect.objectContaining({ domain: 'api.example.com', serviceName: 'api' })]);
  expect(binding().customDomain?.domain).toBe('example.com');
  expect((await read(keepApi)).actions.every(action => action.type === 'noop')).toBe(true);

  // A provider failure can leave a reservation before the certificate exists. Release only that hostname.
  const retry = await read(multi);
  apply.mockResolvedValueOnce({ outcomes: {}, diagnostics: ['Fixture provider did not create a certificate.'] });
  const failed = await applyInfrastructureEngine(ctx, { project, spec: multi, specRevision: 1, planId: retry.planRunId, confirmActions: retry.confirmActions });
  expect(failed).toMatchObject({ kind: 'executed', result: { success: false } });
  expect(binding().customDomains?.some(route => route.domain === 'www.example.com')).toBe(true);
  const forget = await read(keepApi);
  expect(forget.confirmActions).toEqual(['aws-domain-forget:www.example.com']);
  await run(keepApi, forget);
  expect(binding().customDomains?.map(route => route.domain)).toEqual(['api.example.com']);
  expect(state.get('aws_acm_certificate.site')).toEqual(original);
});
