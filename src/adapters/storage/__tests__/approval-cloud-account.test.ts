import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../db/sqlite.adapter.js';
import { SecretStore } from '../../secrets/secret-store.js';
import { LocalReviewCatalog } from '../local-review-catalog.js';
import { writeRunPlanReport } from '../plan-report-files.js';
import { findSavedSetupReport, saveSetupReport, setupReportChecksum } from '../gcp-setup-report.js';
import { readProjectCloudAccount } from '../project-cloud-account.js';
import { browserAccessPreview, savedAccessReviews, setupDataDigest } from '../review-authorization.js';
import { startLocalReviewServer } from '../../../application/local-review-server.js';
import { createCommandContext } from '../../../application/context.js';
import { createCommandRegistry } from '../../../application/commands.js';
import { withProjectLogin } from '../../../application/project-login.js';
import { readLocalCloudLogin } from '../../../application/cloud-login.js';
import { saveSignIn } from '../../../application/saved-sign-ins.js';
import { resetGoogleLogins } from '../../providers/gcp/google-operator-login.js';
import { awsSignIns } from '../../../application/aws-sign-in.js';
import { resetAzureSignIn } from '../../../application/azure-sign-in.js';
import { reviewDetail } from '../../../presentation/local-review.js';

let directory: string;
const futureExpiry = () => new Date(Date.now() + 60 * 60_000).toISOString();
const idToken = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'hv-approval-acct-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', directory);
  vi.stubEnv('HYPERVIBE_SECRET_KEY', '');
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(path.join(directory, 'hypervibe.db')).migrate();
});

afterEach(() => {
  resetGoogleLogins();
  awsSignIns.clear();
  resetAzureSignIn();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SecretStore.resetInstance();
  SqliteAdapter.resetInstance();
  rmSync(directory, { recursive: true, force: true });
});

function createEnginePlanRun(
  ctx: ReturnType<typeof createCommandContext>,
  project: { id: string; name: string },
  envName: string,
  engine: Record<string, unknown>,
  provider: string,
) {
  const env = ctx.repos.environments.create({ projectId: project.id, name: envName });
  const run = ctx.repos.runs.create({
    projectId: project.id,
    environmentId: env.id,
    type: 'plan',
    plan: {
      kind: 'hv_plan',
      scope: 'infrastructure-engine',
      environmentName: envName,
      specRevision: 1,
      engine,
      actions: [{
        id: 'service:web',
        type: 'update',
        verified: true,
        requiresConfirm: true,
        billable: false,
        dataBearing: false,
        resource: { kind: 'service', name: 'web', provider },
        dependsOn: [],
        diff: [],
        reason: 'Update web service.',
        metadata: { engineSegment: { addresses: ['service.web'] } },
      }],
      warnings: [],
      reviewBlockers: [],
    },
  });
  ctx.repos.runs.updateStatus(run.id, 'succeeded');
  return run;
}

function saveSession(provider: 'cloudrun' | 'aws' | 'azure', identity: string, session: Record<string, unknown> & { expiresAt: string }) {
  saveSignIn(provider, identity, session);
}

