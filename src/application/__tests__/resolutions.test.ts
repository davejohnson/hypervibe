import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { CommandRegistry } from '../commands.js';
import { createCommandContext } from '../context.js';
import { PlanService, type EnvironmentPlan } from '../../domain/plan/plan.service.js';
import { SpecStore } from '../../domain/spec/spec.store.js';
import * as dnsHosting from '../dns-hosting.js';
import { registerCoreTools } from '../../tools/core.tools.js';
import { removedPushDeployNotice } from '../../domain/services/workflow-deploy-notice.js';
import { formatCommandResult } from '../presentation.js';
import {
  commandError,
  commandSuccess,
  formatCommandEnvelope,
} from '../results.js';
import {
  appliedContractMismatchResolutions,
  dnsPlanBlockResolutions,
  missingDelegatedInputResolutions,
  removedPushDeployResolutions,
} from '../resolutions.js';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../test/imperative-fixture-provider.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-resolutions-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
  registerImperativeFixtureProvider();
});

afterEach(() => {
  unregisterImperativeFixtureProvider();
  vi.restoreAllMocks();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

describe('structured CommandEnvelope resolutions', () => {
  it('omits resolutions when not supplied so existing envelopes stay unchanged', () => {
    const ok = commandSuccess({ status: 'in-sync' }, { hint: 'Nothing to do.' });
    expect(ok).not.toHaveProperty('resolutions');
    expect(formatCommandEnvelope(ok)).not.toContain('OPTIONS');

    const err = commandError('VALIDATION', 'Plain validation error.');
    expect(err).not.toHaveProperty('resolutions');
  });

  it('includes and redacts structured resolutions on keys and string fields, and renders through presentation', () => {
    const env = commandError('VALIDATION', 'Blocked on configuration.', {
      resolutions: {
        kind: 'missing_input',
        options: [
          {
            label: 'Supply configuration',
            effect: 'Never leak ghp_1234567890abcdefghijklmnopqrstuvwxyz1234 in prose',
            command: 'hv_spec',
            specPatch: {
              apiToken: 'super-secret-value-123',
              environments: { staging: { deploy: { autoDeploy: true } } },
            },
          },
        ],
      },
    });
    expect(env.resolutions?.kind).toBe('missing_input');
    expect(env.resolutions?.options[0]?.specPatch).toEqual({
      apiToken: '[redacted]',
      environments: { staging: { deploy: { autoDeploy: true } } },
    });
    expect(env.resolutions?.options[0]?.effect).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz1234');
    const rendered = formatCommandEnvelope(env);
    expect(rendered).toContain('🧭  OPTIONS (missing input)');
    expect(rendered).toContain('1. Supply configuration —');
    expect(rendered).toContain('Run: hv_spec');
    expect(rendered).not.toContain('super-secret-value-123');
    expect(rendered).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyz1234');

    const presented = formatCommandResult('hv_plan', env);
    expect(presented).toContain('🧭  OPTIONS (missing input)');
    expect(env.resolutions?.options).toHaveLength(1);
  });

  it('builds safe, schema-valid options for applied contract mismatch, push-deploy removal, DNS blocks, and missing inputs', () => {
    const mismatch = appliedContractMismatchResolutions('production', { includeRollbackOption: true });
    expect(mismatch.kind).toBe('policy');
    expect(mismatch.options.map((o) => o.command)).toEqual([
      'hv_plan env="production"',
      'hv_rollback env="production"',
    ]);

    // Does not strip production: false from production environments; preserves confirmActions.
    const pushNotice = removedPushDeployResolutions('production', 'plan-123', {
      confirmActions: ['ci:github-actions:production:deploy-branch'],
    });
    expect(pushNotice.kind).toBe('policy');
    expect(pushNotice.options[0]?.specPatch).toEqual({
      environments: {
        production: {
          deploy: { autoDeploy: true },
        },
      },
    });
    expect(pushNotice.options[1]?.command).toBe(
      'hv_apply planId="plan-123" confirmActions=["ci:github-actions:production:deploy-branch"]'
    );

    // Omits autoDeploy option when promoteFrom is configured.
    const promotedNotice = removedPushDeployResolutions('production', 'plan-123', {
      hasPromoteFrom: true,
    });
    expect(promotedNotice.options).toHaveLength(1);
    expect(promotedNotice.options[0]?.command).toBe('hv_apply planId="plan-123"');

    const dnsMissing = dnsPlanBlockResolutions(
      'staging',
      ['Choose the DNS provider and exact zone in environment.dns.'],
      { serviceNames: ['web'] }
    );
    expect(dnsMissing.kind).toBe('missing_input');
    expect(dnsMissing.options.map((o) => o.command)).toEqual([
      'hv_spec',
      'hv_plan env="staging" services=["web"]',
    ]);

    const delegated = missingDelegatedInputResolutions('staging', ['STRIPE_KEY'], {
      credentialRequestInput: { env: 'staging', planId: 'plan-456' },
      liveKeys: ['STRIPE_KEY'],
    });
    expect(delegated.kind).toBe('missing_input');
    expect(delegated.options.length).toBe(3);
    expect(delegated.options[1]?.command).toContain('hv_cloud_requests');
    expect(delegated.options[2]?.command).toContain('acceptLiveSecrets');
  });

  it('attaches structured resolutions on hv_plan for removed push-deploy notices, missing inputs, and DNS blocks while respecting hard-block precedence', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'resolutions-tool-app', defaultPlatform: 'fixture-hosting' });
    const environment = ctx.repos.environments.create({ projectId: project.id, name: 'staging' });
    const store = new SpecStore();
    store.replace(project, {
      version: 1,
      project: project.name,
      environments: {
        staging: {
          hosting: { provider: 'fixture-hosting' },
          domain: 'staging.example.com',
          services: { web: {} },
        },
      },
    });
    const spec = store.get(project)!;
    const run = ctx.repos.runs.create({
      projectId: project.id,
      environmentId: environment.id,
      type: 'plan',
      plan: {
        kind: 'hv_plan',
        scope: 'full',
        environmentName: 'staging',
        specRevision: spec.revision,
        observedFingerprint: null,
        actions: [],
      },
    });
    const registry = new CommandRegistry();
    registerCoreTools(registry, ctx);

    const basePlan: EnvironmentPlan = {
      planRunId: run.id,
      scope: 'full',
      environmentName: 'staging',
      specRevision: spec.revision,
      verified: true,
      observed: null,
      actions: [
        {
          id: 'service:web',
          type: 'update',
          resource: { kind: 'service', name: 'web', provider: 'railway' },
          verified: true,
          reason: 'Update web service',
        },
      ],
      unmanaged: [],
      warnings: [],
      inputRequired: [],
      blocked: [],
    };

    // 1. Removed push-deploy notice in workflow action reason (as produced by managed CI planner) triggers removedPushDeployResolutions.
    const notice = removedPushDeployNotice(
      'on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n',
      'on:\n  workflow_dispatch:\n',
      'staging'
    )!;
    expect(notice).toBeTruthy();
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValue(null);
    vi.spyOn(PlanService.prototype, 'plan').mockResolvedValueOnce({
      ...basePlan,
      actions: [
        ...basePlan.actions,
        {
          id: 'ci:github-actions:staging:deploy-branch',
          type: 'update',
          resource: { kind: 'ci', name: '.github/workflows/deploy-railway-staging.yml', provider: 'github' },
          verified: true,
          reason: `Update workflow. ${notice}`,
        },
      ],
    });
    const pushRes = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(pushRes.ok).toBe(true);
    expect(pushRes.resolutions?.kind).toBe('policy');
    expect(pushRes.resolutions?.options[0]?.specPatch).toEqual({
      environments: { staging: { deploy: { autoDeploy: true } } },
    });
    expect(pushRes.resolutions?.options[0]?.command).toBe('hv_spec project="resolutions-tool-app"');

    // 2. Missing delegated input triggers missingDelegatedInputResolutions; only consistent liveAcceptable keys get acceptLiveSecrets.
    vi.spyOn(PlanService.prototype, 'plan').mockResolvedValueOnce({
      ...basePlan,
      actions: [
        ...basePlan.actions,
        {
          id: 'secret:STRIPE_KEY',
          type: 'update',
          resource: { kind: 'secret', name: 'STRIPE_KEY', provider: 'railway' },
          verified: true,
          reason: 'Live delegated secret STRIPE_KEY has not been accepted for user',
          metadata: { inputRequired: true, liveAcceptable: true },
        },
        {
          id: 'secret:INCONSISTENT_KEY',
          type: 'update',
          resource: { kind: 'secret', name: 'INCONSISTENT_KEY', provider: 'railway' },
          verified: true,
          reason: 'Live delegated secret INCONSISTENT_KEY has not been accepted for user',
          metadata: { inputRequired: true },
        },
      ],
      inputRequired: [
        { key: 'STRIPE_KEY', principal: 'user', reason: 'Live delegated secret STRIPE_KEY has not been accepted for user' },
        { key: 'INCONSISTENT_KEY', principal: 'user', reason: 'Live delegated secret INCONSISTENT_KEY has not been accepted for user' },
      ],
    });
    const inputRes = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(inputRes.ok).toBe(true);
    expect(inputRes.resolutions?.kind).toBe('missing_input');
    const acceptOpt = inputRes.resolutions?.options.find((o) => o.command?.includes('acceptLiveSecrets'));
    expect(acceptOpt?.command).toBe('hv_plan project="resolutions-tool-app" env="staging" acceptLiveSecrets=["STRIPE_KEY"]');

    vi.spyOn(PlanService.prototype, 'plan').mockResolvedValueOnce({
      ...basePlan,
      inputRequired: [{ key: 'STRIPE_KEY', principal: 'user', reason: 'Missing STRIPE_KEY' }],
      blocked: [{ category: 'connection', provider: 'railway', policy: 'hard', reason: 'Missing Railway connection.' }],
    });
    const hardBlockedRes = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(hardBlockedRes.ok).toBe(true);
    expect(hardBlockedRes.resolutions).toBeUndefined();

    // 3. DNS planning block attaches dnsPlanBlockResolutions excluding removed/destroyed services.
    vi.spyOn(PlanService.prototype, 'plan').mockResolvedValueOnce({
      ...basePlan,
      actions: [
        ...basePlan.actions,
        {
          id: 'service:removed-worker',
          type: 'destroy',
          resource: { kind: 'service', name: 'removed-worker', provider: 'railway' },
          verified: true,
          reason: 'Remove deleted worker service',
        },
      ],
    });
    vi.spyOn(dnsHosting, 'planHostedDns').mockResolvedValueOnce({
      blocked: ['Choose the DNS provider and exact zone in environment.dns.'],
    });
    const dnsRes = await registry.execute('hv_plan', { project: project.name, env: 'staging' });
    expect(dnsRes.ok).toBe(true);
    expect(dnsRes.resolutions?.kind).toBe('missing_input');
    expect(dnsRes.resolutions?.options.map((o) => o.command)).toEqual([
      'hv_spec project="resolutions-tool-app"',
      'hv_plan project="resolutions-tool-app" env="staging" services=["web"]',
    ]);
  });
});
