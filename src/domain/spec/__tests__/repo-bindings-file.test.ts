import { getSecretStore } from '../../../adapters/secrets/secret-store.js';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'node:child_process';
import os from 'os';
import path from 'path';
import type { Environment } from '../../entities/environment.entity.js';
import type { Project } from '../../entities/project.entity.js';
import type { ServiceVolumeBinding, ServiceVolumeComponentBinding, ServiceVolumeTarget } from '../../ports/service-volume.port.js';
import { parseHostingBindings } from '../../ports/hosting.port.js';
import {
  mergeRepoPlatformBindings,
  publicPlatformBindings,
  readRepoBindingsFile,
  writeRepoBindingsForEnvironment,
} from '../repo-bindings-file.js';

it('keeps an in-flight database move worker pause with its original environment through checkout hydration', () => {
  const hostMoveWake = { phase: 'pausing', workers: [{ pool: 'worker', uid: 'uid', workflowCreated: 'time', enabled: true, instances: 0 }] };
  const base = { kind: 'opentofu', databaseHost: { identity: { id: 'host' } }, database: { instanceName: 'source' } };
  const local = { engine: { ...base, hostMoveWake } };
  const env: Environment = { id: 'child', projectId: 'project', name: 'staging', platformBindings: local, createdAt: new Date(0), updatedAt: new Date(0) };
  const portable = publicPlatformBindings(env, undefined);
  expect(portable).toEqual({ engine: base });
  expect(mergeRepoPlatformBindings(local, portable)).toEqual(local);
  expect(() => mergeRepoPlatformBindings({}, local)).toThrow(/worker pause/i);
  expect(() => mergeRepoPlatformBindings(local, { engine: { ...base, database: { instanceName: 'other' } } })).toThrow(/worker pause/i);
});

