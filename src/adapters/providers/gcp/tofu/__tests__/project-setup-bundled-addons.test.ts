import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EnginePlanResult, OpenTofuEngine } from '../../../../engine/opentofu/engine.js';
import { configurationDigest, engineStatePaths, fileDigest } from '../../../../engine/opentofu/workspace.js';
import { projectSpecSchema } from '../../../../../domain/spec/spec.schema.js';
import { declaredGcpBootstrapAddons } from '../../../../../domain/services/cloud-prepare.js';
import { buildGcpAddonContribution, buildGcpBootstrapConfiguration, executeGcpProjectSetup, gcpSetupBackend } from '../gcp-setup.backend.js';

const projectId = 'fixture-project';
let dataDir: string;
beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-project-addons-')); });
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

describe('first setup of a Google project whose environment declares storage', () => {
  it('previews the bundled storage permissions together with the project', async () => {
    const accounts = { projectId, deployServiceAccountEmail: `deploy@${projectId}.iam.gserviceaccount.com`,
      runtimeServiceAccountEmail: `runtime@${projectId}.iam.gserviceaccount.com` };
    const spec = projectSpecSchema.parse({ version: 1, project: 'fixture', environments: { production: {
      hosting: { provider: 'cloudrun', region: 'us-central1' }, services: { web: { workloadKind: 'web' } },
      storage: { documents: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: ['web'] } } } } });
    const extraContributions = declaredGcpBootstrapAddons(spec, 'production').map(addon => buildGcpAddonContribution(addon, accounts));
    expect(extraContributions.map(item => item.id)).toEqual(['prepare-gcs-lifecycle']);
    const configuration = buildGcpBootstrapConfiguration({ ...accounts, displayName: 'Fixture', billingAccountName: 'billingAccounts/ABC123-456789-DEF012' });
    const bundledOnly = Object.keys(extraContributions[0]!.configuration.resources).filter(address => !configuration.resources[address]);
    expect(bundledOnly.length).toBeGreaterThan(0);

    const paths = engineStatePaths({ provider: 'gcp', projectId: 'local-fixture', environmentId: projectId, partition: 'project-shared' }, dataDir);
    // A new project has nothing yet, so the engine plans to create every declared resource.
    const plan: OpenTofuEngine['plan'] = async ({ configuration: planned, planId }) => {
      const planFile = path.join(paths.plans, planId + '.tfplan');
      fs.mkdirSync(paths.plans, { recursive: true });
      fs.writeFileSync(planFile, planId);
      const id = 'opentofu:' + planId;
      const segment = { id, engine: 'opentofu' as const, configurationDigest: configurationDigest(planned), planDigest: fileDigest(planFile), engineVersion: '1.13.9', providerVersions: {} };
      const result: EnginePlanResult = { ok: true, segmentId: id, segment, blockers: [], unmanagedDeletes: [], planFile,
        actions: Object.entries(planned.resources).map(([address, resource]) => ({ id: resource.actionId, verified: true, type: 'create' as const, reason: resource.name,
          resource: { kind: resource.kind, provider: 'gcp', name: resource.name }, metadata: { engineSegment: { ...segment, addresses: [address] } } })) };
      return result;
    };
    const engine = { plan, apply: async () => ({ outcomes: {}, diagnostics: [] }),
      inspectState: async () => ({ ok: true as const, present: false as const }), recoverTaintedResource: async () => ({ ok: true as const }) };

    const preview = await executeGcpProjectSetup(gcpSetupBackend, { projectId: 'local-fixture', gcpProjectId: projectId, dataDir,
      auth: { env: {}, redact: [] }, contribution: { id: 'bootstrap', configuration }, extraContributions,
      authorization: { mode: 'preview' } }, { engine });

    expect(preview.error).toBeUndefined();
    expect(preview.success).toBe(true);
  });
});
