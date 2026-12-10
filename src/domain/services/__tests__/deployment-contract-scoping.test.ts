import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import {
  environmentDeploymentContract,
  environmentDeploymentContractHash,
  legacyEnvironmentDeploymentContractHash,
} from '../deployment-contract.service.js';
import { checkManagedCiAppliedContractBeforeTrigger } from '../ci-deploy.service.js';
import { releaseEvidenceValidationRuntime } from '../github-ops.service.js';
import { inspectRollbackEvidence } from '../rollback-preflight-evidence.js';
import { admitEngineCiRelease } from '../../spec/engine-ci-binding.js';
import { projectSpecSchema } from '../../spec/spec.schema.js';
import type { GitHubAdapter } from '../../../adapters/providers/github/github.adapter.js';

function loadValidator() {
  const mod = {
    exports: {} as {
      deploymentContractFingerprint(spec: unknown, environmentName: string): string;
      legacyDeploymentContractFingerprint?: (spec: unknown, environmentName: string) => string;
      validateReleaseEvidence(evidence: unknown, expected: Record<string, unknown>): { imageUri: string | null; resources: unknown[] };
    },
  };
  new Function('require', 'module', 'exports', releaseEvidenceValidationRuntime())(
    createRequire(import.meta.url),
    mod,
    mod.exports
  );
  return mod.exports;
}

const BASE_SPEC = {
  version: 1,
  project: 'hls',
  gitRemoteUrl: 'git@github.com:dave/hls.git',
  secrets: {
    RESEND_API_KEY: {
      ownership: 'delegated',
      principal: 'owner',
      environments: ['staging', 'production'],
      required: true,
      driftPolicy: 'preserve',
    },
    PROD_ONLY_TOKEN: {
      ownership: 'delegated',
      principal: 'owner',
      environments: ['production'],
      required: true,
      driftPolicy: 'preserve',
    },
  },
  environments: {
    staging: {
      hosting: { provider: 'railway' },
      services: { web: { workloadKind: 'web' } },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
    },
    production: {
      hosting: { provider: 'railway' },
      services: { web: { workloadKind: 'web' } },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
    },
  },
};

