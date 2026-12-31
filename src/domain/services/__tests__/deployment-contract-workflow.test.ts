import fs from 'node:fs';
import { parse } from 'yaml';
import '../../../application/providers.js';
import { providerRegistry } from '../../registry/provider.registry.js';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerImperativeFixtureProvider, unregisterImperativeFixtureProvider } from '../../../test/imperative-fixture-provider.js';
import '../../../adapters/providers/gcp/cloudrun.adapter.js';
import type {
  BranchDeployEnvironmentKind,
  BranchDeployProvider,
  BranchDeployTarget,
} from '../../ports/ci-deploy.port.js';
import { deploymentAdmissionHash, environmentDeploymentContractHash } from '../deployment-contract.service.js';
import { buildBranchDeployWorkflow } from '../github-ops.service.js';
import { managedCiReleaseTarget } from '../managed-ci-targets.js';
import {
  extractGitHubScript,
  installReleaseEvidenceValidator,
  releaseEvidenceValidatorRequire,
  workflowStepIdentifiers,
} from './managed-ci-workflow.test-utils.js';

registerImperativeFixtureProvider('fixture-imperative');
beforeAll(() => { registerImperativeFixtureProvider('fixture-imperative'); });
afterAll(() => { unregisterImperativeFixtureProvider('fixture-imperative'); });

const GATE_STEP_NAME = 'Deployment safety gate: verify Hypervibe reconciliation';
const ANNOTATION_TITLE = 'Deployment blocked — Hypervibe reconciliation required';
const DEPLOY_SHA = '0123456789abcdef0123456789abcdef01234567';
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;
const SPEC = {
  version: 1,
  project: 'contract-app',
  gitRemoteUrl: 'git@github.com:dave/contract-app.git',
  runtime: { kind: 'node', version: '24' },
  secrets: {
    SHARED_KEY: {
      ownership: 'delegated',
      principal: 'owner',
      environments: ['staging', 'production'],
      required: true,
      driftPolicy: 'preserve',
    },
  },
  environments: {
    staging: {
      hosting: { provider: 'fixture-imperative' },
      services: { web: { workloadKind: 'web' } },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
    },
    production: {
      hosting: { provider: 'fixture-imperative' },
      services: { web: { workloadKind: 'web' } },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' },
    },
  },
};

function target(
  environmentName: 'staging' | 'production',
  kind: BranchDeployEnvironmentKind,
  provider: BranchDeployProvider
): BranchDeployTarget {
  const branchTarget: BranchDeployTarget = {
    environmentName,
    kind,
    branch: 'main',
    autoDeployOnPush: kind === 'staging',
    serviceNames: ['web'],
    providerProjectId: 'provider-project',
    providerEnvironmentId: 'provider-environment',
    providerRegion: 'us-central1',
    providerScope: { projectId: 'provider-project', region: 'us-central1' },
    providerServiceIds: ['provider-service'],
    providerJobNames: [],
    programFingerprint: 'a'.repeat(64),
    deploymentContractFingerprint: environmentDeploymentContractHash(SPEC, environmentName),
  };
  branchTarget.releaseTarget = managedCiReleaseTarget({
    provider,
    environmentName,
    scope: {
      providerProjectId: branchTarget.providerProjectId,
      providerEnvironmentId: branchTarget.providerEnvironmentId,
      providerRegion: branchTarget.providerRegion,
      providerScope: branchTarget.providerScope,
    },
    resources: [{
      logicalName: 'web',
      workloadKind: 'web',
      providerResourceType: 'service',
      providerResourceId: branchTarget.providerServiceIds[0],
    }],
  });
  return branchTarget;
}

function workflow(
  provider: BranchDeployProvider = 'fixture-imperative',
  environmentName: 'staging' | 'production' = 'staging'
) {
  return buildBranchDeployWorkflow(
    provider,
    target(environmentName, environmentName, provider),
    { includeStep: false }
  );
}