describe('cloud account user visibility across GCP, AWS, and Azure approvals', () => {
  it('shows the saved project cloud account on browser review pages and exported HTML across GCP, AWS, and Azure without altering saved approval digests', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'Acme' });
    const awsArn = 'arn:aws:iam::123456789012:user/dave';
    const azureIdentity = JSON.stringify(['tenant-1', 'oid-dave']);
    ctx.repos.projects.updatePolicies(project.id, () => ({
      'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'cloudrun', identity: 'google-42', account: 'dave@acme.org' }),
      'localLogin.aws': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'aws', identity: awsArn, account: 'user/dave · 123456789012' }),
      'localLogin.azure': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'azure', identity: azureIdentity, account: 'dave@acme.onmicrosoft.com' }),
    }));
    saveSession('cloudrun', 'google-42', {
      id: 'google-42', email: 'dave@acme.org', token: 'g-tok', expiresAt: futureExpiry(), clientId: 'cid', refreshToken: 'rt',
    });
    saveSession('aws', awsArn, {
      accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'sec', sessionToken: 'st', expiresAt: futureExpiry(),
      accountId: '123456789012', identityArn: awsArn,
    });
    saveSession('azure', azureIdentity, {
      tenantId: 'tenant-1', accessToken: idToken({ upn: 'dave@acme.onmicrosoft.com' }), refreshToken: 'rt',
      username: 'dave@acme.onmicrosoft.com', userObjectId: 'oid-dave', expiresAt: futureExpiry(),
    });

    const gcpRun = createEnginePlanRun(ctx, project, 'prod-gcp', { gcpProjectId: 'hv-acme-prod', region: 'us-central1' }, 'gcp');
    const awsRun = createEnginePlanRun(ctx, project, 'prod-aws', { aws: { accountId: '123456789012', region: 'us-west-2', prefix: 'hv' } }, 'aws');
    const azureRun = createEnginePlanRun(ctx, project, 'prod-azure', {
      azure: { subscriptionId: '11111111-2222-3333-4444-555555555555', resourceGroup: 'rg-acme-prod', prefix: 'hv' },
    }, 'azure');

    const catalog = new LocalReviewCatalog(directory);
    const ambientReader = vi.fn(async () => ({ status: 'signed_in' as const, user: 'wrong-ambient@example.com', reachesTarget: true }));
    const capability = randomBytes(32).toString('base64url');
    const server = await startLocalReviewServer({ port: 0, capability, dataDir: directory, catalog, readCloudLogin: ambientReader });
    try {
      const cases = [
        { run: gcpRun, targetLabel: 'Google project', targetValue: 'hv-acme-prod', user: 'dave@acme.org' },
        { run: awsRun, targetLabel: 'AWS account', targetValue: '123456789012 · us-west-2', user: 'user/dave' },
        { run: azureRun, targetLabel: 'Azure subscription', targetValue: '11111111-2222-3333-4444-555555555555 · rg-acme-prod', user: 'dave@acme.onmicrosoft.com' },
      ];
      for (const entry of cases) {
        const artifact = catalog.get(entry.run.id)!;
        expect(artifact.report?.cloudAccount).toBeUndefined();
        const digestBefore = setupDataDigest(artifact.report);

        const page = await (await fetch(`${server.origin}/v/${capability}/r/${entry.run.id}`)).text();
        const targetBlock = page.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
        expect(targetBlock).toContain(`<dt>${entry.targetLabel}</dt><dd>${entry.targetValue}</dd>`);
        expect(targetBlock).toContain(`<dt>Signed in as</dt><dd>${entry.user}</dd>`);
        expect(targetBlock).not.toContain('wrong-ambient@example.com');

        const exported = readFileSync(writeRunPlanReport(entry.run).htmlPath, 'utf8');
        const exportedBlock = exported.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
        expect(exportedBlock).toContain(entry.targetValue);
        expect(exportedBlock).toContain(entry.user);

        expect(setupDataDigest(catalog.get(entry.run.id)!.report)).toBe(digestBefore);
      }
      expect(ambientReader).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('flags an AWS account mismatch locally on the approval page when the saved project login belongs to another AWS account', () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'ClientApp' });
    const otherArn = 'arn:aws:iam::999999999999:user/dave';
    ctx.repos.projects.updatePolicies(project.id, () => ({
      'localLogin.aws': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'aws', identity: otherArn }),
    }));
    saveSession('aws', otherArn, {
      accessKeyId: 'AKIAOTHER', secretAccessKey: 'sec', sessionToken: 'st', expiresAt: futureExpiry(),
      accountId: '999999999999', identityArn: otherArn,
    });
    const run = createEnginePlanRun(ctx, project, 'prod', { aws: { accountId: '123456789012', region: 'us-east-1', prefix: 'hv' } }, 'aws');
    const artifact = new LocalReviewCatalog(directory).get(run.id)!;
    expect(artifact.cloudAccount).toEqual({ status: 'signed_in', user: 'user/dave · 999999999999', reachesTarget: false });
    const html = reviewDetail(artifact, '/v/', '/v/r/' + run.id, [], 'csrf');
    const targetBlock = html.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
    expect(targetBlock).toContain('123456789012 · us-east-1');
    expect(targetBlock).toContain('user/dave · 999999999999');
    expect(targetBlock).toContain('different AWS account');
  });

  it('shows a signed-out project account without substituting ambient credentials, and falls back to ambient only when no project account is chosen', async () => {
    const ctx = createCommandContext();
    const chosenProject = ctx.repos.projects.create({ name: 'Chosen' });
    ctx.repos.projects.updatePolicies(chosenProject.id, () => ({
      'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: chosenProject.id, provider: 'cloudrun', identity: 'google-99', account: 'owner@chosen.org' }),
    }));
    const ambientProject = ctx.repos.projects.create({ name: 'Ambient' });

    const chosenRun = createEnginePlanRun(ctx, chosenProject, 'prod', { gcpProjectId: 'hv-chosen-prod', region: 'us-central1' }, 'gcp');
    const ambientRun = createEnginePlanRun(ctx, ambientProject, 'prod', { gcpProjectId: 'hv-ambient-prod', region: 'us-central1' }, 'gcp');

    const catalog = new LocalReviewCatalog(directory);
    const ambientReader = vi.fn(async () => ({
      status: 'signed_in' as const, user: 'machine@example.org', reachesTarget: true, targetName: 'Ambient Prod',
    }));
    const capability = randomBytes(32).toString('base64url');
    const server = await startLocalReviewServer({ port: 0, capability, dataDir: directory, catalog, readCloudLogin: ambientReader });
    try {
      const chosenPage = await (await fetch(`${server.origin}/v/${capability}/r/${chosenRun.id}`)).text();
      const chosenBlock = chosenPage.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
      expect(chosenBlock).toContain('<dt>Project account</dt><dd>owner@chosen.org <span class="muted">(signed out · Hypervibe’s deployment access still applies changes)</span></dd>');
      expect(chosenBlock).not.toContain('machine@example.org');
      expect(ambientReader).not.toHaveBeenCalled();

      const ambientPage = await (await fetch(`${server.origin}/v/${capability}/r/${ambientRun.id}`)).text();
      const ambientBlock = ambientPage.match(/<dl class="context plan-target"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
      expect(ambientBlock).toContain('<dt>Google project</dt><dd>Ambient Prod (hv-ambient-prod)</dd>');
      expect(ambientBlock).toContain('<dt>Signed in as</dt><dd>machine@example.org</dd>');
      expect(ambientReader).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it('keeps GCP setup report checksums stable while showing the project login on non-bootstrap setup reviews', () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'Garden' });
    ctx.repos.projects.updatePolicies(project.id, () => ({
      'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'cloudrun', identity: 'google-7', account: 'dave@garden.org' }),
    }));
    saveSession('cloudrun', 'google-7', {
      id: 'google-7', email: 'dave@garden.org', token: 'secret-tok', expiresAt: futureExpiry(), clientId: 'cid', refreshToken: 'rt',
    });
    const planId = 'setup-' + randomUUID();
    const saved = saveSetupReport(
      { projectId: project.id, projectName: project.name, gcpProjectId: 'garden-prod', dataDir: directory },
      { planId, planned: { actions: [] }, configuration: { files: {}, resources: {} } },
      ['secret-tok'],
    );
    const html = readFileSync(saved.htmlPath, 'utf8');
    expect(html).toContain('garden-prod');
    expect(html).toContain('dave@garden.org');
    const reportJson = JSON.parse(readFileSync(saved.htmlPath.replace(/\.html$/, '.report.json'), 'utf8'));
    expect(reportJson.report.cloudAccount).toBeUndefined();
    expect(reportJson.checksum).toBe(setupReportChecksum(project.id, reportJson.report));
    expect(new LocalReviewCatalog(directory).get(planId)?.cloudAccount).toEqual({ status: 'signed_in', user: 'dave@garden.org' });

    // Reopening via findSavedSetupReport also preserves the project's cloud account in the rewritten HTML.
    const reopened = findSavedSetupReport(project.id, 'garden-prod', planId, project.name, directory);
    expect(reopened).toBeDefined();
    expect(readFileSync(reopened!.htmlPath, 'utf8')).toContain('dave@garden.org');

    // A corrupt hypervibe.db fails closed to unknown instead of breaking setup review reads.
    SqliteAdapter.resetInstance();
    writeFileSync(path.join(directory, 'hypervibe.db'), 'not-a-sqlite-database');
    expect(new LocalReviewCatalog(directory).get(planId)?.cloudAccount).toEqual({
      status: 'unknown',
      reason: 'Could not read the saved account choice for this project.',
    });
  });

  it('restores saved sign-ins from SQLite in readLocalCloudLogin across restarts for GCP, AWS, and Azure', async () => {
    const ctx = createCommandContext();
    const project = ctx.repos.projects.create({ name: 'RestartApp' });
    const awsArn = 'arn:aws:sts::123456789012:assumed-role/Admin/dave';
    const azureIdentity = JSON.stringify(['tenant-1', 'oid-1']);
    ctx.repos.projects.updatePolicies(project.id, () => ({
      'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'cloudrun', identity: 'google-42', account: 'dave@acme.org' }),
      'localLogin.aws': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'aws', identity: awsArn, account: 'assumed-role/Admin/dave · 123456789012' }),
      'localLogin.azure': ctx.secretStore.encryptObject({ projectId: project.id, provider: 'azure', identity: azureIdentity, account: 'dave@acme.onmicrosoft.com' }),
    }));
    saveSession('cloudrun', 'google-42', {
      id: 'google-42', email: 'dave@acme.org', token: 'g-tok', expiresAt: futureExpiry(), clientId: 'cid', refreshToken: 'rt',
    });
    saveSession('aws', awsArn, {
      accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'sec', sessionToken: 'st', expiresAt: futureExpiry(),
      accountId: '123456789012', identityArn: awsArn,
    });
    saveSession('azure', azureIdentity, {
      tenantId: 'tenant-1', accessToken: idToken({ upn: 'dave@acme.onmicrosoft.com' }), refreshToken: 'rt',
      username: 'dave@acme.onmicrosoft.com', userObjectId: 'oid-1', expiresAt: futureExpiry(),
    });
    // Simulate a fresh process (CLI run or restarted MCP server) with empty in-memory caches.
    resetGoogleLogins();
    awsSignIns.clear();
    resetAzureSignIn();

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes('cloudresourcemanager.googleapis.com/v3/projects/hv-acme-prod')) {
        return Response.json({ displayName: 'Acme Prod' });
      }
      if (target.includes('management.azure.com/subscriptions/11111111-2222-3333-4444-555555555555')) {
        return Response.json({ displayName: 'Acme Azure' });
      }
      return new Response(null, { status: 404 });
    }));

    const gcp = await withProjectLogin(ctx, { project: project.name }, () =>
      readLocalCloudLogin({ provider: 'gcp', projectId: 'hv-acme-prod' }));
    expect(gcp).toEqual({ status: 'signed_in', user: 'dave@acme.org', reachesTarget: true, targetName: 'Acme Prod' });

    const aws = await withProjectLogin(ctx, { project: project.name }, () =>
      readLocalCloudLogin({ provider: 'aws', accountId: '123456789012', region: 'us-west-2' }));
    expect(aws).toEqual({ status: 'signed_in', user: 'assumed-role/Admin/dave', reachesTarget: true });

    const azure = await withProjectLogin(ctx, { project: project.name }, () =>
      readLocalCloudLogin({ provider: 'azure', subscriptionId: '11111111-2222-3333-4444-555555555555' }));
    expect(azure).toEqual({ status: 'signed_in', user: 'dave@acme.onmicrosoft.com', reachesTarget: true, targetName: 'Acme Azure' });
  });

  it('handles legacy databases without cloud_sign_ins or signedInAs columns cleanly on upgrade', () => {
    const legacyDir = mkdtempSync(path.join(tmpdir(), 'hv-legacy-'));
    try {
      const db = new Database(path.join(legacyDir, 'hypervibe.db'));
      db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, policies TEXT)');
      db.prepare('INSERT INTO projects (id, policies) VALUES (?, ?)').run('p1', '{}');
      db.close();
      expect(readProjectCloudAccount(legacyDir, 'p1', { provider: 'gcp', projectId: 'legacy-proj' })).toBeUndefined();

      const reviewDb = new Database(path.join(legacyDir, 'local-reviews.sqlite'));
      reviewDb.exec(`CREATE TABLE access_reviews (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, project TEXT NOT NULL, target TEXT NOT NULL, region TEXT NOT NULL,
        permissions TEXT NOT NULL, createdAt TEXT NOT NULL, stage TEXT NOT NULL
      )`);
      reviewDb.prepare('INSERT INTO access_reviews VALUES (?,?,?,?,?,?,?,?)')
        .run('access-' + 'a'.repeat(64), 'aws', 'OldApp', 'AWS account 123456789012', 'us-east-1', '["Deploy"]', '2026-01-01T00:00:00Z', 'preview');
      reviewDb.close();
      const items = savedAccessReviews(legacyDir);
      expect(items).toHaveLength(1);
      expect(items[0]?.cloudAccount).toBeUndefined();
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }

    // New access previews persist signedInAs and show it on the review page.
    browserAccessPreview('aws', {
      project: 'NewApp', target: 'AWS account 123456789012', region: 'us-west-2',
      signedInAs: 'arn:aws:iam::123456789012:user/dave',
      changes: [{ change: 'Create deploy role', state: 'create' }],
    });
    const [saved] = savedAccessReviews(directory);
    expect(saved?.cloudAccount).toEqual({ status: 'signed_in', user: 'arn:aws:iam::123456789012:user/dave' });
    const html = reviewDetail(saved!, '/v/', '/v/r/' + saved!.id, []);
    expect(html).toContain('Signed in as arn:aws:iam::123456789012:user/dave');
  });

  it('scopes hv_runs runId lookups to the run owner project rather than another project or ambient credentials', async () => {
    const ctx = createCommandContext();
    const projectA = ctx.repos.projects.create({ name: 'ProjectA' });
    const projectB = ctx.repos.projects.create({ name: 'ProjectB' });
    ctx.repos.projects.updatePolicies(projectA.id, () => ({
      'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: projectA.id, provider: 'cloudrun', identity: 'google-a', account: 'alice@a.org' }),
    }));
    ctx.repos.projects.updatePolicies(projectB.id, () => ({
      'localLogin.cloudrun': ctx.secretStore.encryptObject({ projectId: projectB.id, provider: 'cloudrun', identity: 'google-b', account: 'bob@b.org' }),
    }));
    saveSession('cloudrun', 'google-a', {
      id: 'google-a', email: 'alice@a.org', token: 'tok-a', expiresAt: futureExpiry(), clientId: 'cid', refreshToken: 'rt-a',
    });
    const runB = createEnginePlanRun(ctx, projectB, 'prod', { gcpProjectId: 'hv-project-b', region: 'us-central1' }, 'gcp');
    const commands = createCommandRegistry(ctx, readLocalCloudLogin);
    const result = await commands.execute('hv_runs', { action: 'report', runId: runB.id });
    expect(result.ok).toBe(true);
    // ProjectB chose bob@b.org and has no active saved session; it must NOT leak alice@a.org or ambient credentials.
    expect(result.data).toMatchObject({
      cloudTarget: { provider: 'gcp', projectId: 'hv-project-b' },
      cloudLogin: { status: 'not_signed_in', account: 'bob@b.org' },
    });
  });

  it('fails closed on corrupt projects.policies, expired non-renewable sessions, and mismatched AWS session account IDs', async () => {
    const ctx = createCommandContext();
    const corruptProject = ctx.repos.projects.create({ name: 'CorruptPolicies' });
    const corruptRun = createEnginePlanRun(ctx, corruptProject, 'prod', { gcpProjectId: 'hv-corrupt', region: 'us-central1' }, 'gcp');
    SqliteAdapter.getInstance().getDb().prepare('UPDATE projects SET policies = ? WHERE id = ?').run('{broken-json', corruptProject.id);

    const catalog = new LocalReviewCatalog(directory);
    const ambientReader = vi.fn(async () => ({ status: 'signed_in' as const, user: 'ambient@example.org', reachesTarget: true }));
    const capability = randomBytes(32).toString('base64url');
    const server = await startLocalReviewServer({ port: 0, capability, dataDir: directory, catalog, readCloudLogin: ambientReader });
    try {
      const page = await (await fetch(`${server.origin}/v/${capability}/r/${corruptRun.id}`)).text();
      expect(page).not.toContain('ambient@example.org');
      expect(page).toContain('Could not check local login');
      expect(ambientReader).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }

    // Expired non-renewable AWS session must report not_signed_in, and mismatched accountId vs ARN is rejected.
    const awsProject = ctx.repos.projects.create({ name: 'ExpiredAws' });
    const awsArn = 'arn:aws:iam::123456789012:user/dave';
    ctx.repos.projects.updatePolicies(awsProject.id, () => ({
      'localLogin.aws': ctx.secretStore.encryptObject({ projectId: awsProject.id, provider: 'aws', identity: awsArn }),
    }));
    saveSession('aws', awsArn, {
      accessKeyId: 'AKIAEXPIRED', secretAccessKey: 'sec', sessionToken: 'st',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      accountId: '123456789012', identityArn: awsArn,
    });
    expect(readProjectCloudAccount(directory, awsProject.id, { provider: 'aws', accountId: '123456789012' })).toEqual({
      status: 'not_signed_in',
      account: 'user/dave · 123456789012',
    });

    saveSession('aws', awsArn, {
      accessKeyId: 'AKIAMISMATCH', secretAccessKey: 'sec', sessionToken: 'st',
      expiresAt: futureExpiry(),
      accountId: '999999999999', identityArn: awsArn,
    });
    expect(readProjectCloudAccount(directory, awsProject.id, { provider: 'aws', accountId: '123456789012' })).toEqual({
      status: 'not_signed_in',
      account: 'user/dave · 123456789012',
    });

    // Azure ARM token without UPN/email claims falls back to the saved session username.
    const azureProject = ctx.repos.projects.create({ name: 'AzureNoUpn' });
    const azureIdentity = JSON.stringify(['tenant-1', 'oid-no-upn']);
    ctx.repos.projects.updatePolicies(azureProject.id, () => ({
      'localLogin.azure': ctx.secretStore.encryptObject({ projectId: azureProject.id, provider: 'azure', identity: azureIdentity, account: 'dave@contoso.com' }),
    }));
    saveSession('azure', azureIdentity, {
      tenantId: 'tenant-1', accessToken: idToken({ tid: 'tenant-1', oid: 'oid-no-upn' }), refreshToken: 'rt',
      username: 'dave@contoso.com', userObjectId: 'oid-no-upn', expiresAt: futureExpiry(),
    });
    resetAzureSignIn();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ displayName: 'Contoso Prod' })));
    const azureLogin = await withProjectLogin(ctx, { project: azureProject.name }, () =>
      readLocalCloudLogin({ provider: 'azure', subscriptionId: '11111111-2222-3333-4444-555555555555' }));
    expect(azureLogin).toEqual({ status: 'signed_in', user: 'dave@contoso.com', reachesTarget: true, targetName: 'Contoso Prod' });
  });
});
