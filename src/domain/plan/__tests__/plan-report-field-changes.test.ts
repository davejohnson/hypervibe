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
    expect(result).toMatchObject({ type: 'update', fields: expect.arrayContaining(['public', 'workloadKind', 'startCommand', 'env:APP_MODE']) });
    expect(result?.fieldChanges?.join(' ')).toContain('APP_MODE');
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
    for (const field of ['target_port', 'min_replicas', 'image', 'external_enabled']) {
      expect(result.fields.some(name => name.endsWith('.' + field))).toBe(true);
    }
    expect(new Set(result.fieldChanges).size).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(result)).not.toMatch(/8080|9090|private-image|private-field-name|old-tag|new-tag/);
  });

  it('shows recorded numbers and withholds raw invalid or unrelated values', () => {
    const queue = { ...service, resource: { kind: 'queue', provider: 'gcp', name: 'emails' } };
    const [numeric, invalid, unrelated] = reportActions([
      { ...queue, diff: [{ field: 'ackDeadlineSeconds', from: '10', to: '60' }] },
      { ...queue, diff: [{ field: 'ackDeadlineSeconds', from: 'private-value', to: '120' }] },
      { ...service, diff: [{ field: 'unreviewed-private-name', from: 'before-secret', to: 'after-secret' }] },
    ]);
    expect(numeric?.fieldChanges?.[0]).toMatch(/\b10\b.*\b60\b/);
    expect(invalid?.fieldChanges).toHaveLength(1);
    expect(unrelated?.fieldChanges).not.toEqual(invalid?.fieldChanges);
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
    expect(partial?.fieldChanges).toHaveLength(2);
    expect(partial?.reason).toBeTruthy();
    expect(recovery?.reason).toBeTruthy();
    expect(old?.fieldChanges).toEqual([expect.stringMatching(/8000.*8080/), expect.stringMatching(/2.*3/)]);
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
    const targets = actions.map(action => action.githubSecretTarget);
    expect(new Set(targets.slice(0, 3)).size).toBe(3);
    expect(targets[1]).toContain('staging');
    expect(targets.slice(3)).toEqual([undefined, undefined, undefined]);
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
