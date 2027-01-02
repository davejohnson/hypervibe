import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { SqliteAdapter, getDb } from '../../../adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../../adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../../adapters/db/repositories/environment.repository.js';
import { readRepoSpecFile } from '../repo-spec-file.js';
import { SpecStore } from '../spec.store.js';
import { environmentDeploymentContractHash } from '../../services/deployment-contract.service.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../../server.js';
import { runWithWorkspaceDirectories } from '../../../lib/workspace-context.js';
import { parseToolEnvelope } from '../../../tools/__tests__/tool-result.js';
import * as publishedSetup from '../../../application/production-git.js';
import { parseCommittedProjectSpecV1 } from '../../../application/hosted/committed-spec-inspection.js';
import { createHash } from 'node:crypto';
import { admitEngineCiRelease } from '../engine-ci-binding.js';
import {
  registerImperativeFixtureProvider,
  unregisterImperativeFixtureProvider,
} from '../../../test/imperative-fixture-provider.js';

import type { Project } from '../../entities/project.entity.js';

let directory: string;
let originalCwd: string;

beforeEach(() => {
  registerImperativeFixtureProvider();
  originalCwd = process.cwd();
  vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
  SqliteAdapter.resetInstance();
  directory = mkdtempSync(path.join(tmpdir(), 'hypervibe-retired-spec-'));
  SqliteAdapter.getInstance(path.join(directory, 'test.db')).migrate();
});

