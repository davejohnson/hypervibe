import { describe, expect, it } from 'vitest';
import { githubSpecSchema, projectSpecSchema } from '../spec.schema.js';
import { canonicalizeLegacyGitHubSpec } from '../spec.store.js';

function baseSpec(github: Record<string, unknown>) {
  return {
    version: 1,
    project: 'example',
    github,
    environments: {
      production: { hosting: { provider: 'railway' }, services: { web: {} } },
    },
  };
}

describe('github desired state', () => {
  it('parses typed checks, AI automations, security, dependencies, and schedules', () => {
    const spec = projectSpecSchema.parse(baseSpec({
      canonicalEnvironment: 'production',
      actions: {
        tests: {
          kind: 'check',
          category: 'test',
          runtime: { kind: 'node' },
          commands: ['npm test'],
          triggers: { pullRequest: true, schedule: { cron: '17 3 * * *', timezone: 'America/Vancouver' } },
        },
        'fix-tests': { kind: 'autofix', sources: ['tests'] },
        review: { kind: 'pull-request-review' },
        audit: { kind: 'code-audit', schedule: { cron: '0 6 * * 1' } },
      },
      dependencies: {
        alerts: true,
        securityUpdates: true,
        versionUpdates: [{ ecosystem: 'npm', directory: '/', interval: 'weekly' }],
      },
      security: { codeScanning: true, secretScanning: true, pushProtection: true },
    }));

    expect(spec.github?.actions.tests).toMatchObject({
      kind: 'check',
      enabled: true,
      changeScope: 'application',
      runtime: { kind: 'node' },
    });
    expect(spec.github?.actions.tests.kind === 'check'
      ? spec.github.actions.tests.runtime.installCommand
      : undefined).toBeUndefined();
    expect(spec.github?.actions['fix-tests']).toMatchObject({
      kind: 'autofix',
      agent: { provider: 'openai', model: 'gpt-5.6-sol', effort: 'high' },
      draftPullRequest: true,
    });
  });

  it('allows checks to opt into Hypervibe infrastructure changes', () => {
    const spec = projectSpecSchema.parse(baseSpec({
      actions: {
        infrastructure: {
          kind: 'check',
          category: 'lint',
          changeScope: 'all',
          runtime: { kind: 'node' },
          commands: ['npm run validate:infrastructure'],
          triggers: { pullRequest: true },
        },
      },
    }));

    expect(spec.github?.actions.infrastructure).toMatchObject({ changeScope: 'all' });
  });

  it('accepts bounded code-audit instructions and explicit documentation domains', () => {
    const spec = projectSpecSchema.parse(baseSpec({
      actions: {
        truth: {
          kind: 'code-audit',
          schedule: { cron: '0 6 * * *' },
          instructions: 'Compare provider claims with current official documentation.',
          shards: [
            { id: 'hosting', instructions: 'Audit hosting providers.' },
            { id: 'data-services', instructions: 'Audit database and storage providers.' },
          ],
          documentationDomains: ['docs.aws.amazon.com', 'learn.microsoft.com'],
        },
      },
    }));

    expect(spec.github?.actions.truth).toMatchObject({
      instructions: 'Compare provider claims with current official documentation.',
      shards: [
        { id: 'hosting', instructions: 'Audit hosting providers.' },
        { id: 'data-services', instructions: 'Audit database and storage providers.' },
      ],
      documentationDomains: ['docs.aws.amazon.com', 'learn.microsoft.com'],
    });
  });

  it('rejects unsafe code-audit instructions and documentation destinations', () => {
    for (const audit of [
      { instructions: '${{ secrets.OPENAI_API_KEY }}' },
      { instructions: 'x'.repeat(12_001) },
      { shards: [{ id: 'hosting', instructions: 'Audit hosting providers.' }] },
      { shards: [
        { id: 'hosting', instructions: 'Audit hosting providers.' },
        { id: 'hosting', instructions: 'Audit hosting providers again.' },
      ] },
      { shards: [
        { id: 'hosting', instructions: '${{ secrets.OPENAI_API_KEY }}' },
        { id: 'data', instructions: 'Audit data providers.' },
      ] },
      { documentationDomains: ['https://docs.aws.amazon.com'] },
      { documentationDomains: ['*.example.com'] },
      { documentationDomains: ['localhost'] },
      { documentationDomains: ['127.0.0.1'] },
      { documentationDomains: ['docs.example.com/${{ github.token }}'] },
      { documentationDomains: ['metadata.google.internal'] },
      { documentationDomains: ['router.home.arpa'] },
      { documentationDomains: ['docs.aws.amazon.com', 'docs.aws.amazon.com'] },
    ]) {
      expect(projectSpecSchema.safeParse(baseSpec({
        actions: {
          truth: {
            kind: 'code-audit',
            schedule: { cron: '0 6 * * *' },
            ...audit,
          },
        },
      }))).toMatchObject({ success: false });
    }
  });

  it('accepts concrete project runtimes and rejects ranges or image-tag injection', () => {
    const node = projectSpecSchema.parse({
      ...baseSpec({}),
      runtime: { kind: 'node', version: '22.17.1' },
    });
    const python = projectSpecSchema.parse({
      ...baseSpec({}),
      runtime: { kind: 'python', version: '3.13' },
    });

    expect(node.runtime).toEqual({ kind: 'node', version: '22.17.1' });
    expect(python.runtime).toEqual({ kind: 'python', version: '3.13' });
    for (const version of ['>=20', 'v22', '22-slim', '22\nRUN echo unsafe']) {
      expect(projectSpecSchema.safeParse({
        ...baseSpec({}),
        runtime: { kind: 'node', version },
      }).success).toBe(false);
    }
  });

  it('requires five-field cron and a valid automation reference', () => {
    const result = projectSpecSchema.safeParse(baseSpec({
      actions: {
        tests: {
          kind: 'check', category: 'test', runtime: { kind: 'node' }, commands: ['npm test'],
          triggers: { schedule: { cron: '0 3 * * * *' } },
        },
        fix: { kind: 'autofix', sources: ['missing'] },
      },
    }));
    expect(result.success).toBe(false);
    const messages = result.success ? [] : result.error.issues.map((issue) => issue.message);
    expect(messages).toContain('schedule.cron must use five-field POSIX cron: minute hour day-of-month month day-of-week');
    expect(messages).toContain('autofix source "missing" is not a managed check or external workflow');
  });

  it('rejects broad or credential-shaped failure artifact paths', () => {
    const result = projectSpecSchema.safeParse(baseSpec({
      actions: {
        tests: {
          kind: 'check', category: 'test', runtime: { kind: 'node' }, commands: ['npm test'],
          failureArtifacts: ['**/*', '.env.production'],
        },
      },
    }));
    expect(result.success).toBe(false);
    const messages = result.success ? [] : result.error.issues.map((issue) => issue.message);
    expect(messages).toEqual(expect.arrayContaining([
      'failure artifact paths must be narrow relative result paths and cannot target credentials, .env, .git, or the whole workspace',
    ]));
  });

  it('requires declared evidence for external workflows used by autofix', () => {
    const result = projectSpecSchema.safeParse(baseSpec({
      actions: {
        fix: { kind: 'autofix', sources: ['deploy'] },
      },
      externalWorkflows: {
        deploy: { workflowName: 'Deploy staging' },
      },
    }));

    expect(result.success).toBe(false);
    const messages = result.success ? [] : result.error.issues.map((issue) => issue.message);
    expect(messages).toContain(
      'external workflow "deploy" must declare at least one failure artifact before autofix can consume it'
    );
  });

  it('keeps legacy external evidence readable while accepting a narrow artifact pattern', () => {
    const legacy = projectSpecSchema.parse(baseSpec({
      actions: { fix: { kind: 'autofix', sources: ['deploy'] } },
      externalWorkflows: {
        deploy: {
          workflowName: 'Deploy staging',
          failureArtifacts: ['hypervibe-deploy-failure.log'],
        },
      },
    }));
    expect(legacy.github?.externalWorkflows.deploy.failureArtifactPattern).toBeUndefined();

    const current = projectSpecSchema.parse(baseSpec({
      actions: { fix: { kind: 'autofix', sources: ['deploy'] } },
      externalWorkflows: {
        deploy: {
          workflowName: 'Deploy staging',
          failureArtifactPattern: 'deploy-staging-failure-*',
          failureArtifacts: ['hypervibe-deploy-failure.log'],
        },
      },
    }));
    expect(current.github?.externalWorkflows.deploy.failureArtifactPattern).toBe('deploy-staging-failure-*');
  });

  it('rejects broad or expression-shaped evidence artifact patterns', () => {
    const result = projectSpecSchema.safeParse(baseSpec({
      actions: { fix: { kind: 'autofix', sources: ['deploy'] } },
      externalWorkflows: {
        deploy: {
          workflowName: 'Deploy staging',
          failureArtifactPattern: '${{ github.run_id }}',
          failureArtifacts: ['hypervibe-deploy-failure.log'],
        },
      },
    }));

    expect(result.success).toBe(false);
    const messages = result.success ? [] : result.error.issues.map((issue) => issue.message);
    expect(messages).toContain(
      'failure artifact patterns must be a narrow artifact name or identifier-shaped prefix ending in *'
    );
  });

  it('keeps autofix pull requests and code-audit findings review-gated', () => {
    const result = projectSpecSchema.safeParse(baseSpec({
      actions: {
        tests: { kind: 'check', category: 'test', runtime: { kind: 'node' }, commands: ['npm test'] },
        fix: { kind: 'autofix', sources: ['tests'], draftPullRequest: false },
        audit: { kind: 'code-audit', schedule: { cron: '0 4 * * *' }, findings: { createIssues: false } },
      },
    }));
    expect(result.success).toBe(false);
  });

  it('rejects opting out of owned pull-request templates', () => {
    const result = projectSpecSchema.safeParse(baseSpec({
      collaboration: {
        pullRequests: {
          requirePr: true,
          manageTemplate: false,
        },
      },
    }));

    expect(result.success).toBe(false);
  });

  it('rejects ambiguous legacy and canonical collaboration state', () => {
    const result = projectSpecSchema.safeParse({
      ...baseSpec({}),
      collaboration: {},
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('cannot both be declared');
  });

  it('rejects legacy runtime autofix intent with migration guidance', () => {
    const legacy = baseSpec({});
    legacy.environments.production = {
      ...legacy.environments.production,
      autofix: { enabled: true, services: ['web'] },
    } as typeof legacy.environments.production;

    const result = projectSpecSchema.safeParse(legacy);
    expect(result.success).toBe(false);
    const messages = result.success ? [] : result.error.issues.map((issue) => issue.message);
    expect(messages).toContain(
      'environments.*.autofix has been removed. Use hv_logs source="service" errorsOnly=true for live runtime errors; use github.actions.<id> kind="autofix" to repair failed GitHub workflow checks.'
    );
  });

  it('canonicalizes legacy collaboration on the next explicit spec update', () => {
    const canonical = projectSpecSchema.parse(canonicalizeLegacyGitHubSpec({
      version: 1,
      project: 'legacy',
      collaboration: { repository: 'owner/repo', pullRequests: { targetBranch: 'trunk' } },
      environments: { production: { hosting: { provider: 'railway' }, services: {} } },
    }));
    expect(canonical.collaboration).toBeUndefined();
    expect(canonical.github).toMatchObject({
      repository: 'owner/repo',
      collaboration: { pullRequests: { targetBranch: 'trunk' } },
    });
  });
});

describe('initial GitHub settings', () => {
  it('keeps old desired state and generated Dependabot files byte-compatible', async () => {
    const { compileManagedGitHubFiles } = await import('../../services/github-infrastructure.service.js');
    const github = githubSpecSchema.parse({ dependencies: { versionUpdates: [{ ecosystem: 'npm' }] } });
    expect(github.dependencies.autoMergePatches).toBeUndefined();
    expect(github.collaboration.pullRequests.deleteBranchOnMerge).toBeUndefined();
    const files = compileManagedGitHubFiles(github);
    expect(files.find(file => file.path.endsWith('dependabot.yml'))?.content).toBe(
      '# Managed by Hypervibe. Change desired state with hv_spec; manual edits will be reconciled.\nversion: 2\nupdates:\n  - package-ecosystem: "npm"\n    directory: "/"\n    schedule:\n      interval: "weekly"\n');
    expect(files.some(file => file.path.includes('dependabot-patches'))).toBe(false);
  });

  it('respects individual opt-outs, repository opt-out, and other code hosts', async () => {
    const { initialGitHubSettings } = await import('../initial-github-settings.js');
    const remote = 'https://github.com/acme/app';
    const github = { security: { secretScanning: false, codeScanning: false }, dependencies: { alerts: false, autoMergePatches: false, versionUpdates: [] },
      collaboration: { pullRequests: { deleteBranchOnMerge: false } } };
    const input = initialGitHubSettings({github}, remote, null) as {github: unknown};
    expect(githubSpecSchema.parse(input.github)).toMatchObject({
      ...github, security: { ...github.security, pushProtection: false }, dependencies: { ...github.dependencies, securityUpdates: false },
    });
    for (const other of [{github: {enabled: false}}, {devops: {code: {provider: 'gitlab'}}}]) {
      expect(initialGitHubSettings(other, remote, null)).toBe(other);
    }
    expect(initialGitHubSettings({}, 'https://gitlab.com/acme/app', null)).toEqual({});
  });
});