describe('deployment contract per-environment scoping (#1226)', () => {
  it('does not invalidate production when a sibling environment is added to shared secret.environments', () => {
    const validator = loadValidator();
    const withStagingGcp = {
      ...BASE_SPEC,
      secrets: {
        ...BASE_SPEC.secrets,
        RESEND_API_KEY: {
          ...BASE_SPEC.secrets.RESEND_API_KEY,
          environments: ['staging', 'staging-gcp', 'production'],
        },
      },
      environments: {
        ...BASE_SPEC.environments,
        'staging-gcp': {
          hosting: { provider: 'cloudrun', region: 'northamerica-northeast2' },
          services: { web: { workloadKind: 'web' } },
          deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
        },
      },
    };

    expect(environmentDeploymentContractHash(withStagingGcp, 'production'))
      .toBe(environmentDeploymentContractHash(BASE_SPEC, 'production'));
    expect(validator.deploymentContractFingerprint(withStagingGcp, 'production'))
      .toBe(validator.deploymentContractFingerprint(BASE_SPEC, 'production'));
    expect(validator.deploymentContractFingerprint(withStagingGcp, 'production'))
      .toBe(environmentDeploymentContractHash(withStagingGcp, 'production'));
  });

  it('does not invalidate production when adding or editing sibling githubActions.environments on a production secret', () => {
    const validator = loadValidator();
    const withStagingGithubDest = {
      ...BASE_SPEC,
      secrets: {
        ...BASE_SPEC.secrets,
        PROD_ONLY_TOKEN: {
          ...BASE_SPEC.secrets.PROD_ONLY_TOKEN,
          githubActions: { environments: ['staging'] },
        },
      },
    };

    // Adding a staging-only GitHub Actions destination must not change production's contract.
    expect(environmentDeploymentContractHash(withStagingGithubDest, 'production'))
      .toBe(environmentDeploymentContractHash(BASE_SPEC, 'production'));
    expect(validator.deploymentContractFingerprint(withStagingGithubDest, 'production'))
      .toBe(validator.deploymentContractFingerprint(BASE_SPEC, 'production'));
    expect(environmentDeploymentContract(withStagingGithubDest, 'production')).toEqual(
      environmentDeploymentContract(BASE_SPEC, 'production')
    );

    // Adding production itself or repository-wide GitHub Actions destination MUST change production's contract.
    const withProdGithubDest = {
      ...BASE_SPEC,
      secrets: {
        ...BASE_SPEC.secrets,
        PROD_ONLY_TOKEN: {
          ...BASE_SPEC.secrets.PROD_ONLY_TOKEN,
          githubActions: { environments: ['staging', 'production'] },
        },
      },
    };
    expect(environmentDeploymentContractHash(withProdGithubDest, 'production'))
      .not.toBe(environmentDeploymentContractHash(BASE_SPEC, 'production'));

    const withProdAndStagingGcpGithubDest = {
      ...BASE_SPEC,
      secrets: {
        ...BASE_SPEC.secrets,
        PROD_ONLY_TOKEN: {
          ...BASE_SPEC.secrets.PROD_ONLY_TOKEN,
          githubActions: { environments: ['staging', 'staging-gcp', 'production'] },
        },
      },
    };
    expect(environmentDeploymentContractHash(withProdAndStagingGcpGithubDest, 'production'))
      .toBe(environmentDeploymentContractHash(withProdGithubDest, 'production'));

    const withRepoGithubDest = {
      ...BASE_SPEC,
      secrets: {
        ...BASE_SPEC.secrets,
        PROD_ONLY_TOKEN: {
          ...BASE_SPEC.secrets.PROD_ONLY_TOKEN,
          githubActions: { repository: true, environments: ['staging'] },
        },
      },
    };
    expect(environmentDeploymentContractHash(withRepoGithubDest, 'production'))
      .not.toBe(environmentDeploymentContractHash(BASE_SPEC, 'production'));
  });

  it('keeps legacy v4 release evidence valid when rolling back after upgrading to scoped contract hashes', () => {
    const validator = loadValidator();
    expect(typeof validator.legacyDeploymentContractFingerprint).toBe('function');
    const legacyHash = validator.legacyDeploymentContractFingerprint!(BASE_SPEC, 'production');
    const currentHash = validator.deploymentContractFingerprint(BASE_SPEC, 'production');
    expect(legacyHash).not.toBe(currentHash);

    const sha = 'a'.repeat(40);
    const programFingerprint = 'b'.repeat(64);
    const bindingsFingerprint = 'c'.repeat(64);
    const imageUri = `ghcr.io/dave/hls@sha256:${'9'.repeat(64)}`;
    const scope = { providerProjectId: 'proj-1', providerEnvironmentId: 'env-1' };
    const resources = [{ logicalName: 'web', workloadKind: 'web', providerResourceType: 'service', providerResourceId: 'svc-1' }];
    const evidence = {
      version: 4,
      provider: 'railway',
      environment: 'production',
      deploymentContractFingerprint: legacyHash,
      source: { repository: 'dave/hls', sha },
      target: {
        scope,
        bindingsFingerprint,
        resources: resources.map((r) => ({ ...r, imageUri })),
      },
      programFingerprint,
      verifiedAt: '2026-12-01T00:00:00.000Z',
    };

    expect(() => validator.validateReleaseEvidence(evidence, {
      label: 'Rollback',
      provider: 'railway',
      environment: 'production',
      repository: 'dave/hls',
      sha,
      target: { scope, bindingsFingerprint, resources },
      programFingerprint,
      deploymentContractFingerprint: currentHash,
      acceptedDeploymentContractFingerprints: [currentHash, legacyHash],
      requireImmutableImage: true,
    })).not.toThrow();

    // Still rejects an unrelated hash.
    const unrelated = createHash('sha256').update('tampered').digest('hex');
    expect(() => validator.validateReleaseEvidence({ ...evidence, deploymentContractFingerprint: unrelated }, {
      label: 'Rollback',
      provider: 'railway',
      environment: 'production',
      repository: 'dave/hls',
      sha,
      target: { scope, bindingsFingerprint, resources },
      programFingerprint,
      deploymentContractFingerprint: currentHash,
      acceptedDeploymentContractFingerprints: [currentHash, legacyHash],
      requireImmutableImage: true,
    })).toThrow(/Rollback release evidence/);

    // Rollback preflight inspection also accepts legacy v4 evidence recorded before upgrade.
    const inspected = inspectRollbackEvidence({
      repository: 'dave/hls',
      sha,
      environment: 'production',
      provider: 'railway',
      evidenceText: JSON.stringify(evidence),
      sourceSpecText: JSON.stringify(BASE_SPEC),
      currentSpec: BASE_SPEC,
      target: { scope, bindingsFingerprint, resources: resources as never },
      programFingerprint,
    });
    expect(inspected.imageUri).toBe(imageUri);
    expect(inspected.blockers).toEqual([]);
  });

  it('keeps pinned v1 workflows unblocked and enforces matching hashes in pre-trigger checks', async () => {
    const parsed = projectSpecSchema.parse(BASE_SPEC);
    const legacyHash = legacyEnvironmentDeploymentContractHash(BASE_SPEC, 'production');
    const scopedHash = environmentDeploymentContractHash(BASE_SPEC, 'production');
    const pinnedV1Workflow = 'env:\n  HYPERVIBE_APPLIED_SPEC_HASH: ${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}\nconst desiredHash = deploymentContractFingerprint(spec, env);\n';
    const upgradedV2Workflow = 'env:\n  HYPERVIBE_APPLIED_SPEC_HASH: ${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}\nconst { deploymentContractFingerprint, legacyDeploymentContractFingerprint } = validatorModule.exports;\n';

    const makeAdapter = (appliedValue: string, workflowContent: string) => ({
      getEnvironmentVariable: vi.fn().mockResolvedValue({ name: 'HYPERVIBE_APPLIED_SPEC_HASH', value: appliedValue }),
      getFileContent: vi.fn().mockImplementation(async (_o: string, _r: string, filePath: string) =>
        filePath === '.hypervibe/spec.json' ? JSON.stringify(BASE_SPEC) : workflowContent
      ),
    }) as unknown as GitHubAdapter;

    // Pinned v1 workflow accepts legacy hash, rejects scoped-only hash (which the v1 gate itself would reject).
    await expect(checkManagedCiAppliedContractBeforeTrigger({
      adapter: makeAdapter(legacyHash, pinnedV1Workflow),
      owner: 'dave',
      repo: 'hls',
      spec: parsed,
      definition: 'deploy-railway-production.yml',
      ref: 'main',
    })).resolves.toBeNull();

    await expect(checkManagedCiAppliedContractBeforeTrigger({
      adapter: makeAdapter(scopedHash, pinnedV1Workflow),
      owner: 'dave',
      repo: 'hls',
      spec: parsed,
      definition: 'deploy-railway-production.yml',
      ref: 'main',
    })).resolves.toMatchObject({ environment: 'production', appliedHash: scopedHash, desiredHash: legacyHash });

    // Upgraded v2 workflow accepts both scoped hash and legacy hash of an unchanged spec.
    await expect(checkManagedCiAppliedContractBeforeTrigger({
      adapter: makeAdapter(scopedHash, upgradedV2Workflow),
      owner: 'dave',
      repo: 'hls',
      spec: parsed,
      definition: 'deploy-railway-production.yml',
      ref: 'main',
    })).resolves.toBeNull();

    await expect(checkManagedCiAppliedContractBeforeTrigger({
      adapter: makeAdapter(legacyHash, upgradedV2Workflow),
      owner: 'dave',
      repo: 'hls',
      spec: parsed,
      definition: 'deploy-railway-production.yml',
      ref: 'main',
    })).resolves.toBeNull();
  });

  it('keeps existing AWS and Azure engine CI bindings valid on upgrade and unaffected by sibling edits', () => {
    const awsSpec = {
      version: 1,
      project: 'hls',
      gitRemoteUrl: 'https://github.com/dave/hls.git',
      secrets: {
        RESEND_API_KEY: {
          ownership: 'delegated',
          principal: 'owner',
          environments: ['staging', 'production'],
        },
      },
      environments: {
        staging: {
          hosting: { provider: 'aws', region: 'us-east-1' },
          services: { web: { workloadKind: 'web' } },
          deploy: { strategy: 'branch', branch: 'main' },
        },
        production: {
          hosting: { provider: 'aws', region: 'us-east-1' },
          production: true,
          services: { web: { workloadKind: 'web' } },
          deploy: { strategy: 'branch', branch: 'main', autoDeploy: false },
        },
      },
    };
    const legacyProdHash = legacyEnvironmentDeploymentContractHash(awsSpec, 'production');
    const scopedProdHash = environmentDeploymentContractHash(awsSpec, 'production');
    const makeBindings = (appliedContractHash: string) => ({
      version: 1,
      project: 'hls',
      environments: {
        production: {
          platformBindings: {
            engineCi: {
              version: 1,
              provider: 'aws',
              repository: 'dave/hls',
              branch: 'main',
              environmentName: 'production',
              production: true,
              autoDeploy: false,
              environmentId: 'env-prod',
              appliedContractHash,
              region: 'us-east-1',
              prefix: 'hv-hls-prod',
              services: {
                web: {
                  serviceId: 'arn:aws:ecs:us-east-1:123456789012:service/hv-hls-prod/hv-hls-prod-web',
                  workloadKind: 'web',
                  resourceType: 'ecs-express',
                  region: 'us-east-1',
                },
              },
              aws: {
                accountId: '123456789012',
                roleArn: 'arn:aws:iam::123456789012:role/hypervibe/app/hv-hls-prod-ci',
                buildProjectArn: 'arn:aws:codebuild:us-east-1:123456789012:project/hv-hls-prod-images',
                sourceBucket: 'hv-hls-prod-build-123456789012',
                repositoryUrl: '123456789012.dkr.ecr.us-east-1.amazonaws.com/hv-hls-prod',
              },
            },
          },
        },
      },
    });

    // Legacy v1 binding still admitted on upgrade.
    expect(admitEngineCiRelease({
      rawSpec: awsSpec,
      bindings: makeBindings(legacyProdHash),
      environmentName: 'production',
      repository: 'dave/hls',
      ref: 'refs/heads/main',
      sha: 'a'.repeat(40),
    })).toMatchObject({ status: 'ready' });

    // Scoped v2 binding remains admitted when a sibling environment is added to shared secrets.
    const awsSpecWithSibling = {
      ...awsSpec,
      environments: {
        ...awsSpec.environments,
        'staging-2': awsSpec.environments.staging,
      },
      secrets: {
        RESEND_API_KEY: {
          ...awsSpec.secrets.RESEND_API_KEY,
          environments: ['staging', 'staging-2', 'production'],
        },
      },
    };
    expect(admitEngineCiRelease({
      rawSpec: awsSpecWithSibling,
      bindings: makeBindings(scopedProdHash),
      environmentName: 'production',
      repository: 'dave/hls',
      ref: 'refs/heads/main',
      sha: 'a'.repeat(40),
    })).toMatchObject({ status: 'ready' });
  });
});