describe('production deployment source', () => {
  const build = workflow('fixture-imperative', 'production').content;
  const steps = parse(build).jobs.deploy.steps;
  const selected = DEPLOY_SHA;
  const other = 'b'.repeat(40);

  async function run(ref: string, runSha: string, selectedSha: string, response: unknown) {
    const getRef = vi.fn(async () => ({data: response}));
    const step = steps.find((s: {name?: string}) => s.name === 'Verify production branch head');
    expect(step.env.HYPERVIBE_SOURCE_SHA).toBe('${{ steps.deploy.outputs.sha }}');
    expect(step.if).toBe("steps.deploy.outputs.operation != 'rollback'");
    await new AsyncFunction('process', 'github', 'context', step.with.script)(
      {env: {...step.env, HYPERVIBE_SOURCE_SHA: selectedSha}},
      {rest: {git: {getRef}}}, {repo: {owner: 'dave', repo: 'contract-app'}, ref, sha: runSha},
    );
    expect(getRef).toHaveBeenCalledWith({owner: 'dave', repo: 'contract-app', ref: 'heads/main'});
  }
  const head = (sha: string) => ({ref: 'refs/heads/main', object: {type: 'commit', sha}});
  it.each([
    ['queued push', 'refs/heads/main', other, other, head(selected)],
    ['manual historical source', 'refs/heads/main', selected, other, head(selected)],
    ['old workflow requesting the new commit', 'refs/heads/main', other, selected, head(selected)],
    ['tag of the same name', 'refs/tags/main', selected, selected, head(selected)],
    ['unverified branch', 'refs/heads/main', selected, selected, null],
    ['wrong returned branch', 'refs/heads/main', selected, selected, {...head(selected), ref: 'refs/heads/main-old'}],
  ] as const)('blocks %s in the generated deploy job', async (_label, ref, runSha, sourceSha, remote) => {
    await expect(run(ref, runSha, sourceSha, remote)).rejects.toThrow(/branch/i);
  });
  it('accepts the exact current commit and keeps the checked rollback path', async () => {
    await run('refs/heads/main', selected, selected, head(selected));
    const order = workflowStepIdentifiers(build);
    expect(order.indexOf('Verify production branch head')).toBeGreaterThan(order.indexOf('Resolve deploy SHA'));
    expect(order.indexOf('Verify production branch head')).toBeLessThan(order.indexOf('actions/checkout@v7'));
    expect(order).toContain('Verify rollback release evidence');
    expect(workflow('fixture-imperative', 'staging').content).not.toContain('Verify production branch head');
  });
});

type GateResult = {
  core: {
    error: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    setFailed: ReturnType<typeof vi.fn>;
    setOutput: ReturnType<typeof vi.fn>;
  };
  readFileSync: ReturnType<typeof vi.fn>;
  summaryText: string;
  summaryWrite: ReturnType<typeof vi.fn>;
};

