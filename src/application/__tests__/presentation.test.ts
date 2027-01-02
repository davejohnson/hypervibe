import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatCommandResult, PRESENTED_COMMAND_IDS } from '../presentation.js';
import { commandError, commandSuccess } from '../results.js';
import { connectionSetupDetails } from '../../domain/services/connection-guidance.js';
import {
  registerCloudflarePluginForTest,
  unregisterCloudflarePluginForTest,
} from '../../test/cloudflare-plugin-fixture.js';

beforeEach(async () => { await registerCloudflarePluginForTest(); });
afterEach(() => { unregisterCloudflarePluginForTest(); });

describe('command presentation', () => {
  it.each(['hv_plan', 'hv_apply'])('preserves every DNS field for text-only %s clients', command => {
    const verificationRecord = { type: 'CNAME', name: '_acme-challenge_ab12345.www.production.example.com',
      value: 'long-generated-verification-label.authorize.certificatemanager.goog' };
    const text = formatCommandResult(command, commandSuccess({ environment: 'production', applied: true, receipts: [], actions: [],
      customDomains: [{ name: 'www.production.example.com', status: 'pending', verificationRecord }] }));
    for (const field of Object.values(verificationRecord)) expect(text).toContain(field);
  });

  it('prints each external DNS destination in full for the person making the switch', () => {
    const names = ['client.long-studio-name.example.com', 'planner.long-studio-name.example.com'];
    const text = formatCommandResult('hv_plan', commandSuccess({ environment: 'production', actions: [],
      customDomains: names.map(name => ({ name, status: 'pending', trafficRecord: { name, type: 'A', value: '192.0.2.1' } })) }));
    for (const name of names) expect(text).toContain(name + '  A  192.0.2.1');
  });

  it('keeps handoff links intact for people and agents reading text only', () => {
    const key = { key: 'STRIPE_SECRET_KEY', recommendedSetupUrl: 'https://dashboard.stripe.com/apikeys', setupDocsUrl: 'https://docs.stripe.com/keys' };
    const waiting = formatCommandResult('hv_secrets', commandSuccess({ status: 'needs_secrets', keySetup: [key] }));
    expect.soft(waiting).toContain('SECRETS PENDING');
    expect.soft(waiting).toContain(key.recommendedSetupUrl);
    expect.soft(waiting).toContain(key.setupDocsUrl);
    expect.soft(formatCommandResult('hv_cloud_connections', commandSuccess({ status: 'partial' }))).toContain('CONNECTIONS PARTIAL');
    const setup = connectionSetupDetails('github', { project: 'demo', requiredCredentialKeys: ['packageReadToken'] });
    const ci = formatCommandResult('hv_ci_status', commandSuccess({
      diagnostics: [{ code: 'GHCR_IMAGE_PULL_FORBIDDEN', connectionSetup: setup }],
    }));
    expect.soft(ci).toContain(setup.recommendedSetupUrl);
    expect.soft(ci).toContain(setup.setupDocsUrl);
  });

  it('keeps sign-in order and resource scope visible when several connections are missing', () => {
    const connectionSetup = [
      connectionSetupDetails('railway'),
      connectionSetupDetails('github', { requiredCredentialKeys: ['apiToken', 'packageReadToken'] }),
      connectionSetupDetails('cloudflare', { scope: 'demo.org' }),
    ];
    const result = commandSuccess({ blocked: [{ provider: 'railway' }], connectionSetup });
    const text = formatCommandResult('hv_plan', result);
    expect(result.agentInstruction?.message).toContain('after sign-in');
    expect(text).toContain('role="packageReadToken"');
    expect(text).toContain('Specific zone');
    expect(text).toContain('Specific account');
  });

  it.each(['running', 'failed', 'unknown', 'succeeded'])('names the actual CI run outcome for %s', phase => {
    const text = formatCommandResult('hv_ci_status', commandSuccess({
      project: 'storefront', repository: 'owner/shop', runId: '42', attempt: '2', phase, sha: 'abcdef', definition: 'live.yml',
      jobs: [{ name: 'deploy', phase, step: 'Upload' }],
    }));
    expect(text).toContain('CI · ' + phase.toUpperCase());
    expect(text).toContain('storefront');
    expect(text).toContain('owner/shop');
    expect(text).toContain('Upload');
    if (phase !== 'succeeded') expect(text).not.toContain('✅');
  });
  it('shows the full browser report path ahead of the plan actions', () => {
    const htmlPath = '/tmp/hypervibe/reports/1b98e85d-b68d-412e-8566-b3015e7d17c8.html';
    const text = formatCommandResult('hv_plan', commandSuccess({ htmlPath,
      actions: [{ id: 'database:shared', type: 'create', resource: { provider: 'aws' } }] }));
    expect(text).toContain(htmlPath);
    expect(text.indexOf(htmlPath)).toBeLessThan(text.indexOf('database:shared'));
    expect(text.split(htmlPath)).toHaveLength(2);
  });
  it('names the cloud account a plan or apply changes, once, above the summary', () => {
    const plan = (cloudTarget?: object) => formatCommandResult('hv_plan', commandSuccess({ environment: 'production', cloudTarget,
      actions: [{ id: 'database:shared', type: 'create', resource: { provider: 'aws' } }] }));
    const gcp = plan({ provider: 'gcp', projectId: 'hv-example-prod' });
    expect(gcp).toContain('Target: Google Cloud project hv-example-prod');
    expect(gcp.indexOf('hv-example-prod')).toBeLessThan(gcp.indexOf('database:shared'));
    expect(gcp.split('hv-example-prod')).toHaveLength(2);
    expect(plan({ provider: 'aws', accountId: '123456789012', region: 'us-west-2' })).toContain('Target: AWS account 123456789012 · us-west-2');
    expect(plan({ provider: 'azure', subscriptionId: '11111111-2222-3333-4444-555555555555', resourceGroup: 'rg-example' }))
      .toContain('Target: Azure subscription 11111111-2222-3333-4444-555555555555 · resource group rg-example');
    expect(plan()).not.toContain('Target:');
    expect(formatCommandResult('hv_apply', commandSuccess({ applied: true, environment: 'production', receipts: [],
      cloudTarget: { provider: 'gcp', projectId: 'hv-example-prod' } }))).toContain('Target: Google Cloud project hv-example-prod');
  });
  it('names who is signed in on this machine and flags a login that cannot open the target', () => {
    const plan = (cloudLogin: object) => formatCommandResult('hv_plan', commandSuccess({ environment: 'production',
      cloudTarget: { provider: 'gcp', projectId: 'hv-example-prod' }, cloudLogin, actions: [] }));
    const reached = plan({ status: 'signed_in', user: 'pat@example.com', reachesTarget: true, targetName: 'Example Prod' });
    expect(reached).toContain('Target: Google Cloud project Example Prod (hv-example-prod)\nSigned in: pat@example.com\n');
    expect(reached.split('pat@example.com')).toHaveLength(2);
    expect(plan({ status: 'signed_in', user: 'pat@example.com', reachesTarget: false }))
      .toContain("Signed in: pat@example.com. ⚠️ This login cannot open the target; Hypervibe's deployment access makes the change.");
    expect(plan({ status: 'not_signed_in' })).toContain('Signed in: no usable Google Cloud login on this machine');
    expect(plan({ status: 'not_signed_in', account: 'pat@example.com' })).toContain('Signed in: not signed in (project account: pat@example.com)');
    expect(plan({ status: 'unknown', reason: 'The sign-in check timed out.' })).toContain('Signed in: could not be checked. The sign-in check timed out.');
    expect(plan({ status: 'unknown', account: 'pat@example.com', reason: 'offline' })).toContain('Signed in: pat@example.com (could not be checked: offline)');
  });
  it('keeps complete release failures and their log links readable', () => {
    const message = 'The selected private repository could not be read with the connected GitHub account. Connect repository read access before retrying the deployment.';
    const logsUrl = 'https://console.cloud.google.com/cloud-build/builds/long-build-identifier?project=example';
    const envelope = commandError('PROVIDER_ERROR', 'The release did not complete.', {
      details: { environment: 'production', results: [
        { service: 'web', status: 'failed', message, logsUrl },
        { service: 'worker', status: 'unknown', message: 'The request timed out; inspect the current revision before retrying.' },
      ] },
    });
    const output = formatCommandResult('hv_deploy', envelope);
    expect(output).toContain(message);
    expect(output).toContain(logsUrl);
    expect(output).toContain('web');
    expect(output).toContain('worker');
    expect(output).toContain('unknown');
    expect(output).toContain('production');
    expect(envelope.error?.details).toMatchObject({ results: [{ message, logsUrl }, { status: 'unknown' }] });
  });

  it('labels rollback evidence inspection as a preview, never a completed restore', () => {
    for (const status of ['evidence-compatible', 'blocked']) {
      const output = formatCommandResult('hv_rollback', commandSuccess({ mode: 'preview', status, restoreVerified: false,
        mutationCounts: { providerWrites: 0, ciDispatches: 0 } }));
      expect(output).toContain('ROLLBACK PREVIEW');
      expect(output).not.toContain('ROLLBACK COMPLETE');
    }
  });

  it('surfaces pending or blocked API policy even when provider resources have no drift', () => {
    const output = formatCommandResult('hv_status', commandSuccess({ inSync: false, verified: true, drift: [], apiReleasePolicy: { status: 'drift' } }));
    expect(output).toContain('API POLICY NEEDS REVIEW');
    expect(formatCommandResult('hv_status', commandSuccess({ inSync: false, verified: true, drift: [], apiReleasePolicy: { status: 'blocked', reason: 'Retain v1' } }))).toContain('STATUS BLOCKED');
  });

  it.each(['hv_plan', 'hv_status'])('surfaces webhook uncertainty even when infrastructure is in sync: %s', command => {
    const output = formatCommandResult(command, commandSuccess({ inSync: true, verified: true, actions: [], drift: [], webhookReadiness: { status: 'unknown' } }));
    expect(output).toContain('WEBHOOKS NEED REVIEW');
    expect(output).not.toContain('HYPERVIBE · IN SYNC');
  });

  it.each(['hv_plan', 'hv_status'])('surfaces domain security uncertainty even when infrastructure is in sync: %s', command => {
    const output = formatCommandResult(command, commandSuccess({ inSync: true, verified: true, actions: [], drift: [], domainSecurity: { status: 'unknown' } }));
    expect(output).toContain('DOMAIN SECURITY NEEDS REVIEW');
    expect(output).not.toContain('HYPERVIBE · IN SYNC');
  });
  it.each(['hv_plan', 'hv_status'])('surfaces DNS readiness separately from verified senders: %s', command => {
    const output = formatCommandResult(command, commandSuccess({ inSync: true, verified: true, actions: [], drift: [],
      emailSenderReadiness: { status: 'verified', dns: { status: 'needs_attention' } },
    }));
    expect(output).toContain('EMAIL NOT READY');
  });
  it.each(['hv_plan', 'hv_status'])('surfaces unverified email even when infrastructure is in sync: %s', command => {
    const output = formatCommandResult(command, commandSuccess({
      environment: 'staging', inSync: true, verified: true, actions: [], drift: [],
      emailSenderReadiness: { status: 'unverified', senders: [{ key: 'EMAIL_FROM', status: 'verified' }], replyTo: [{ key: 'EMAIL_REPLY_TO', status: 'unverified' }] },
    }));
    expect(output).toContain('EMAIL NOT READY');
    expect(output).not.toContain('HYPERVIBE · IN SYNC');
  });
  it('renders a plan as a compact review without changing its envelope', () => {
    const envelope = commandSuccess({
      planId: 'plan-1234567890-abcdef',
      environment: 'production',
      specRevision: 42,
      verified: true,
      pendingActionCount: 2,
      noopActionCount: 3,
      actions: [
        {
          id: 'service:web',
          type: 'create',
          resource: { kind: 'service', name: 'web', provider: 'railway' },
          reason: 'Service is missing.',
        },
        {
          id: 'domain:example.com',
          type: 'update',
          resource: { kind: 'domain', name: 'example.com', provider: 'cloudflare' },
          reason: 'DNS differs.',
          requiresConfirm: true,
        },
      ],
      blocked: [],
      unmanaged: [],
    }, {
      hint: 'Apply this exact plan.',
      next: ['hv_apply'],
    });

    const output = formatCommandResult('hv_plan', envelope);

    expect(output).toContain('📋  HYPERVIBE · PLAN READY');
    expect(output).toContain('production · plan plan-123…90-abcdef');
    expect(output).toContain('2 changes · 3 already in sync · 1 confirmation');
    expect(output).toContain('➕ Create the “web” app service');
    expect(output).toContain('Service is missing.');
    expect(output).toContain('Railway');
    expect(output).toContain('🔧 Update the “example.com” domain');
    expect(output).toContain('Needs your OK · Action ID domain:example.com');
    expect(output).toContain('➡️  NEXT\n`hv_apply`');
    expect(output).not.toMatch(/\u001b\[/);
    expect(envelope.data).toMatchObject({ planId: 'plan-1234567890-abcdef' });
  });

  it('honors exact confirmation lists and distinguishes charges from approval', () => {
    const action = { id: 'storage:photos', type: 'create', verified: true, billable: true,
      resource: { kind: 'storage', name: 'photos', provider: 'aws' } };
    const review = (extra = {}) => formatCommandResult('hv_plan', commandSuccess({ actions: [action], ...extra }));
    // The regular plan derives confirmation from flags. Other scopes return their exact confirmation IDs.
    expect(review()).toContain('1 confirmation');
    expect(review({ confirmActions: [] })).not.toContain('1 confirmation');
    expect(review({ confirmActions: [] })).toMatch(/(?:may|can|could) (?:incur charges|cost money)|costs money/i);
    expect(review({ confirmActions: [action.id] })).toContain('1 confirmation');
  });

  it('includes each reviewed setting in a long service change without printing private field values', () => {
    const fields = ['startCommand', 'releaseCommand', 'healthCheckPath', 'cronSchedule', 'deploySource'];
    const output = formatCommandResult('hv_plan', commandSuccess({
      actions: [{ id: 'service:store', type: 'update', resource: { kind: 'service', name: 'store', provider: 'railway' },
        verified: true, diff: fields.map(field => ({ field, from: 'fixture-before', to: 'fixture-after' })) }],
    }));
    expect(output).toContain('the command that starts the service');
    expect(output).toContain('the command run before a release');
    expect(output).toContain('the address used to check the service’s health');
    expect(output).toContain('when the scheduled job runs');
    expect(output).toContain('the source used to deploy the service');
    expect(output).not.toMatch(/fixture-before|fixture-after/);
  });

  it('retains the full ID, provider and reason when a future action has no recognized description', () => {
    const id = 'future:an-action-with-a-long-exact-identifier-for-approval';
    const text = formatCommandResult('hv_plan', commandSuccess({
      actions: [{ id, type: 'archive', resource: { name: 'atlas', provider: 'new-host' },
        reason: 'Archives must be retained for seven days.', metadata: { privateCommand: 'DO-NOT-PRINT' } }],
      confirmActions: [id],
    }));
    expect(text).toContain(id);
    expect(text).toContain('atlas');
    expect(text).toMatch(/new.host/i);
    expect(text).toContain('archive');
    expect(text).toContain('Archives must be retained for seven days.');
    expect(text).not.toContain('DO-NOT-PRINT');
    expect(text).toContain('1 confirmation');
  });

  it('reserves a light tone for verified plans and keeps problems literal', () => {
    const action = { id: 'queue:receipts', type: 'create', verified: true,
      resource: { kind: 'queue', name: 'receipts', provider: 'railway' } };
    const data = { verified: true, actions: [action], pendingActionCount: 1, scope: 'full' };
    const queue = (extra = {}, warnings: string[] = []) =>
      formatCommandResult('hv_plan', commandSuccess({ ...data, ...extra }, { warnings }));
    const joke = /take a number/i;
    expect(queue()).toMatch(joke);
    expect(queue({}, ['Only part of this plan could be checked.'])).not.toMatch(joke);
    expect(queue({ inputRequired: ['supply a reference'] })).not.toMatch(joke);
    expect(queue({ actions: [action, { ...action, id: 'queue:old', type: 'destroy' }] })).not.toMatch(joke);
    expect(queue({ actions: [{ ...action, verified: false }] })).not.toMatch(joke);
    expect(queue({ actions: [{ ...action, billable: true }] })).not.toMatch(joke);
  });

  it('distinguishes a verified idle plan from incomplete checks and a read-only observation', () => {
    const idle = { verified: true, scope: 'full', actions: [], pendingActionCount: 0, totalActionCount: 2, noopActionCount: 2 };
    expect(formatCommandResult('hv_plan', commandSuccess(idle))).toContain('The to-do list can take a nap.');
    const uncertain = formatCommandResult('hv_plan', commandSuccess({ ...idle, verified: false }));
    expect(uncertain).not.toContain('HYPERVIBE · IN SYNC');
    expect(uncertain).not.toContain('take a nap');
    const observed = formatCommandResult('hv_plan', commandSuccess({ mode: 'observation', scope: 'backups',
      nativeBackups: { status: 'unknown' } }));
    expect(observed).not.toContain('HYPERVIBE · IN SYNC');
    expect(observed).not.toContain('take a nap');
    expect(observed).toContain('unknown');
  });

  it('shows diagnostic differences in status without presenting an executable plan', () => {
    const text = formatCommandResult('hv_status', commandSuccess({ inSync: false, verified: true,
      drift: [{ id: 'database:credential-aliases', type: 'update',
        resource: { kind: 'database', name: 'postgres', provider: 'railway' },
        reason: 'One configured name still points at the previous credential.' }],
    }, { next: ['hv_plan'] }));
    expect(text).toContain('DRIFT DETECTED');
    expect(text).toContain('One configured name still points at the previous credential.');
    expect(text).toContain('hv_plan');
    expect(text).not.toContain('PLAN READY');
    expect(text).not.toContain('hv_apply');
  });

  it('shows every complete reason in a launch approval, including changes beyond the first table page', () => {
    const reason = 'Removing this database also removes its backups. Restoring those backups will no longer be possible.';
    const changes = [
      ...Array.from({ length: 12 }, (_, n) => ({ id: 'setting:' + n, change: 'Change the saved setting.' })),
      { id: 'database:orders', change: reason },
      { id: 'release-command:migrations', change: 'Run cli --password PRIVATE-FIXTURE-ARGUMENT' },
    ];
    const envelope = commandSuccess({ status: 'needs_confirmation', planId: 'plan-1', changes,
      confirmActions: ['destroy:database:orders'] });
    const text = formatCommandResult('hv_launch', envelope);
    expect(text).toContain('LAUNCH NEEDS APPROVAL');
    expect(text).toContain(reason);
    expect(text).toContain('Run the configured release command before switching services to the new code.');
    expect(text).not.toContain('PRIVATE-FIXTURE-ARGUMENT');
    expect(text).toContain('destroy:database:orders');
    expect(envelope.data).toMatchObject({ changes });
  });

  it('distinguishes in-sync status from provider verification', () => {
    const output = formatCommandResult('hv_status', commandSuccess({
      environment: 'staging',
      specRevision: 7,
      verified: true,
      inSync: true,
      drift: [],
      unmanaged: [],
      blocked: [],
      services: [{ name: 'web', status: 'running', url: 'https://staging.example.com' }],
      runtimeHealth: { status: 'unverified' },
    }));

    expect(output).toContain('✅  HYPERVIBE · IN SYNC');
    expect(output).toContain('staging · spec r7');
    expect(output).toContain('0 changes · 1 service · provider verified');
    expect(output).toMatch(/RESULT\s+SERVICE\s+STATUS\s+URL/);
    expect(output).toMatch(/🟢\s+web\s+running\s+https:\/\/staging\.example\.com/);
    expect(output).toContain('Runtime Health:');
  });

  it('does not label incomplete observation as drift when no drift was proven', () => {
    const output = formatCommandResult('hv_status', commandSuccess({
      environment: 'production',
      verified: false,
      inSync: false,
      drift: [],
      unmanaged: [],
      blocked: [],
    }));

    expect(output).toContain('⚠️  HYPERVIBE · STATUS UNKNOWN');
    expect(output).toContain('verification incomplete');
    expect(output).not.toContain('DRIFT DETECTED');
  });

  it('labels deferred runtime configuration as restart required instead of in sync', () => {
    const output = formatCommandResult('hv_status', commandSuccess({
      environment: 'production',
      verified: true,
      inSync: false,
      restartRequired: true,
      runtimeConfiguration: {
        status: 'restart_required',
        services: [{
          service: 'worker',
          provider: 'railway',
          requiredSince: '2026-08-20T20:25:00.000Z',
          reason: 'The service is still running the deployment that was active before the configuration change.',
          actionIds: ['secret:ANTHROPIC_API_KEY'],
        }],
      },
      drift: [],
      unmanaged: [],
      blocked: [],
      services: [{ name: 'worker', status: 'running' }],
    }));

    expect(output).toContain('♻️  HYPERVIBE · RESTART REQUIRED');
    expect(output).toContain('1 service awaiting rollout');
    expect(output).toContain('restart_required');
    expect(output).not.toContain('HYPERVIBE · IN SYNC');
  });

  it('does not call a plan ready when a scoped connection is required before apply', () => {
    const output = formatCommandResult('hv_plan', commandSuccess({
      environment: 'production',
      planId: 'plan-2',
      pendingActionCount: 1,
      noopActionCount: 0,
      actions: [{
        id: 'ci:deploy',
        type: 'update',
        resource: { kind: 'ci', name: 'deploy', provider: 'github-actions' },
      }],
      blocked: [],
      actionScopedBlocked: [{
        provider: 'github',
        reason: 'Package-read credentials are missing.',
      }],
    }));

    expect(output).toContain('🚧  HYPERVIBE · PLAN BLOCKED');
    expect(output).not.toContain('PLAN READY');
  });

  it('makes partial apply progress impossible to mistake for success', () => {
    const output = formatCommandResult('hv_apply', commandSuccess({
      applied: false,
      applyRunId: 'run-1234567890-abcdef',
      environment: 'production',
      receipts: [
        { actionId: 'service:web', status: 'succeeded' },
        { actionId: 'domain:example.com', status: 'pending' },
      ],
    }));

    expect(output).toContain('⏳  HYPERVIBE · APPLY PENDING');
    expect(output).toContain('1 succeeded action · 1 pending action');
    expect(output).toContain('✅ service:web');
    expect(output).not.toContain('service:web · succeeded');
    expect(output).toContain('⏳ domain:example.com · pending');
    expect(output).toContain('🛑  AGENT INSTRUCTION');
  });

  it('counts unattempted dependent actions as skipped rather than failed', () => {
    const output = formatCommandResult('hv_apply', commandSuccess({ applied: false, receipts: [
      { actionId: 'project:create', status: 'failed', message: 'Provider rejected creation' },
      { actionId: 'service:web', status: 'aborted', message: 'Skipped after project creation failed' },
    ] }));
    expect(output).toContain('1 failed action');
    expect(output).toContain('1 skipped action');
    expect(output).not.toContain('2 failed actions');
    expect(output).toContain('⏭️ service:web · aborted');
  });

  it('shows missing confirmation as blocked work without a failure count', () => {
    const output = formatCommandResult('hv_apply', commandSuccess({ applied: false, receipts: [
      { actionId: 'project:create', status: 'skipped_requires_confirm' },
      { actionId: 'service:web', status: 'aborted', message: 'Creation requires confirmation' },
    ] }));
    expect(output).toContain('APPLY BLOCKED');
    expect(output).toContain('1 skipped action');
    expect(output).not.toContain('failed action');
  });

  it('renders HTTP health with status and latency', () => {
    const output = formatCommandResult('hv_health', commandSuccess({
      service: 'web',
      baseUrl: 'https://example.com',
      check: {
        name: 'health',
        url: 'https://example.com/health',
        ok: true,
        status: 200,
        latencyMs: 84,
      },
      deploymentHealth: { state: 'healthy', environments: [], failures: [] },
    }));

    expect(output).toContain('✅  HYPERVIBE · HEALTHY');
    expect(output).toContain('web · https://example.com');
    expect(output).toContain('HTTP 200 · 84 ms · deployments healthy');
  });

  it.each([['verified', 'VERIFIED'], ['failed', 'FAILED'], ['unknown', 'UNVERIFIED']])('renders credential operation %s without pretending it is an HTTP homepage check', (state, label) => {
    const output = formatCommandResult('hv_health', commandSuccess({ role: 'document-extraction', state, reason: 'Declared invoice extraction receipt evidence.',
      checks: [{ environment: 'production', service: 'web', state, counts: { invoiceExtracted: 1 } }] }));
    expect(output).toContain(`APPLICATION OPERATION ${label}`);
    expect(output).toContain('document-extraction');
    expect(output).not.toContain('No HTTP result');
  });

  it('gives every command a command-aware shared success presentation', () => {
    const output = formatCommandResult('hv_inspect', commandSuccess({
      provider: 'github',
      resources: [{ id: '1', name: 'web', status: 'success', url: 'https://example.com/web' }],
    }));

    expect(output).toContain('✅  HYPERVIBE · INSPECT COMPLETE');
    expect(output).toContain('📦  RESULT');
    expect(output).toContain('github');
    expect(output).toContain('Resources: 1');
    expect(output).toMatch(/RESULT\s+NAME\s+URL\s+ID/);
    expect(output).toMatch(/✅\s+web\s+https:\/\/example\.com\/web\s+1/);
    expect(output).not.toContain('success');
  });

  it('uses pending rather than success styling for acknowledged async work', () => {
    const output = formatCommandResult('hv_rollback', commandSuccess({
      environment: 'production',
      status: 'pending',
      pending: true,
      workflowRunId: '1234',
    }));

    expect(output).toContain('⏳  HYPERVIBE · ROLLBACK PENDING');
    expect(output).not.toContain('ROLLBACK COMPLETE');
  });

  it('renders runtime logs as readable timestamped lines', () => {
    const output = formatCommandResult('hv_logs', commandSuccess({
      source: 'service',
      provider: 'railway',
      environment: 'staging',
      service: 'web',
      deploymentStatus: 'success',
      count: 2,
      logs: [
        { timestamp: '2026-08-20T12:00:00Z', severity: 'info', message: 'Listening on :3000' },
        { timestamp: '2026-08-20T12:00:01Z', severity: 'error', message: 'Request failed\nretry exhausted' },
      ],
    }));

    expect(output).toContain('✅  HYPERVIBE · LOGS');
    expect(output).toContain('staging · web · railway');
    expect(output).toContain('2 log entries · deployment success');
    expect(output).toContain('• 2026-08-20T12:00:00Z · INFO · Listening on :3000');
    expect(output).toContain('❌ 2026-08-20T12:00:01Z · ERROR · Request failed');
    expect(output).toContain('  │ retry exhausted');
  });

  it('renders a bounded build-log tail and its truncation metadata', () => {
    const output = formatCommandResult('hv_logs', commandSuccess({
      source: 'build',
      provider: 'railway',
      service: 'web',
      deploymentId: 'deployment-123',
      buildLogs: 'test\ndeploy',
      lineCount: 20,
      returnedLines: 2,
      truncated: true,
    }));

    expect(output).toContain('✅  HYPERVIBE · LOGS');
    expect(output).toContain('deployment deployment-123 · 2 returned · 20 total · tail truncated');
    expect(output).toContain('🏗️  BUILD LOG');
    expect(output).toContain('│ test');
    expect(output).toContain('│ deploy');
  });

  it('renders CI job log text instead of reducing it to an object count', () => {
    const output = formatCommandResult('hv_ci_status', commandSuccess({
      repository: 'davejohnson/invoice-express',
      logs: [{
        jobId: '96485414159',
        name: 'critical journey',
        status: 'completed',
        conclusion: 'failure',
        text: 'Run npm test\nError: expected 200',
        lineCount: 200,
        returnedLines: 2,
        truncated: true,
      }],
    }));

    expect(output).toContain('✅  HYPERVIBE · CI STATUS');
    expect(output).toContain('📜  LOGS');
    expect(output).toContain('❌ failure · critical journey · completed · job 96485414159');
    expect(output).toContain('2 returned · 200 total · tail truncated');
    expect(output).toContain('  │ Run npm test');
    expect(output).toContain('  │ Error: expected 200');
    expect(output).not.toContain('Logs: 1');
  });

  it('renders repeated CI runs as a compact table', () => {
    const firstUrl = 'https://github.com/davejohnson/invoice-express/actions/runs/32403831183';
    const secondUrl = 'https://github.com/davejohnson/invoice-express/actions/runs/32403414765';
    const output = formatCommandResult('hv_ci_status', commandSuccess({
      repository: 'davejohnson/invoice-express',
      runs: [
        {
          name: 'staging critical journey',
          id: 32403831183,
          status: 'completed',
          conclusion: 'success',
          branch: 'main',
          createdAt: '2026-08-20T18:00:00Z',
          url: firstUrl,
        },
        {
          name: 'staging critical journey',
          id: 32403414765,
          status: 'completed',
          conclusion: 'failure',
          branch: 'main',
          createdAt: '2026-08-20T17:00:00Z',
          url: secondUrl,
        },
      ],
    }));

    expect(output).toContain('2 runs · staging critical journey');
    expect(output).toMatch(/2 runs · staging critical journey\n\nOUTCOME/);
    expect(output).toMatch(/OUTCOME\s+PHASE\s+BRANCH\s+CREATED\s+URL\s+RUN ID/);
    expect(output).toMatch(new RegExp(`✅ success\\s+completed\\s+main\\s+2026-08-20T18:00:00Z\\s+${firstUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+32403831183`));
    expect(output).toMatch(new RegExp(`❌ failure\\s+completed\\s+main\\s+2026-08-20T17:00:00Z\\s+${secondUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+32403414765`));
    expect(output).not.toContain('name: staging critical journey');
    expect(output).not.toContain('status: completed');
    expect(output).toContain('success');
    expect(output).toContain('failure');
  });

  it('renders provider-neutral CI run fields in the same table', () => {
    const output = formatCommandResult('hv_ci_status', commandSuccess({
      repository: { scope: 'group/project' },
      runs: [{
        id: '42',
        name: 'GitHub workflow',
        phase: 'succeeded',
        nativeStatus: 'success',
        webUrl: 'https://github.com/group/project/actions/runs/42',
      }],
    }));

    expect(output).toContain('1 run · GitHub workflow');
    expect(output).toMatch(/OUTCOME\s+URL\s+RUN ID/);
    expect(output).toMatch(/✅ succeeded\s+https:\/\/github\.com\/group\/project\/actions\/runs\/42\s+42/);
    expect(output).not.toMatch(/^OUTCOME\s+PHASE/m);
  });

  it('uses the same outcome-first ordering for CI jobs and artifacts', () => {
    const output = formatCommandResult('hv_ci_status', commandSuccess({
      repository: 'davejohnson/invoice-express',
      jobs: [{
        id: 'job-99',
        name: 'test',
        status: 'completed',
        conclusion: 'failure',
        startedAt: '2026-08-20T18:00:00Z',
        completedAt: '2026-08-20T18:02:00Z',
      }],
      artifacts: [{
        id: 'artifact-7',
        name: 'failure-evidence',
        expired: false,
        createdAt: '2026-08-20T18:02:00Z',
      }],
    }));

    expect(output).toMatch(/RESULT\s+NAME\s+STATUS\s+STARTED AT\s+COMPLETED AT\s+ID/);
    expect(output).toMatch(/❌\s+test\s+completed\s+2026-08-20T18:00:00Z\s+2026-08-20T18:02:00Z\s+job-99/);
    expect(output).toMatch(/RESULT\s+NAME\s+CREATED AT\s+ID/);
    expect(output).toMatch(/✅\s+failure-evidence\s+2026-08-20T18:02:00Z\s+artifact-7/);
    expect(output).not.toContain('failure     ');
    expect(output).not.toContain('Expired: false');
  });

  it('tables connection lists with result first and opaque details last', () => {
    const output = formatCommandResult('hv_connections', commandSuccess({
      connections: [
        { provider: 'github', scope: 'davejohnson/hypervibe', status: 'verified', lastVerifiedAt: '2026-08-20T18:00:00Z' },
        { provider: 'cloudflare', scope: 'example.com', status: 'failed', lastVerifiedAt: '2026-08-20T17:00:00Z' },
      ],
    }));

    expect(output).toContain('Connections: 2');
    expect(output).toMatch(/Connections: 2\n\nRESULT/);
    expect(output).toMatch(/RESULT\s+PROVIDER\s+SCOPE\s+LAST VERIFIED AT/);
    expect(output).toMatch(/✅\s+github\s+davejohnson\/hypervibe\s+2026-08-20T18:00:00Z/);
    expect(output).toMatch(/❌\s+cloudflare\s+example\.com\s+2026-08-20T17:00:00Z/);
    expect(output).not.toContain('verified');
    expect(output).not.toContain('failed');
  });

  it('preserves database query column order instead of reinterpreting row data', () => {
    const output = formatCommandResult('hv_db_query', commandSuccess({
      rowCount: 2,
      rows: [
        { id: 1, status: 'success', total: 42 },
        { id: 2, status: 'failure', total: 7 },
      ],
      fields: ['id', 'status', 'total'],
    }));

    expect(output).toMatch(/ID\s+STATUS\s+TOTAL/);
    expect(output).toMatch(/1\s+success\s+42/);
    expect(output).toMatch(/2\s+failure\s+7/);
    expect(output).not.toContain('RESULT  ID');
  });

  it('does not show a green success check when a requested CI section failed to load', () => {
    const output = formatCommandResult('hv_ci_status', commandSuccess({
      repository: 'davejohnson/invoice-express',
      logs: { error: 'GitHub returned 502' },
    }));

    expect(output).toContain('⚠️  HYPERVIBE · CI STATUS PARTIAL');
    expect(output).toContain('GitHub returned 502');
    expect(output).not.toContain('✅  HYPERVIBE');
  });

  it('shows every file on the recovery page and its continuation in the CLI and MCP text', () => {
    const files = Array.from({ length: 100 }, (_, i) => ({ objectKey: 'invoice ' + i + '.pdf', bytes: i }));
    const output = formatCommandResult('hv_backup_file', commandSuccess({ date: '2026-11-01', files, nextOffset: 100 }));
    for (const file of files) expect(output).toContain(JSON.stringify(file.objectKey));
    expect(output).toContain('offset 100');
  });

  it('covers the complete registered command surface centrally', () => {
    const ids = [...PRESENTED_COMMAND_IDS].sort();
    ids.forEach((id) => {
      const output = formatCommandResult(id, commandSuccess({ id: 'sample' }));
      expect(output).toContain('HYPERVIBE ·');
      expect(output).not.toContain('HYPERVIBE · COMPLETE');
    });
  });

  it('renders environment coverage errors without clipping variable names or messages', () => {
    const keys = [
      'STAGING_CANARY_KEY',
      'STAGING_CANARY_SHOPIFY_CLIENT_ID',
      'STAGING_CANARY_SHOPIFY_CLIENT_SECRET',
      'STAGING_CANARY_SHOPIFY_DOMAIN',
    ];
    const envelope = commandError(
      'VALIDATION',
      'Environment-variable coverage is incomplete.',
      {
        details: keys.map((key) => ({
          reason: 'missing_environment',
          key,
          environment: 'production',
          declaredIn: ['staging'],
          requiredEnvironments: ['production', 'staging'],
          message: `${key} is required for matching services but has no desired-state declaration or explicit exception in production.`,
        })),
        hint: 'Declare each key or add an explicit environment exception.',
      }
    );

    const output = formatCommandResult('hv_spec', envelope);

    expect(output).toContain('❌  HYPERVIBE · SPEC REJECTED');
    expect(output).toContain('🔎  4 ISSUES');
    keys.forEach((key) => expect(output).toContain(`• ${key} → production`));
    expect(output).toContain('missing environment · declared in staging · required in production, staging');
    expect(output).not.toContain('prod...');
    expect(output).not.toContain('de...');
    expect(envelope.error?.details).toHaveLength(4);
  });
});

it('renders unknown deployment evidence as unknown even when HTTP succeeds, and omits HTTP for background workloads', () => {
  const unknown = formatCommandResult('hv_health', commandSuccess({ check: { ok: true, status: 200 }, deploymentHealth: { state: 'unknown' } }));
  expect(unknown).toContain('HEALTH UNKNOWN'); expect(unknown).not.toContain('· HEALTHY');
  const worker = formatCommandResult('hv_health', commandSuccess({ service: 'worker', httpCheck: 'not-applicable', deploymentHealth: { state: 'healthy' } }));
  expect(worker).toContain('HTTP check not applicable'); expect(worker).toContain('· HEALTHY');
});

it('renders local plan report paths as clickable file:// URLs, including nested grants.htmlPath (#1228)', () => {
  const htmlPath = '/Users/dave/.hypervibe/reports/3a9ee055-6253-4bb5-9791-db817e953a3a.html';
  const output = formatCommandResult('hv_plan', commandSuccess({
    htmlPath,
    actions: [{ id: 'service:worker', type: 'update', resource: { kind: 'service', name: 'worker', provider: 'gcp' } }],
  }));
  expect(output).toContain(`file://${htmlPath}`);

  const nestedPath = '/Users/dave/My Reports/setup plan.html';
  const migrateOutput = formatCommandResult('hv_migrate', commandSuccess({
    status: 'needs_access',
    grants: { htmlPath: nestedPath },
  }));
  expect(migrateOutput).toContain('file:///Users/dave/My%20Reports/setup%20plan.html');
});

it('omits internal OpenTofu jargon from non-destructive plan rows, warnings, and apply receipts while preserving destroy details (#1227)', () => {
  const planOutput = formatCommandResult('hv_plan', commandSuccess({
    environment: 'staging-gcp',
    actions: [
      {
        id: 'service:worker',
        type: 'update',
        requiresConfirm: true,
        billable: true,
        verified: true,
        resource: { kind: 'service', name: 'worker', provider: 'gcp' },
        reason: 'Hypervibe will run one instance of this worker. OpenTofu will update google_cloud_run_v2_worker_pool.worker.',
      },
      {
        id: 'service:images',
        type: 'destroy',
        requiresConfirm: true,
        verified: true,
        resource: { kind: 'service', name: 'images', provider: 'aws' },
        reason: 'OpenTofu will delete aws_ecr_repository.images, delete aws_ecr_lifecycle_policy.images.',
      },
    ],
    confirmActions: ['service:worker', 'service:images'],
  }, {
    warnings: [
      'Infrastructure is planned by OpenTofu. Releasing application code is a separate step: run hv_deploy after this apply.',
      'DNS changes use the saved OpenTofu plans. Run hv_plan again after apply to continue hosting readiness.',
    ],
  }));
  expect(planOutput).toContain('Hypervibe will run one instance of this worker.');
  expect(planOutput).not.toContain('google_cloud_run_v2_worker_pool.worker');
  expect(planOutput).toContain('aws_ecr_repository.images');
  expect(planOutput).toContain('Releasing application code is a separate step: run hv_deploy after this apply.');
  expect(planOutput).toContain('DNS changes use the saved plans. Run hv_plan again after apply to continue hosting readiness.');
  expect(planOutput).not.toContain('planned by OpenTofu');
  expect(planOutput).not.toContain('saved OpenTofu plans');

  const applyOutput = formatCommandResult('hv_apply', commandSuccess({
    applied: true,
    environment: 'staging-gcp',
    receipts: [{
      actionId: 'service:worker',
      status: 'succeeded',
      message: 'OpenTofu applied 1 change(s) for worker.',
    }],
  }));
  expect(applyOutput).toContain('Applied 1 change(s) for worker.');
  expect(applyOutput).not.toContain('OpenTofu applied');
});
