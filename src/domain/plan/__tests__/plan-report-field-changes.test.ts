import { describe, expect, it } from 'vitest';
import { parseEnginePlan, translateEnginePlan } from '../../../adapters/engine/opentofu/plan-mapping.js';
import { environmentSpecSchema } from '../../spec/spec.schema.js';
import { diffEnvironment } from '../diff.engine.js';
import { makePlanReport } from '../plan-report.js';

const context = { project: 'demo', planId: 'saved', scope: 'full' };
const service = { id: 'service:web', type: 'update', resource: { kind: 'service', provider: 'railway', name: 'web' } };
const reportActions = (actions: unknown[]) => makePlanReport({ ...context, actions }).actions;

describe('what a plan will change', () => {
  it('explains the recorded service changes without copying either command or environment values', () => {
    const { actions } = diffEnvironment({
      spec: environmentSpecSchema.parse({ hosting: { provider: 'railway' },
        services: { web: { workloadKind: 'web', public: true, startCommand: 'new-private-argument' } },
        envVars: { APP_MODE: 'private-setting' } }),
      envName: 'staging',
      local: { projectExists: true, environmentExists: true, services: [], components: [],
        bindings: { provider: 'railway', projectId: 'project', environmentId: 'staging', services: { web: { serviceId: 'web-1' } } } },
      observed: { provider: 'railway', observedAt: '2026-11-29T00:00:00Z', projectExists: true, projectId: 'project',
        environmentId: 'staging', databases: [], partial: false, warnings: [], services: [{ name: 'web', externalId: 'web-1',
          status: 'running', workloadKind: 'worker', customDomains: [], envVarKeys: [], envVarHashes: {},
          config: { public: false, startCommand: 'old-private-argument' } }] },
    });
    const result = reportActions(actions).find(action => action.id === service.id);
    expect(result).toMatchObject({ type: 'update', fieldChanges: expect.arrayContaining([
      'Change service access from private to public.', 'Change the type of service from a background worker to a web service.',
      'Change the command that starts the service.', 'Update the APP_MODE environment variable.',
    ]) });
    expect(JSON.stringify(result)).not.toMatch(/private-argument|private-setting/);
  });

  it('labels engine changes without inventing values the engine discarded or repeating unrecognized field names', () => {
    const address = 'azurerm_container_app.web';
    const settings = (min: number, image: string, port: number, privateValue: string) => ({
      ingress: [{ target_port: port, external_enabled: min > 0 }],
      template: [{ min_replicas: min, container: [{ image }] }], tags: { 'private-field-name': privateValue },
    });
    const { actions } = translateEnginePlan({ provider: 'azure',
      configuration: { files: {}, resources: { [address]: { actionId: service.id, kind: 'service', name: 'web' } } },
      segment: { id: 'saved', engine: 'opentofu', planDigest: 'p', configurationDigest: 'c', engineVersion: '1', providerVersions: {} },
      parsed: parseEnginePlan(JSON.stringify({ resource_changes: [{ address, type: 'azurerm_container_app',
        change: { actions: ['update'], before: settings(0, 'private-image-old', 8080, 'old-tag'),
          after: settings(2, 'private-image-new', 9090, 'new-tag') } }] })),
    });
    const [result] = reportActions(actions);
    expect(result).toMatchObject({ fieldChanges: expect.arrayContaining([
      'Change the port the service listens on.', 'Change the minimum number of running copies.',
      'Change the image used to run the app.',
      'Change access from internal traffic only to accepting internet traffic.',
    ]) });
    expect(JSON.stringify(result)).not.toMatch(/8080|9090|private-image|private-field-name|old-tag|new-tag/);
  });

  it('shows recorded numbers and withholds raw invalid or unrelated values', () => {
    const queue = { ...service, resource: { kind: 'queue', provider: 'gcp', name: 'emails' } };
    const [numeric, invalid, unrelated] = reportActions([
      { ...queue, diff: [{ field: 'ackDeadlineSeconds', from: '10', to: '60' }] },
      { ...queue, diff: [{ field: 'ackDeadlineSeconds', from: 'private-value', to: '120' }] },
      { ...service, diff: [{ field: 'unreviewed-private-name', from: 'before-secret', to: 'after-secret' }] },
    ]);
    expect(numeric?.fieldChanges).toEqual(['Change the time a worker has to acknowledge a queue message from 10 seconds to 60 seconds.']);
    expect(invalid?.fieldChanges).toEqual(['Change the time a worker has to acknowledge a queue message.']);
    expect(unrelated?.fieldChanges).toEqual(['This plan does not describe the changed settings individually.']);
    expect(JSON.stringify([numeric, invalid, unrelated])).not.toMatch(/private-value|120|unreviewed-private-name|before-secret|after-secret/);
  });

  it('discloses partially described changes without repeating untrusted fields from historical reasons', () => {
    const [partial, old, recovery] = reportActions([
      { ...service, reason: 'Service "web" latest deployment failed; Configuration drift on startCommand, private-field-command',
        diff: [{ field: 'startCommand', to: 'private-argument' }, { field: 'private-field-command' }] },
      { ...service, diff: [{ field: 'azurerm_container_app.ingress.0.target_port', before: 8000, after: 8080 },
        { field: 'aws_ecs_service.desired_count', from: 2, to: 3 }] },
      { ...service, resource: { kind: 'cache', provider: 'gcp', name: 'cache' },
        reason: 'A prior Redis reconciliation is unverified and configuration still differs on private-field-command',
        diff: [{ field: 'private-field-command' }] },
    ]);
    expect(partial?.fieldChanges).toEqual(['Change the command that starts the service.',
      'Other settings also change. This plan does not describe them individually.']);
    expect(partial?.reason).toContain('latest deployment failed');
    expect(recovery?.reason).toMatch(/unverified|not confirmed/i);
    expect(old?.fieldChanges).toEqual(['Change the port the service listens on from 8000 to 8080.',
      'Change the number of running copies from 2 to 3.']);
    expect(JSON.stringify([partial, recovery])).not.toMatch(/private-field-command|private-argument/);
  });

  it('retains recognizable field names when rebuilding a report from a saved Google Cloud setup review', () => {
    const project = { type: 'update', id: 'project:demo', resource: { kind: 'project', provider: 'gcp', name: 'demo' } };
    const [original] = reportActions([{ ...project, diff: [{ field: 'google_project.billing_account' }, { field: 'unknown-field' }] }]);
    expect(original.fields).toContain('google_project.billing_account');
    const [reopened] = reportActions([{ ...project, diff: original.fields.map(field => ({ field })) }]);
    expect(reopened.fieldChanges).toEqual(original.fieldChanges);
    expect(JSON.stringify(reopened)).not.toContain('unknown-field');
  });

  it('identifies a delegated GitHub secret destination only from a recognized operation and scope', () => {
    const secret = { type: 'update', id: 'secret:github:repository:API_KEY', resource: { kind: 'secret', name: 'API_KEY', provider: 'github' } };
    const sync = { operation: 'githubDelegatedSecretSync', principal: 'private-principal', content: 'private-value' };
    const actions = reportActions([
      { ...secret, metadata: { ...sync, targetScope: 'repository' } },
      { ...secret, type: 'destroy', metadata: { operation: 'githubDelegatedSecretDestroy', targetScope: 'environment', targetEnvironment: 'staging' } },
      { ...secret, metadata: { ...sync, targetScope: 'environment', targetEnvironment: 'not-a-name\nprivate-text' } },
      { ...secret, metadata: { operation: 'other', targetScope: 'repository' } },
      { ...secret, metadata: { ...sync, targetScope: 'something-else' } }, secret,
    ]);
    expect(actions.map(action => action.githubSecretTarget)).toEqual([
      'this GitHub repository', 'the GitHub environment “staging”', 'a GitHub environment', undefined, undefined, undefined,
    ]);
    expect(JSON.stringify(actions)).not.toMatch(/private-principal|private-value|private-text/);
  });

  it('accepts validated workflow file facts on the public command action after execution metadata has been removed', () => {
    const path = '.github/workflows/ci.yml';
    const publication = { id: 'repo:github-infrastructure-pr', type: 'update', resource: { kind: 'repo', name: 'demo/app', provider: 'github' },
      reason: 'Open or update a pull request in demo/app to review the managed repository files (.github/workflows/ci.yml, ../private-file-label).',
      diff: [{ field: 'file:' + path, from: 'Existing file', to: 'private-workflow-command' }] };
    const [publicCommand, otherOperation] = reportActions([publication, { ...publication, metadata: { operation: 'other' } }]);
    expect(publicCommand?.repositoryFiles).toEqual([{ path, comments: [expect.any(String)] }]);
    expect(otherOperation?.repositoryFiles).toBeUndefined();
    expect(JSON.stringify(publicCommand)).not.toMatch(/private-workflow-command|private-file-label/);
  });
});