afterEach(() => {
  unregisterImperativeFixtureProvider();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(originalCwd);
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function createGitRepo(name: string, specDocument: Record<string, unknown>): string {
  const repoDir = path.join(directory, name);
  mkdirSync(path.join(repoDir, '.hypervibe'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], { cwd: repoDir, stdio: 'pipe' });
  writeFileSync(path.join(repoDir, '.hypervibe', 'spec.json'), JSON.stringify(specDocument, null, 2) + '\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial spec'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], { cwd: repoDir, stdio: 'pipe' });
  return repoDir;
}

function makeProject(name: string): Project {
  return new ProjectRepository().create({
    name,
    defaultPlatform: 'railway',
    gitRemoteUrl: `https://github.com/acme/${name}.git`,
    policies: {},
  });
}

function legacySpecDocument(projectName: string): Record<string, unknown> {
  return {
    version: 1,
    project: projectName,
    gitRemoteUrl: `https://github.com/acme/${projectName}.git`,
    devops: {
      code: { provider: 'github', scope: `acme/${projectName}` },
      ci: {
        provider: 'github-actions',
        repositoryVariables: { LEGACY_FLAG: '1' },
      },
    },
    github: {
      actions: {
        'tester-setup': {
          kind: 'environment-task',
          environment: 'staging',
          service: 'web',
          command: ['npm', 'run', 'setup-testers'],
        },
      },
    },
    environments: {
      staging: {
        production: false,
        hosting: { provider: 'fixture-hosting' },
        database: {
          provider: 'fixture-hosting',
          engine: 'postgres',
          credentialAliases: ['STAGING_DATABASE_URL'],
          freshInitialization: true,
          resilience: {
            checkpoint: { enabled: true },
            restoreDrill: { enabled: true },
          },
        },
        backups: {
          mode: 'daily',
          destination: { provider: 's3', bucket: 'old-backups' },
          runnerImage: 'node:22',
          fileReferenceQueries: ['SELECT 1'],
        },
        runtimeObservation: { enabled: true },
        inboundTestEmail: { enabled: true },
        messaging: { provider: 'twilio' },
        autofix: { enabled: true },
        services: {
          web: {},
        },
      },
    },
  };
}

function rawInsertSpec(
  projectId: string,
  revision: number,
  document: unknown,
  writer: { version: string; schema: string } = { version: '0.1.50', schema: '0123456789abcdef' }
) {
  getDb().prepare(`
    INSERT INTO project_specs (id, project_id, revision, document, created_at, writer_version, writer_schema)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(`row-${revision}`, projectId, revision, JSON.stringify(document), new Date().toISOString(), writer.version, writer.schema);
}

describe('curated retired spec field tolerance', () => {
  it.each(['cloudrun', 'aws', 'azure'])('keeps an older %s app readable and rejects new rotation settings', provider => {
    const project = new ProjectRepository().create({ name: 'old-secret-settings', defaultPlatform: 'railway' });
    rawInsertSpec(project.id, 1, { version: 1, project: project.name, environments: { staging: {
      hosting: { provider }, services: { web: {} }, secretRotation: { everyDays: 30 }, database: { engine: 'postgres', passwordGeneration: 4 },
    } } });
    const store = new SpecStore();
    const current = store.get(project)!.spec.environments.staging!;
    expect(current).not.toHaveProperty('secretRotation');
    expect(current.database).not.toHaveProperty('passwordGeneration');
    const revised = store.merge(project, { environments: { staging: { services: { web: { healthCheckPath: '/ready' } } } } });
    expect(revised.spec.environments.staging!.services.web!.healthCheckPath).toBe('/ready');
    for (const patch of [{ secretRotation: { everyDays: 30 } }, { database: { passwordGeneration: 5 } }]) {
      expect(() => store.merge(project, { environments: { staging: patch } })).toThrow(/rotation|passwordGeneration/i);
    }
  });

  it('readRepoSpecFile silently removes retired fields and keeps the raw document for contract hashing', () => {
    const rawDoc = legacySpecDocument('hls-legacy');
    const repoDir = createGitRepo('hls-legacy', rawDoc);

    const file = readRepoSpecFile(repoDir);
    expect(file).not.toBeNull();
    expect(file!.spec.project).toBe('hls-legacy');
    expect(file!.spec.environments.staging.database).toEqual({
      provider: 'fixture-hosting',
      engine: 'postgres',
    });
    expect(file!.spec.environments.staging.backups).toEqual({ mode: 'daily' });
    expect(file!.spec.devops?.ci).toEqual({ provider: 'github-actions', runner: { mode: 'provider-hosted' } });
    expect(file!.spec.github?.actions).toEqual({});

    // Preserving the unmodified raw document ensures the local deployment contract
    // hash matches GitHub Actions hashing the committed .hypervibe/spec.json bytes.
    expect(file!.document).toEqual(rawDoc);
    expect(environmentDeploymentContractHash(file!.document as Record<string, unknown>, 'staging'))
      .toBe(environmentDeploymentContractHash(rawDoc as Record<string, unknown>, 'staging'));
  });

  it('still rejects unknown or typoed fields in .hypervibe/spec.json', () => {
    const repoDir = createGitRepo('bad-field-app', {
      version: 1,
      project: 'bad-field-app',
      environments: {
        staging: {
          hosting: { provider: 'railway' },
          typoedField: true,
          services: { web: {} },
        },
      },
    });

    expect(() => readRepoSpecFile(repoDir)).toThrow(/does not match the project spec schema.*typoedField/i);
  });

  it('SpecStore silently strips retired fields on stored reads and merge while keeping replace strict', () => {
    const project = makeProject('stored-legacy');
    const legacy = legacySpecDocument(project.name);
    rawInsertSpec(project.id, 1, legacy);

    const store = new SpecStore();
    const inspected = store.getForInspection(project);
    expect(inspected).not.toBeNull();
    expect(inspected!.spec.environments.staging.database).toEqual({
      provider: 'fixture-hosting',
      engine: 'postgres',
    });

    const read = store.get(project);
    expect(read).not.toBeNull();
    expect(read!.spec.github?.actions).toEqual({});

    // Direct writes with retired fields remain strictly rejected.
    expect(() => store.replace(project, legacy)).toThrow();

    // Merging a valid patch onto a legacy stored spec cleans out retired fields.
    const merged = store.merge(project, {
      environments: {
        staging: {
          services: {
            web: { healthCheckPath: '/health' },
          },
        },
      },
    });
    expect(merged.revision).toBe(2);
    expect(merged.spec.environments.staging.services.web.healthCheckPath).toBe('/health');

    // Introducing a retired field through merge still fails closed.
    expect(() => store.merge(project, {
      environments: {
        staging: {
          database: {
            credentialAliases: ['SHOULD_REJECT'],
          },
        },
      },
    })).toThrow();
  });

  it('silently drops retired fields through hv_spec, hv_status, and hv_plan without warning or blocking legacy repos', async () => {
    const project = makeProject('legacy-tools-app');
    const rawDoc = legacySpecDocument(project.name);
    const repoDir = createGitRepo('legacy-tools-app', rawDoc);
    const parsedLegacy = readRepoSpecFile(repoDir)!.spec;
    vi.spyOn(publishedSetup, 'readPublishedSetup').mockResolvedValue({
      defaultCommit: 'a'.repeat(40),
      defaultBranch: 'main',
      spec: parsedLegacy,
    });

    const server = createServer();
    const client = new Client({ name: 'retired-spec-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      return parseToolEnvelope(res);
    };
    try {
      await runWithWorkspaceDirectories([repoDir], async () => {
        const retiredWarningPattern = /Ignored retired|credentialAliases|tester-setup|inboundTestEmail|runtimeObservation|messaging|autofix|repositoryVariables|freshInitialization|restoreDrill|checkpoint|fileReferenceQueries/i;
        const readRes = await call('hv_spec', { project: project.name });
        expect(readRes.ok).toBe(true);
        expect(readRes.warnings?.some(w => retiredWarningPattern.test(w))).toBeFalsy();

        const statusRes = await call('hv_status', { project: project.name });
        expect(statusRes.error).toBeUndefined();
        expect(statusRes.ok).toBe(true);
        expect(statusRes.warnings?.some(w => retiredWarningPattern.test(w))).toBeFalsy();

        const planRes = await call('hv_plan', { project: project.name, env: 'staging' });
        expect(planRes.error).toBeUndefined();
        expect(planRes.ok).toBe(true);
        expect(planRes.warnings?.some(w => retiredWarningPattern.test(w))).toBeFalsy();

        // Attempting to write retired fields via hv_spec remains rejected.
        const writeRes = await call('hv_spec', {
          project: project.name,
          spec: {
            environments: {
              staging: {
                database: {
                  credentialAliases: ['NEW_ALIAS'],
                },
              },
            },
          },
        });
        expect(writeRes.ok).toBe(false);
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('admitEngineCiRelease parses a legacy rawSpec with retired fields while hashing raw bytes', () => {
    const rawSpec = {
      version: 1,
      project: 'aws-legacy',
      gitRemoteUrl: 'https://github.com/acme/aws-legacy.git',
      environments: {
        staging: {
          production: false,
          hosting: { provider: 'aws', region: 'us-east-1' },
          deploy: { strategy: 'branch', branch: 'main', autoDeploy: true },
          runtimeObservation: { enabled: true },
          services: { web: {} },
        },
      },
    };
    const hash = environmentDeploymentContractHash(rawSpec, 'staging');
    const result = admitEngineCiRelease({
      rawSpec,
      bindings: {
        version: 1,
        project: 'aws-legacy',
        environments: {
          staging: {
            platformBindings: {
              engineCi: {
                version: 1,
                provider: 'aws',
                environmentName: 'staging',
                environmentId: 'env-1',
                production: false,
                autoDeploy: true,
                repository: 'acme/aws-legacy',
                branch: 'main',
                region: 'us-east-1',
                prefix: 'hv-aws-legacy',
                appliedContractHash: hash,
                services: {
                  web: {
                    serviceId: 'arn:aws:ecs:us-east-1:123456789012:service/hv-aws-legacy/hv-aws-legacy-web',
                    workloadKind: 'web',
                    resourceType: 'ecs-express',
                    region: 'us-east-1',
                  },
                },
                aws: {
                  accountId: '123456789012',
                  roleArn: 'arn:aws:iam::123456789012:role/hypervibe/app/hv-aws-legacy-ci',
                  buildProjectArn: 'arn:aws:codebuild:us-east-1:123456789012:project/hv-aws-legacy-images',
                  sourceBucket: 'hv-aws-legacy-build-123456789012',
                  repositoryUrl: '123456789012.dkr.ecr.us-east-1.amazonaws.com/hv-aws-legacy',
                },
              },
            },
          },
        },
      },
      environmentName: 'staging',
      repository: 'acme/aws-legacy',
      ref: 'refs/heads/main',
      sha: 'a'.repeat(40),
    });
    expect(result.status).toBe('ready');
  });

  it('still fails closed with spec-writer-mismatch when a strictly newer release wrote a retired field name', () => {
    const project = makeProject('newer-writer-legacy-name');
    rawInsertSpec(project.id, 1, legacySpecDocument(project.name), {
      version: '99.0.0',
      schema: 'f'.repeat(16),
    });

    const store = new SpecStore();
    expect(() => store.get(project)).toThrow(/newer|upgrade|99\.0\.0/i);
    expect(() => store.getHistoricalRevision(project.id, 1)).toThrow(/newer|upgrade|99\.0\.0/i);
  });

  it('adopts a legacy repo spec once without re-adopting on repeat reads and parses historical revisions', async () => {
    const project = makeProject('adopt-stable-legacy');
    const rawDoc = legacySpecDocument(project.name);
    const repoDir = createGitRepo(project.name, rawDoc);
    const store = new SpecStore();

    await runWithWorkspaceDirectories([repoDir], async () => {
      const first = store.get(project);
      expect(first?.adopted).toBe(true);
      expect(first?.revision).toBe(1);

      const second = store.get(project);
      expect(second?.adopted).toBeUndefined();
      expect(second?.revision).toBe(1);

      const inspected = store.getForInspection(project);
      expect(inspected?.revision).toBe(1);
    });

    // Stored historical revision containing retired fields parses cleanly for rollback inspection.
    rawInsertSpec(project.id, 2, rawDoc);
    const historical = store.getHistoricalRevision(project.id, 2);
    expect(historical.status).toBe('parsed');
  });

  it('readPublishedSetup tolerates retired fields on the default branch of origin', async () => {
    const bareDir = path.join(directory, 'published-origin.git');
    execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'pipe' });
    const workDir = path.join(directory, 'published-work');
    mkdirSync(path.join(workDir, '.hypervibe'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: workDir, stdio: 'pipe' });
    writeFileSync(
      path.join(workDir, '.hypervibe', 'spec.json'),
      JSON.stringify(legacySpecDocument('published-legacy'), null, 2) + '\n'
    );
    execFileSync('git', ['add', '.'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial legacy spec'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: workDir, stdio: 'pipe' });

    const published = await publishedSetup.readPublishedSetup(workDir);
    expect(published.spec?.project).toBe('published-legacy');
    expect(published.spec?.environments.staging.database).toEqual({
      provider: 'fixture-hosting',
      engine: 'postgres',
    });
  });

  it('rejects malformed environment-task entries, accepts valid legacy specs in hosted committed inspection, and supersedes newer-writer revisions on repaired checkouts', async () => {
    // Malformed environment-task (invalid ID / non-array command / missing service) stays rejected.
    const badTaskRepo = createGitRepo('malformed-task-app', {
      version: 1,
      project: 'malformed-task-app',
      github: {
        actions: {
          testerSetup: {
            kind: 'environment-task',
            environment: 'staging',
            command: 'npm run setup-testers',
          },
        },
      },
      environments: {
        staging: { hosting: { provider: 'railway' }, services: { web: {} } },
      },
    });
    expect(() => readRepoSpecFile(badTaskRepo)).toThrow(/does not match the project spec schema/i);

    // Hosted committed-spec inspection accepts valid legacy retired fields while scanning raw content.
    const rawDoc = legacySpecDocument('hosted-legacy');
    const bytes = Buffer.from(JSON.stringify(rawDoc, null, 2) + '\n', 'utf8');
    const inspected = parseCommittedProjectSpecV1({
      schemaVersion: 1,
      provider: 'github',
      repository: {
        id: 'repo-1',
        path: 'acme/hosted-legacy',
        remoteIdentity: 'github.com/acme/hosted-legacy',
      },
      revision: 'b'.repeat(40),
      contentSha256: createHash('sha256').update(bytes).digest('hex'),
      content: bytes,
    });
    expect(inspected.spec.project).toBe('hosted-legacy');
    expect(inspected.receipt.status).toBe('accepted');

    // A repaired checkout supersedes a strictly newer writer revision rather than reusing it.
    const project = makeProject('repaired-newer-writer');
    rawInsertSpec(project.id, 1, legacySpecDocument(project.name), {
      version: '99.0.0',
      schema: 'f'.repeat(16),
    });
    const cleanRepo = createGitRepo(project.name, {
      version: 1,
      project: project.name,
      gitRemoteUrl: `https://github.com/acme/${project.name}.git`,
      environments: {
        staging: {
          production: false,
          hosting: { provider: 'railway' },
          database: { provider: 'railway', engine: 'postgres' },
          services: { web: {} },
        },
      },
    });
    await runWithWorkspaceDirectories([cleanRepo], async () => {
      const res = new SpecStore().get(project);
      expect(res?.adopted).toBe(true);
      expect(res?.revision).toBe(2);
    });
  });

  it('tolerates retired secrets.*.credential and retired local-only bindings without deadlocking hv_status or hv_spec', async () => {
    const project = makeProject('billforge-legacy-upgrade');
    const rawDoc = {
      version: 1,
      project: project.name,
      gitRemoteUrl: `https://github.com/acme/${project.name}.git`,
      secrets: {
        STAGING_AUTH_TEST_INBOX_TOKEN: {
          credential: {
            role: 'staging-auth-test-inbox',
            label: 'Staging login test inbox token',
            purpose: 'Reads temporary verification email.',
            source: 'dotenv:.env.staging#STAGING_AUTH_TEST_INBOX_TOKEN',
            kind: 'opaque',
          },
          ownership: 'delegated',
          principal: 'Staging auth tests',
          environments: ['gcp'],
          required: true,
          driftPolicy: 'preserve',
        },
        SESSION_SECRET: {
          credential: { role: 'session', label: 'Session secret', purpose: 'Signs sessions', kind: 'opaque' },
          ownership: 'hypervibe',
          generator: 'random-base64url-32-v1',
          generation: 1,
          environments: ['gcp'],
        },
      },
      environments: {
        gcp: {
          production: false,
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          inboundTestEmail: {
            hostname: 'signup-checks.staging.example.com',
            service: 'web',
          },
          services: { web: {} },
        },
      },
    };
    const repoDir = createGitRepo(project.name, rawDoc);
    const exportedBindings = {
      provider: 'cloudrun',
      projectId: 'hv-app-012345',
      region: 'us-central1',
      services: { web: { serviceId: 'web-123' } },
      engine: {
        kind: 'opentofu',
        domains: ['staging.example.com'],
      },
    };
    writeFileSync(
      path.join(repoDir, '.hypervibe', 'bindings.json'),
      JSON.stringify({
        version: 1,
        project: project.name,
        environments: {
          gcp: { platformBindings: exportedBindings },
        },
      }, null, 2) + '\n'
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'add exported bindings'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repoDir, stdio: 'pipe' });

    // Simulate pre-upgrade local SQLite state containing both the legacy spec revision
    // and previously local-only binding keys that were never exported to bindings.json.
    rawInsertSpec(project.id, 1, rawDoc);
    new EnvironmentRepository().create({
      projectId: project.id,
      name: 'gcp',
      platformBindings: {
        ...exportedBindings,
        testInboundEmail: { state: 'submitted', hostname: 'signup-checks.staging.example.com' },
        testInboundRetirement: { state: 'completed' },
        'dnsEngine_test-inbound-email': { version: 1, domain: 'signup-checks.staging.example.com' },
        engine: {
          ...exportedBindings.engine,
          hostMoveWake: { phase: 'resumed', workers: [] },
        },
      },
    });

    const server = createServer();
    const client = new Client({ name: 'retired-upgrade-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      return parseToolEnvelope(res);
    };
    try {
      await runWithWorkspaceDirectories([repoDir], async () => {
        const readRes = await call('hv_spec', { project: project.name });
        expect(readRes.ok).toBe(true);
        expect(readRes.warnings?.some(w => /Ignored retired|credential|inboundTestEmail/i.test(w))).toBeFalsy();

        const runsRes = await call('hv_runs', { project: project.name });
        expect(runsRes.ok).toBe(true);

        const statusRes = await call('hv_status', { project: project.name, env: 'gcp' });
        // Reaches the live Cloud Run connection check instead of failing on retired spec fields or bindings conflicts.
        expect(statusRes.error?.message).toMatch(/Google Cloud connection/i);
        expect(statusRes.error?.message).not.toMatch(/credential|bindings conflict/i);

        // Updating an unrelated field via hv_spec succeeds and cleans retired fields out of .hypervibe/spec.json.
        const updateRes = await call('hv_spec', {
          project: project.name,
          spec: {
            environments: {
              gcp: {
                services: { web: { healthCheckPath: '/health' } },
              },
            },
          },
        });
        expect(updateRes.ok).toBe(true);
        const writtenSpec = JSON.parse(readFileSync(path.join(repoDir, '.hypervibe', 'spec.json'), 'utf8'));
        expect(writtenSpec.secrets.STAGING_AUTH_TEST_INBOX_TOKEN.credential).toBeUndefined();
        expect(writtenSpec.secrets.SESSION_SECRET.credential).toBeUndefined();
        expect(writtenSpec.environments.gcp.inboundTestEmail).toBeUndefined();

        // Introducing secrets.*.credential in a new write stays strictly rejected.
        const writeCredentialRes = await call('hv_spec', {
          project: project.name,
          spec: {
            secrets: {
              STAGING_AUTH_TEST_INBOX_TOKEN: {
                credential: { role: 'legacy', label: 'Legacy', purpose: 'Blocked', kind: 'opaque' },
              },
            },
          },
        });
        expect(writeCredentialRes.ok).toBe(false);
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