describe('staged service-volume binding merge', () => {
  const target = { projectId: 'project', environmentId: 'staging', serviceId: 'web', mountPath: '/data', instanceScope: { region: 'west' } };
  const staged = (components: Record<string, ServiceVolumeComponentBinding>): ServiceVolumeBinding => ({ provider: 'test-host', target, state: 'staged', components });
  const merge = (local: ServiceVolumeBinding, incoming: ServiceVolumeBinding) => mergeRepoPlatformBindings(
    { serviceVolumes: { web: local } }, { serviceVolumes: { web: incoming } }
  );

  it('preserves omitted local components and never downgrades acknowledged recovery', () => {
    const local = staged({ filesystem: { state: 'bound', externalId: 'fs-1' }, attachment: { state: 'identified', externalId: 'attachment-1' }, network: { state: 'creating' } });
    const stale = staged({ filesystem: { state: 'creating' }, attachment: { state: 'creating' } });
    expect(merge(local, stale)).toEqual({ serviceVolumes: { web: local } });
    expect(mergeRepoPlatformBindings({ serviceVolumes: { web: local } }, { serviceVolumes: {} })).toEqual({ serviceVolumes: { web: local } });
  });

  it('advances individual components without dropping unrelated local recovery', () => {
    const local = staged({ filesystem: { state: 'identified', externalId: 'fs-1' }, network: { state: 'creating' } });
    const incoming = staged({ filesystem: { state: 'bound', externalId: 'fs-1' }, attachment: { state: 'identified', externalId: 'attachment-1' } });
    expect(merge(local, incoming)).toEqual({ serviceVolumes: { web: staged({
      filesystem: { state: 'bound', externalId: 'fs-1' }, network: { state: 'creating' }, attachment: { state: 'identified', externalId: 'attachment-1' },
    }) } });
  });

  it('rejects conflicting acknowledged component IDs even when the incoming state is older', () => {
    expect(() => merge(staged({ filesystem: { state: 'bound', externalId: 'fs-1' } }), staged({ filesystem: { state: 'identified', externalId: 'fs-2' } }))).toThrow(/identity conflicts/);
  });

  it.each([
    { projectId: 'other' }, { environmentId: 'production' }, { serviceId: 'other' }, { mountPath: '/other' },
    { instanceScope: { region: 'east' } }, { instanceScope: undefined }, { instanceScope: { region: 'west', accountId: 'account' } },
  ] as Partial<ServiceVolumeTarget>[])('rejects target changes including scope additions and omissions: %j', (change) => {
    const local = staged({ filesystem: { state: 'bound', externalId: 'fs-1' } });
    expect(() => merge(local, { ...local, target: { ...target, ...change } })).toThrow(/identity conflicts/);
  });

  it('compares scope coordinates independent of object insertion order', () => {
    const local = { ...staged({ filesystem: { state: 'bound', externalId: 'fs-1' } }), target: { ...target, instanceScope: { region: 'west', accountId: 'account' } } };
    expect(merge(local, { ...local, target: { ...target, instanceScope: { accountId: 'account', region: 'west' } } })).toEqual({ serviceVolumes: { web: local } });
  });

  it('preserves native identity reused by distinct component resource kinds', () => {
    const filesystem = { state: 'bound' as const, externalId: 'same-id' };
    const policy = { state: 'identified' as const, externalId: 'same-id' };
    expect(merge(staged({ filesystem }), staged({ policy }))).toEqual({ serviceVolumes: { web: staged({ filesystem, policy }) } });
  });

  it('rejects duplicate same-kind ownership introduced by merging separate service roots', () => {
    const local = staged({ filesystem: { state: 'bound', externalId: 'same-id' } });
    const incoming = { ...local, target: { ...target, serviceId: 'api' } };
    expect(() => mergeRepoPlatformBindings({ serviceVolumes: { web: local } }, { serviceVolumes: { api: incoming } })).toThrow(/duplicate merged/);
  });

  it('preserves monotonic whole-volume recovery after adding staged merge support', () => {
    const local: ServiceVolumeBinding = { provider: 'test-host', target, state: 'bound', externalId: 'fs-1' };
    expect(merge(local, { provider: 'test-host', target, state: 'creating' })).toEqual({ serviceVolumes: { web: local } });
    expect(() => merge(local, { ...local, state: 'identified', externalId: 'fs-2' })).toThrow(/identity conflicts/);
  });

  it('rejects provider changes and both directions of staged/whole-volume reinterpretation', () => {
    const local = staged({ filesystem: { state: 'bound', externalId: 'fs-1' } });
    const legacy: ServiceVolumeBinding = { provider: 'test-host', target, state: 'bound', externalId: 'fs-1' };
    expect(() => merge(local, { ...local, provider: 'another-host' })).toThrow(/identity conflicts/);
    expect(() => merge(local, legacy)).toThrow(/identity conflicts/);
    expect(() => merge(legacy, local)).toThrow(/identity conflicts/);
  });
});