async function runGate(
  environmentName: 'staging' | 'production',
  appliedHash?: string,
  operation = 'deploy',
  document: unknown = SPEC
): Promise<GateResult> {
  const summaryParts: string[] = [];
  const summary = {
    addHeading: vi.fn((text: string) => {
      summaryParts.push(text);
      return summary;
    }),
    addRaw: vi.fn((text: string) => {
      summaryParts.push(text);
      return summary;
    }),
    addBreak: vi.fn(() => {
      summaryParts.push('');
      return summary;
    }),
    addTable: vi.fn((rows: unknown[][]) => {
      summaryParts.push(JSON.stringify(rows));
      return summary;
    }),
    addList: vi.fn((items: string[]) => {
      summaryParts.push(items.join('\n'));
      return summary;
    }),
    write: vi.fn(async () => summary),
  };
  const core = {
    error: vi.fn(),
    info: vi.fn(),
    setFailed: vi.fn(),
    setOutput: vi.fn(),
    summary,
  };
  const generated = workflow('fixture-imperative', environmentName).content;
  const readFileSync = vi.fn(() => JSON.stringify(document));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-contract-gate-'));
  try {
    const validator = installReleaseEvidenceValidator(generated, tempDir);
    const execute = new AsyncFunction(
      'require',
      'core',
      'process', 'github', 'context', 'Buffer',
      extractGitHubScript(generated, GATE_STEP_NAME)
    );
    await execute(
      releaseEvidenceValidatorRequire(validator, {
        readFileSync,
      }),
      core,
      {
        env: {
          HYPERVIBE_RELEASE_VALIDATOR_PATH: validator.validatorPath,
          HYPERVIBE_RELEASE_VALIDATOR_SHA256: validator.validatorSha256,
          HYPERVIBE_ENVIRONMENT: environmentName,
          HYPERVIBE_APPLIED_SPEC_HASH: appliedHash,
          HYPERVIBE_DEPLOY_SHA: DEPLOY_SHA,
          HYPERVIBE_DEPLOY_OPERATION: operation,
        },
      }, { rest: { repos: { getContent: async () => ({data: {type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(SPEC)).toString('base64')}}) } } }, {repo: {owner: 'dave', repo: 'contract-app'}}, Buffer
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  return {
    core,
    readFileSync,
    summaryText: summaryParts.join('\n'),
    summaryWrite: summary.write,
  };
}

describe('generated deployment-contract safety gate', () => {
  it('admits a DNS TTL change but keeps source evidence exact and rejects other changes', async () => {
    const spec = (ttl: number) => ({ ...SPEC, environments: { ...SPEC.environments,
      production: { ...SPEC.environments.production, domain: 'app.example.org',
        dns: { provider: 'cloudflare', zone: { name: 'example.org', id: 'zone', accountId: 'account' }, ttl } } } });
    const before = spec(300), after = spec(600);
    const applied = deploymentAdmissionHash(before, 'production');
    expect(applied).toBe(deploymentAdmissionHash(after, 'production'));
    expect(environmentDeploymentContractHash(before, 'production')).not.toBe(environmentDeploymentContractHash(after, 'production'));
    expect((await runGate('production', environmentDeploymentContractHash(before, 'production'), 'deploy', after)).core.setFailed).toHaveBeenCalled();
    const result = await runGate('production', applied, 'deploy', after);
    expect(result.core.setFailed).not.toHaveBeenCalled();
    expect(result.core.setOutput).toHaveBeenCalledWith('fingerprint', environmentDeploymentContractHash(after, 'production'));
    after.environments.production.dns.zone.id = 'different';
    expect((await runGate('production', applied, 'deploy', after)).core.setFailed).toHaveBeenCalled();
  });

  it('projects only valid DNS cache settings on known routes and preserves runtime inputs', () => {
    const env = SPEC.environments.production;
    const hash = (changes: object) => deploymentAdmissionHash({ ...SPEC, environments: {
      ...SPEC.environments, production: { ...env, ...changes },
    } }, 'production');
    for (const path of ['domains', 'domainRedirects', 'googleHttpsLoadBalancer']) {
      const hashRoute = (ttl: unknown, changes = {}) => {
        const route = { dns: { ttl, provider: 'cloudflare' }, service: 'web' };
        return hash({ [path]: path === 'googleHttpsLoadBalancer' ? route : [route], ...changes });
      };
      const before = hashRoute(300);
      expect(hashRoute(600)).toBe(before);
      expect(hashRoute('600')).not.toBe(before);
      for (const change of [{ services: { web: { startCommand: 'other' } } }, { deploy: { branch: 'test' } },
        { migrations: { mode: 'tool' } }, { hosting: { provider: 'other' } }, { future: { ttl: 600 } }]) {
        expect(hashRoute(300, change)).not.toBe(before);
      }
    }
  });

  it('reports a missing applied hash as a deployment safety block', async () => {
    const result = await runGate('staging');
    const desiredHash = environmentDeploymentContractHash(SPEC, 'staging');

    expect(result.core.error).toHaveBeenCalledWith(
      'Deployment blocked for staging: applied contract hash is missing.',
      { title: ANNOTATION_TITLE }
    );
    expect(result.core.setFailed).toHaveBeenCalledWith(
      'Deployment blocked for staging: applied contract hash is missing.'
    );
    expect(result.core.setOutput).not.toHaveBeenCalled();
    expect(result.summaryWrite).toHaveBeenCalledOnce();
    expect(result.summaryText).toContain(ANNOTATION_TITLE);
    expect(result.summaryText).toContain('This is not an application build or test failure. No image was built and nothing was deployed.');
    expect(result.summaryText).toContain(`The desired staging infrastructure contract for commit \`${DEPLOY_SHA}\``);
    expect(result.summaryText).toContain('**Cause:** applied hash missing');
    expect(result.summaryText).toContain(desiredHash);
    expect(result.summaryText).toContain('missing');
    expect(result.summaryText).toContain(DEPLOY_SHA);
    expect(result.summaryText).toContain(`Check out commit \`${DEPLOY_SHA}\`.`);
    expect(result.summaryText).toContain('Run `hv_status` for `staging`.');
    expect(result.summaryText).toContain('Run `hv_plan` for `staging`.');
    expect(result.summaryText).toContain('Review and apply that exact plan with `hv_apply`.');
    expect(result.summaryText).toContain('Retrigger this workflow with `hv_ci_trigger`.');
  });

  it('reports a mismatched applied hash with both hashes and the prevented commit', async () => {
    const appliedHash = 'f'.repeat(64);
    const result = await runGate('production', appliedHash);
    const desiredHash = environmentDeploymentContractHash(SPEC, 'production');

    expect(result.core.error).toHaveBeenCalledWith(
      'Deployment blocked for production: desired and applied contract hashes differ.',
      { title: ANNOTATION_TITLE }
    );
    expect(result.core.setFailed).toHaveBeenCalledWith(
      'Deployment blocked for production: desired and applied contract hashes differ.'
    );
    expect(result.core.setOutput).not.toHaveBeenCalled();
    expect(result.summaryText).toContain('**Cause:** desired and applied hashes differ');
    expect(result.summaryText).toContain(desiredHash);
    expect(result.summaryText).toContain(appliedHash);
    expect(result.summaryText).toContain(DEPLOY_SHA);
  });

  it('keeps the successful path quiet when the hashes match', async () => {
    const appliedHash = environmentDeploymentContractHash(SPEC, 'staging');
    const result = await runGate('staging', appliedHash);

    expect(result.core.error).not.toHaveBeenCalled();
    expect(result.core.setFailed).not.toHaveBeenCalled();
    expect(result.core.setOutput).toHaveBeenCalledOnce();
    expect(result.core.setOutput).toHaveBeenCalledWith('fingerprint', appliedHash);
    expect(result.summaryWrite).not.toHaveBeenCalled();
  });

  it('uses the historical source contract for rollback before provider mutation', async () => {
    const appliedHash = 'e'.repeat(64);
    const accepted = await runGate('production', appliedHash, 'rollback');
    expect(accepted.core.setOutput).toHaveBeenCalledWith('fingerprint', environmentDeploymentContractHash(SPEC, 'production'));
    expect(accepted.readFileSync).not.toHaveBeenCalled();

    await expect(runGate('production', undefined, 'rollback')).rejects.toThrow(
      'Rollback blocked for production: applied contract hash is missing or malformed.'
    );
  });

  it('places the parsed contract and evidence steps around every build and provider mutation', () => {
    for (const provider of ['fixture-imperative'] as const) {
      for (const environmentName of ['staging', 'production'] as const) {
        const generated = workflow(provider, environmentName);
        const steps = workflowStepIdentifiers(generated.content);
        const providerMutation = 'Deploy image to Fixture Hosting';
        const gateIndex = steps.indexOf(GATE_STEP_NAME);
        const imageBuildIndex = steps.indexOf('docker/build-push-action@v6');
        const rollbackEvidenceIndex = steps.indexOf('Resolve immutable rollback image');
        const providerMutationIndex = steps.indexOf(providerMutation);
        const releaseEvidenceIndex = steps.indexOf('Write server release evidence');

        expect(generated.content).toContain(`environment: ${environmentName}`);
        expect(generated.content).toContain(`name: ${JSON.stringify(GATE_STEP_NAME)}`);
        expect(generated.content).toContain('HYPERVIBE_DEPLOY_SHA: ${{ steps.deploy.outputs.sha }}');
        expect(gateIndex).toBeGreaterThan(-1);
        expect(gateIndex).toBeLessThan(imageBuildIndex);
        expect(imageBuildIndex).toBeLessThan(providerMutationIndex);
        expect(providerMutationIndex).toBeLessThan(releaseEvidenceIndex);
        expect(gateIndex).toBeLessThan(rollbackEvidenceIndex);
        expect(rollbackEvidenceIndex).toBeLessThan(providerMutationIndex);
        expect(generated.content).not.toContain('continue-on-error');
        expect(() => new AsyncFunction(
          extractGitHubScript(generated.content, GATE_STEP_NAME)
        )).not.toThrow();
      }
    }
  });
});

describe('generated deployment failure evidence', () => {
  it('adds a bounded sanitized failure artifact job for every provider and environment', () => {
    for (const provider of ['fixture-imperative'] as const) {
      for (const environmentName of ['staging', 'production'] as const) {
        const generated = workflow(provider, environmentName);

        expect(generated.content).toContain('  failure_evidence:\n    needs: deploy');
        expect(generated.content).toContain("    if: ${{ always() && needs.deploy.result == 'failure' }}");
        expect(generated.content).toContain('      actions: read');
        expect(generated.content).toContain('      - name: Capture sanitized deployment failure evidence');
        expect(generated.content).toContain('      - name: Upload deployment failure evidence');
        expect(generated.content).toContain('          path: hypervibe-deploy-failure.log');
        expect(generated.content).toContain(`          name: deploy-${environmentName}-failure-evidence`);
        expect(() => new AsyncFunction(
          extractGitHubScript(generated.content, 'Capture sanitized deployment failure evidence')
        )).not.toThrow();
      }
    }
  });

  it('keeps the failed deploy diagnosis while redacting credential-shaped log values', async () => {
    const generated = workflow('fixture-imperative', 'staging');
    const script = extractGitHubScript(
      generated.content,
      'Capture sanitized deployment failure evidence'
    );
    const writeFileSync = vi.fn();
    const listJobsForWorkflowRun = vi.fn();
    const github = {
      paginate: vi.fn(async () => [
        { id: 41, name: 'unrelated', conclusion: 'success' },
        { id: 42, name: 'deploy', conclusion: 'failure' },
      ]),
      request: vi.fn(async () => ({
        data: Buffer.from([
          'ordinary build output',
          'Authorization: Bearer extremely-sensitive-token',
          'FIXTURE_API_TOKEN=railway-sensitive-token',
          'DATABASE_URL=postgresql://postgres:database-password@example.test/app',
          'request=https://example.test/deploy?token=query-sensitive-token',
          'Railway deployment dep-123 failed with status CRASHED',
        ].join('\n')),
      })),
      rest: { actions: { listJobsForWorkflowRun } },
    };
    const requireModule = (moduleName: string) => {
      if (moduleName === 'fs') return { writeFileSync };
      throw new Error(`Unexpected module request: ${moduleName}`);
    };
    const execute = new AsyncFunction('require', 'github', 'context', 'process', 'core', script);

    await execute(
      requireModule,
      github,
      { repo: { owner: 'dave', repo: 'contract-app' } },
      { env: { HYPERVIBE_RUN_ID: '1234' } },
      { info: vi.fn() }
    );

    expect(github.paginate).toHaveBeenCalledWith(listJobsForWorkflowRun, {
      owner: 'dave',
      repo: 'contract-app',
      run_id: 1234,
      filter: 'latest',
      per_page: 100,
    });
    expect(github.request).toHaveBeenCalledWith(
      'GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs',
      { owner: 'dave', repo: 'contract-app', job_id: 42 }
    );
    expect(writeFileSync).toHaveBeenCalledOnce();
    const evidence = String(writeFileSync.mock.calls[0]?.[1]);
    expect(evidence).toContain('Railway deployment dep-123 failed with status CRASHED');
    expect(evidence).toContain('FIXTURE_API_TOKEN=***');
    expect(evidence).not.toContain('extremely-sensitive-token');
    expect(evidence).not.toContain('railway-sensitive-token');
    expect(evidence).not.toContain('database-password');
    expect(evidence).not.toContain('query-sensitive-token');
  });
});


describe('managed CI readiness across hosting providers', () => {
  const providers = providerRegistry.namesFor('hosting').filter((provider) =>
    providerRegistry.getMetadata(provider)?.orchestration?.ci
  );
  it.each(providers)('%s admits reconciled pushes after environment variables are available', async (provider) => {
    const generated = parse(workflow(provider).content);
    const manual = parse(workflow(provider, 'production').content);
    expect(manual.jobs.reconciliation).toBeUndefined();
    expect(manual.jobs.deploy.needs).toBeUndefined();
    const readiness = generated.jobs.reconciliation;
    expect(readiness?.environment).toBe('staging');
    expect(readiness?.if).toBeUndefined();
    expect(generated.jobs.deploy.needs).toBe('reconciliation');
    expect(generated.jobs.deploy.if).toBe("needs.reconciliation.outputs.ready == 'true'");
    const step = readiness.steps[0];
    expect(step.env.HYPERVIBE_APPLIED_SPEC_HASH).toBe('${{ vars.HYPERVIBE_APPLIED_SPEC_HASH }}');
    for (const [eventName, hash, ready] of [
      ['push', '', 'false'],
      ['push', 'a'.repeat(64), 'true'],
      ['workflow_dispatch', '', 'true'],
    ]) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hypervibe-readiness-'));
      try {
        const output = path.join(directory, 'output');
        const result = spawnSync('bash', ['-eu', '-c', step.run], { encoding: 'utf8', env: {
          ...process.env, GITHUB_EVENT_NAME: eventName, HYPERVIBE_APPLIED_SPEC_HASH: hash, GITHUB_OUTPUT: output,
        }});
        expect(result.status, result.stderr).toBe(0);
        expect(fs.readFileSync(output, 'utf8')).toBe(`ready=${ready}\n`);
      } finally {
        fs.rmSync(directory, {recursive: true, force: true});
      }
    }
  });
});