describe('repo bindings delegated metadata', () => {
  it('roundtrips the exact pending schedule and permanent provider UID through export and import', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-cron-bindings-'));
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/owner/app.git']);
    const now = new Date();
    const project: Project = { id: 'project', name: 'app', gitRemoteUrl: 'https://github.com/owner/app.git', defaultPlatform: 'cloudrun', policies: {}, createdAt: now, updatedAt: now };
    const scheduleActivation = { version: 1, state: 'pending', jobName: 'cron-job', jobUid: 'stable-uid', holdingImage: `registry.example/holding@sha256:${'a'.repeat(64)}` };
    const cron = { serviceId: 'cron-job', jobName: 'cron-job', resourceUid: 'stable-uid', resourceType: 'scheduledJob', workloadKind: 'cron', scheduleActivation };
    const environment: Environment = { id: 'env', projectId: project.id, name: 'staging', platformBindings: { provider: 'cloudrun', projectId: 'gcp-project', services: { cron }, apiToken: 'must-not-export' }, createdAt: now, updatedAt: now };
    const disabled = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      const file = writeRepoBindingsForEnvironment(project, environment, root)!;
      expect(readFileSync(file, 'utf8')).not.toContain('must-not-export');
      const imported = readRepoBindingsFile(project.name, root)!.document.environments.staging.platformBindings;
      const hydrated = parseHostingBindings({ platformBindings: mergeRepoPlatformBindings({}, imported) });
      expect(hydrated.services?.cron).toEqual(cron);
      expect(() => parseHostingBindings({ platformBindings: { ...imported, services: { cron: { ...cron, scheduleActivation: { ...scheduleActivation, rawProviderResponse: 'unexpected' } } } } })).toThrow();
      const { scheduleActivation: _pending, ...active } = cron;
      writeRepoBindingsForEnvironment(project, { ...environment, platformBindings: { ...environment.platformBindings, services: { cron: active } } }, root);
      const activatedImport = readRepoBindingsFile(project.name, root)!.document.environments.staging.platformBindings;
      const activated = parseHostingBindings({ platformBindings: mergeRepoPlatformBindings(imported, activatedImport) });
      expect(activated.services?.cron).toEqual(active);
      expect(activated.services?.cron).not.toHaveProperty('scheduleActivation');
    } finally {
      if (disabled === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = disabled;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['whole-volume', 'staged'])('roundtrips exact value-free %s recovery even for a secret-shaped service name', (kind) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-volume-bindings-'));
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/owner/app.git']);
    const now = new Date();
    const project: Project = { id: 'project', name: 'app', gitRemoteUrl: 'https://github.com/owner/app.git', defaultPlatform: 'railway', policies: {}, createdAt: now, updatedAt: now };
    const target = { projectId: 'rp', environmentId: 'staging', serviceId: 'service', mountPath: '/data', instanceScope: { region: 'west' } };
    const serviceVolumes = { 'token-api': kind === 'staged'
      ? { provider: 'test-host', target, state: 'staged', components: { filesystem: { state: 'bound', externalId: 'fs-1' }, attachment: { state: 'identified', externalId: 'attachment-1' }, network: { state: 'creating' } } }
      : { provider: 'railway', state: 'creating', target } };
    const environment: Environment = { id: 'env', projectId: project.id, name: 'staging', platformBindings: { serviceVolumes, apiToken: 'must-not-export' }, createdAt: now, updatedAt: now };
    const disabled = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      const file = writeRepoBindingsForEnvironment(project, environment, root)!;
      expect(file).toBeTruthy();
      const raw = readFileSync(file, 'utf8');
      expect(raw).not.toContain('must-not-export');
      expect(readRepoBindingsFile(project.name, root)!.document.environments.staging.platformBindings.serviceVolumes).toEqual(serviceVolumes);
      const imported = readRepoBindingsFile(project.name, root)!.document.environments.staging.platformBindings;
      expect(mergeRepoPlatformBindings({}, imported).serviceVolumes).toEqual(serviceVolumes);
    } finally {
      if (disabled === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = disabled;
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    ['unrelated remote', 'https://github.com/other/app.git', undefined, false],
    ['missing remote', undefined, undefined, false],
    ['matching normalized remote', 'git@github.com:owner/app.git', undefined, true],
    ['matching spec with wrong remote', 'https://github.com/other/app.git', 'app', false],
    ['matching spec without readable remote', undefined, 'app', false],
    ['different spec with matching remote', 'https://github.com/owner/app.git', 'other', false],
  ])('checks checkout ownership before creating or deleting bindings: %s', (_label, remote, specProject, permitted) => {
    const parent = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-bindings-identity-'));
    // Matching basenames must never override a known repository remote.
    const root = path.join(parent, 'app');
    execFileSync('git', ['init', '-q', root]);
    if (remote) execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
    const dir = path.join(root, '.hypervibe');
    if (specProject) {
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({
        version: 1, project: specProject, environments: {},
      }));
    }
    const now = new Date();
    const project: Project = {
      id: 'project', name: 'app', gitRemoteUrl: 'https://github.com/owner/app.git',
      defaultPlatform: 'railway', policies: {}, createdAt: now, updatedAt: now,
    };
    const environment: Environment = {
      id: 'environment', projectId: project.id, name: 'production',
      platformBindings: { provider: 'railway', projectId: 'bound-project' },
      createdAt: now, updatedAt: now,
    };
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      const file = path.join(dir, 'bindings.json');
      expect(writeRepoBindingsForEnvironment(project, environment, root)).toBe(permitted ? file : null);
      expect(existsSync(file)).toBe(permitted);
      mkdirSync(dir, { recursive: true });
      const original = JSON.stringify({
        version: 1, project: project.name,
        environments: { production: { platformBindings: environment.platformBindings } },
      });
      writeFileSync(file, original);
      expect(writeRepoBindingsForEnvironment(project, { ...environment, platformBindings: {} }, root)).toBeNull();
      expect(existsSync(file)).toBe(!permitted);
      if (!permitted) expect(readFileSync(file, 'utf8')).toBe(original);
    } finally {
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('distinguishes a missing bindings file from corrupt or cross-project state', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-bindings-read-safety-'));
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, '.hypervibe'));
    const file = path.join(root, '.hypervibe', 'bindings.json');
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      expect(readRepoBindingsFile('safe-app', root)).toBeNull();

      writeFileSync(file, '{"providerToken":"must-not-appear",', 'utf8');
      expect(() => readRepoBindingsFile('safe-app', root)).toThrow(/is not valid JSON/);
      try {
        readRepoBindingsFile('safe-app', root);
      } catch (error) {
        expect(String(error)).not.toContain('must-not-appear');
      }

      writeFileSync(file, JSON.stringify({ version: 1, project: 'safe-app', environments: [] }), 'utf8');
      expect(() => readRepoBindingsFile('safe-app', root)).toThrow(/does not match the repository bindings schema/);

      writeFileSync(file, JSON.stringify({
        version: 1,
        project: 'other-app',
        environments: {},
      }), 'utf8');
      expect(() => readRepoBindingsFile('safe-app', root)).toThrow(/belongs to project "other-app"/);
    } finally {
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite malformed or cross-project bindings files', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-bindings-write-safety-'));
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, '.hypervibe'));
    const file = path.join(root, '.hypervibe', 'bindings.json');
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const now = new Date('2026-09-05T00:00:00.000Z');
    const project: Project = {
      id: 'project-safe',
      name: 'safe-app',
      defaultPlatform: 'railway',
      policies: {},
      createdAt: now,
      updatedAt: now,
    };
    const environment: Environment = {
      id: 'environment-safe',
      projectId: project.id,
      name: 'production',
      platformBindings: { provider: 'railway', projectId: 'railway-project' },
      createdAt: now,
      updatedAt: now,
    };

    mkdirSync(path.join(root, '.hypervibe'), { recursive: true });
    writeFileSync(path.join(root, '.hypervibe', 'spec.json'), JSON.stringify({
      version: 1, project: project.name, environments: {},
    }));

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      const malformed = '{"secretValue":"do-not-overwrite",';
      writeFileSync(file, malformed, 'utf8');
      expect(() => writeRepoBindingsForEnvironment(project, environment, root)).toThrow(/is not valid JSON/);
      expect(readFileSync(file, 'utf8')).toBe(malformed);

      const crossProject = JSON.stringify({ version: 1, project: 'other-app', environments: {} });
      writeFileSync(file, crossProject, 'utf8');
      expect(() => writeRepoBindingsForEnvironment(project, environment, root)).toThrow(/belongs to project "other-app"/);
      expect(readFileSync(file, 'utf8')).toBe(crossProject);
    } finally {
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves sanitizer-omitted local fields without preserving removed public fields', () => {
    expect(mergeRepoPlatformBindings({
      github: {
        pagesCertificateAttempt: { domain: 'old.example.com' },
        publicReceipt: 'remove-me',
        openAIActionsSecretName: 'OPENAI_API_KEY',
        openAIActionsSecretHash: 'local-hash',
        openAIActionsSecretSyncedAt: '2026-08-20T00:00:00.000Z',
        delegatedActionsBindings: [{
          name: 'DEPLOY_PIN',
          target: 'repository',
          principal: 'github:alice',
          valueHash: 'local-delegated-hash',
          actionId: 'secret:github:repository:DEPLOY_PIN',
          syncedAt: '2026-08-20T00:00:00.000Z',
        }],
      },
      localOnlyProvider: { resourceId: 'preserved-top-level' },
    }, {
      github: {
        pagesCertificateAttempt: { domain: 'new.example.com' },
      },
    })).toEqual({
      github: {
        pagesCertificateAttempt: { domain: 'new.example.com' },
        openAIActionsSecretName: 'OPENAI_API_KEY',
        openAIActionsSecretHash: 'local-hash',
        openAIActionsSecretSyncedAt: '2026-08-20T00:00:00.000Z',
        delegatedActionsBindings: [{
          name: 'DEPLOY_PIN',
          target: 'repository',
          principal: 'github:alice',
          valueHash: 'local-delegated-hash',
          actionId: 'secret:github:repository:DEPLOY_PIN',
          syncedAt: '2026-08-20T00:00:00.000Z',
        }],
      },
      localOnlyProvider: { resourceId: 'preserved-top-level' },
    });
  });

  it('preserves nested CI secret hashes stripped from the repository export', () => {
    expect(mergeRepoPlatformBindings({
      ci: {
        deployBranch: {
          '.github/workflows/deploy.yml': {
            contentHash: 'old-content',
            syncedSecretHashes: { IMAGE_REGISTRY_TOKEN: 'local-hash' },
          },
        },
      },
    }, {
      ci: {
        deployBranch: {
          '.github/workflows/deploy.yml': {
            contentHash: 'new-content',
          },
        },
      },
    })).toEqual({
      ci: {
        deployBranch: {
          '.github/workflows/deploy.yml': {
            contentHash: 'new-content',
            syncedSecretHashes: { IMAGE_REGISTRY_TOKEN: 'local-hash' },
          },
        },
      },
    });
  });

  it('keeps delegated secret verifiers in local state instead of the repository export', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-delegated-bindings-'));
    mkdirSync(path.join(root, '.git'));
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const now = new Date('2026-07-17T00:00:00.000Z');
    const project: Project = {
      id: 'project-1',
      name: 'friend-app',
      defaultPlatform: 'railway',
      policies: {},
      createdAt: now,
      updatedAt: now,
    };
    const environment: Environment = {
      id: 'environment-1',
      projectId: project.id,
      name: 'production',
      platformBindings: {
        provider: 'railway',
        apiToken: 'must-never-be-written',
        github: {
          repositoryId: 'github-repository',
          delegatedActionsBindings: [{
            name: 'DEPLOY_PIN',
            target: 'repository',
            principal: 'github:alice',
            valueHash: 'github-verifier-must-stay-local',
            actionId: 'secret:github:repository:DEPLOY_PIN',
            syncedAt: now.toISOString(),
          }],
        },
        storageProviders: {
          railway: { projectId: 'railway-project', environmentId: 'railway-production' },
        },
        storage: {
          documents: {
            provider: 'railway',
            externalId: 'bucket-documents',
            region: 'sjc',
            services: ['web'],
            envKeys: ['AWS_S3_BUCKET_NAME'],
          },
        },
        delegatedEnvBindings: [{
          name: 'OWNER_MANAGED_SECRET',
          principal: 'github:alice',
          valueHash: 'runtime-verifier-must-stay-local',
          source: 'delegated-plan-input',
          syncedAt: now.toISOString(),
          applyRunId: 'apply-1',
          actionId: 'secret:OWNER_MANAGED_SECRET',
        }],
        runtimeRollouts: [{
          service: 'worker',
          provider: 'railway',
          serviceExternalId: 'railway-worker',
          baselineDeployment: { state: 'present', id: 'deployment-before-config' },
          requiredAt: now.toISOString(),
          applyRunId: 'apply-1',
          actionIds: ['secret:OWNER_MANAGED_SECRET'],
          operationId: 'database-rotation',
          configurationExpectationEncrypted: 'private-encrypted-runtime-expectation',
        }],
      },
      createdAt: now,
      updatedAt: now,
    };

    mkdirSync(path.join(root, '.hypervibe'), { recursive: true });
    writeFileSync(path.join(root, '.hypervibe', 'spec.json'), JSON.stringify({
      version: 1, project: project.name, environments: {},
    }));

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      const file = writeRepoBindingsForEnvironment(project, environment, root);
      expect(file).toBe(path.join(root, '.hypervibe', 'bindings.json'));
      const serialized = readFileSync(file!, 'utf8');
      const document = JSON.parse(serialized);

      expect(serialized).not.toContain('must-never-be-written');
      expect(serialized).not.toContain('runtime-verifier-must-stay-local');
      expect(serialized).not.toContain('github-verifier-must-stay-local');
      expect(document.environments.production.platformBindings.apiToken).toBeUndefined();
      expect(document.environments.production.platformBindings.github).toEqual({
        repositoryId: 'github-repository',
      });
      expect(document.environments.production.platformBindings.storage.documents).toMatchObject({
        provider: 'railway',
        externalId: 'bucket-documents',
        instanceScope: { projectId: 'railway-project', environmentId: 'railway-production' },
      });
      expect(document.environments.production.platformBindings.delegatedEnvBindings).toBeUndefined();
      expect(document.environments.production.platformBindings.runtimeRollouts).toBeUndefined();
      expect(serialized).not.toContain('private-encrypted-runtime-expectation');
      const imported = document.environments.production.platformBindings;
      expect(mergeRepoPlatformBindings(environment.platformBindings, imported).runtimeRollouts).toEqual(environment.platformBindings.runtimeRollouts);
      expect(() => mergeRepoPlatformBindings(environment.platformBindings, { ...imported, runtimeRollouts: [] })).toThrow(/local|private/i);
    } finally {
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores delegated secret verifiers from legacy repository bindings', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-legacy-secret-bindings-'));
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, '.hypervibe'));
    const file = path.join(root, '.hypervibe', 'bindings.json');
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;

    writeFileSync(file, JSON.stringify({
      version: 1,
      project: 'safe-app',
      environments: {
        production: {
          platformBindings: {
            provider: 'railway',
            delegatedEnvBindings: [{ valueHash: 'legacy-runtime-verifier' }],
            github: {
              repositoryId: 'github-repository',
              delegatedActionsBindings: [{ valueHash: 'legacy-actions-verifier' }],
            },
          },
        },
      },
    }), 'utf8');

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      const document = readRepoBindingsFile('safe-app', root)?.document;
      expect(document?.environments.production.platformBindings).toEqual({
        provider: 'railway',
        github: { repositoryId: 'github-repository' },
      });
    } finally {
      if (oldDisable === undefined) delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      else process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the generated file when an environment has no public bindings left', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'hypervibe-empty-bindings-'));
    mkdirSync(path.join(root, '.git'));
    const oldDisable = process.env.HYPERVIBE_DISABLE_REPO_SPEC;
    const now = new Date('2026-08-20T00:00:00.000Z');
    const project: Project = {
      id: 'project-empty',
      name: 'empty-bindings-app',
      defaultPlatform: 'railway',
      policies: {},
      createdAt: now,
      updatedAt: now,
    };
    const environment: Environment = {
      id: 'environment-empty',
      projectId: project.id,
      name: 'repository',
      platformBindings: {
        github: {
          pagesCertificateAttempt: {
            domain: 'old.example.com',
            attemptedAt: now.toISOString(),
            mode: 'reattach',
          },
        },
      },
      createdAt: now,
      updatedAt: now,
    };

    mkdirSync(path.join(root, '.hypervibe'), { recursive: true });
    writeFileSync(path.join(root, '.hypervibe', 'spec.json'), JSON.stringify({
      version: 1, project: project.name, environments: {},
    }));

    try {
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      const file = writeRepoBindingsForEnvironment(project, environment, root)!;
      expect(existsSync(file)).toBe(true);

      environment.platformBindings = {
        github: {
          openAIActionsSecretHash: 'local-only-hash',
          openAIActionsSecretSyncedAt: now.toISOString(),
        },
      };
      expect(writeRepoBindingsForEnvironment(project, environment, root)).toBeNull();
      expect(existsSync(file)).toBe(false);
    } finally {
      if (oldDisable === undefined) {
        delete process.env.HYPERVIBE_DISABLE_REPO_SPEC;
      } else {
        process.env.HYPERVIBE_DISABLE_REPO_SPEC = oldDisable;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('service instance intent export merge', () => {
  const intent = { version:1, provider:'railway', target:{projectId:'p',environmentId:'target',sourceEnvironmentId:'source',serviceId:'web'},
    sourceEnvironmentLocalId:'source-local',sourceBindingSha256:'a'.repeat(64),nativeFingerprint:'b'.repeat(64) };
  it('never suppresses a same-shaped new recovery using historical evidence alone', () => {
    const marker={provider:'railway',operation:'create',resourceName:'web',providerScope:{projectId:'p',environmentId:'target'},state:'unresolved'};
    const digest=canonicalJsonSha256(marker);
    const history=[{id:'history',digest,recordEncrypted:getSecretStore().encryptObject({marker,target:intent.target,serviceName:'web',disposition:'unresolved-not-retried'})}];
    expect(mergeRepoPlatformBindings({serviceInstanceCreateHistory:history},{serviceCreateRecovery:{web:marker}}).serviceCreateRecovery).toEqual({web:marker});
    expect(mergeRepoPlatformBindings({serviceInstanceCreateHistory:history,serviceCreateRecovery:{web:marker},
      serviceInstanceCreates:{web:{...intent,priorCreateRecoverySha256:digest}}},{serviceCreateRecovery:{web:marker}}).serviceCreateRecovery).toEqual({web:marker});
  });
  it('rejects an approval introduced by an untrusted repository even when intent identity matches',()=>{
    const approval={archiveId:'original',activeMarkerSha256:'d'.repeat(64),planId:'plan',actionId:'service:web',intentSha256:'e'.repeat(64)};
    expect(()=>mergeRepoPlatformBindings({serviceInstanceCreates:{web:intent}},
      {serviceInstanceCreates:{web:{...intent,recoveryApproval:approval}}})).toThrow(/cannot introduce or change/);
    expect(()=>mergeRepoPlatformBindings({},
      {serviceInstanceCreates:{web:{...intent,recoveryApproval:approval}}})).toThrow(/cannot introduce or change/);
  });
  it('requires independent private proof even when local and incoming approval fields match',()=>{
    const approved={...intent,completed:true,recoveryApproval:{archiveId:'original',activeMarkerSha256:'d'.repeat(64),planId:'plan',actionId:'service:web',intentSha256:'e'.repeat(64)}};
    expect(()=>mergeRepoPlatformBindings({serviceInstanceCreates:{web:approved},services:{web:{serviceId:'web'}}},
      {serviceInstanceCreates:{web:approved}})).toThrow(/approval could not be verified/);
  });
  it('preserves acknowledged progress when a repository still has the pre-dispatch intent', () => {
    expect(mergeRepoPlatformBindings({serviceInstanceCreates:{web:{...intent,workflowId:'workflow'}}},
      {serviceInstanceCreates:{web:intent}}).serviceInstanceCreates).toEqual({web:{...intent,workflowId:'workflow'}});
  });
  it('accepts an acknowledged export of the exact same pending attempt', () => {
    expect(mergeRepoPlatformBindings({serviceInstanceCreates:{web:intent}},
      {serviceInstanceCreates:{web:{...intent,workflowId:'workflow'}}}).serviceInstanceCreates).toEqual({web:{...intent,workflowId:'workflow'}});
  });
  it.each([
    {...intent,workflowId:'different'},
    {...intent,workflowId:'workflow',target:{...intent.target,serviceId:'other'}},
    {...intent,workflowId:'workflow',nativeFingerprint:'c'.repeat(64)},
    {...intent,workflowId:'workflow',completed:true},
  ])('rejects conflicting identity or untrusted completion: %j', incoming => {
    expect(()=>mergeRepoPlatformBindings({serviceInstanceCreates:{web:{...intent,workflowId:'workflow'}}},
      {serviceInstanceCreates:{web:incoming}})).toThrow(/Conflicting service instance recovery/);
  });
});
