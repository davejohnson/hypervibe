import { describe, it } from 'vitest';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { AwsEngineCredentialsSchema } from '../../src/adapters/providers/aws/aws-engine.adapter.js';
import { awsEngineAuthentication } from '../../src/adapters/providers/aws/tofu/aws-engine.backend.js';
import { AzureEngineCredentialsSchema } from '../../src/adapters/providers/azure/azure-engine.adapter.js';
import { AzureTokens } from '../../src/adapters/providers/azure/azure-ops.client.js';
import { CloudRunAdapter, CloudRunCredentialsSchema } from '../../src/adapters/providers/gcp/cloudrun.adapter.js';
import { ConnectionRepository } from '../../src/adapters/db/repositories/connection.repository.js';
import { SqliteAdapter } from '../../src/adapters/db/sqlite.adapter.js';
import { getSecretStore, SecretStore } from '../../src/adapters/secrets/secret-store.js';
import { assertFixtureContinuation, assertFixtureLifecycleConsent, fixturePreview, readFixtureTarget, type FixturePreview } from './fixture-authorization.js';
import { assertFixturePlanPlacement, ENGINE_FIXTURE_ENTRYPOINT, engineFixtureEntrypointDockerfile, engineFixtureEnvironment, engineFixtureResponseProblem, engineFixtureSiblingEnvironment, engineFixtureSiblingResponseProblem, probeDatabaseFromHere, readAwsContainerTrouble, readAwsDatabaseExposure, readAwsInventory, sampleAwsWebRelease,
  readAzureDatabaseExposure, retryGoogleFixtureUpdate, readAzureInventory, readGcpDatabaseExposure, readGcpInventory, sinceBaseline, type DatabaseExposure, type EngineFixtureCloud } from './engine-fixture.js';
import { readFixtureJournal, resourceKey, runDisposableFixture, saveFixtureJournal, type FixtureJournal, type NativeFixtureResource } from './lifecycle-live-harness.js';
import { assertFailedWebRelease, failingReadinessInstruction, readReleaseProof, readinessConfigurationChange } from './failed-release-proof.js';
import { selectLiveFixtureProfile } from './live-fixture-profiles.js';

type Json = Record<string, any>;
const selected = process.env.HYPERVIBE_LIVE_ENGINE_ENVIRONMENT?.trim();
const verifyExisting = selected === 'verify-existing';
const live = selected && !verifyExisting ? describe : describe.skip;
const cliPath = path.resolve(import.meta.dirname, '../../dist/index.js');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Selected live fixture requires ${name}. No live result can be claimed without configured test access.`);
  return value;
}

async function processOutput(executable: string, args: string[], cwd: string, dataDir: string, input?: Json): Promise<string> {
  return new Promise((resolve, reject) => {
    // The shared test setup turns off repository specs and .env discovery for synthetic projects. The fixture is a real
    // repository: Hypervibe finds the source to build through its repository spec, so those switches must not reach the CLI.
    const { HYPERVIBE_DISABLE_REPO_SPEC: _spec, HYPERVIBE_DISABLE_IMPLICIT_DEPLOY_ENV_FILE: _envFile, ...inherited } = process.env;
    const child = spawn(executable, args, { cwd, env: { ...inherited, HYPERVIBE_DATA_DIR: dataDir }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let bytes = 0;
    const timer = setTimeout(() => child.kill('SIGTERM'), verifyExisting ? 90_000 : 75 * 60_000); // An Azure apply may run 60 minutes.
    child.stdout.on('data', (chunk) => { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) child.kill('SIGTERM'); else stdout += chunk; });
    child.stderr.resume(); // Provider diagnostics can echo secrets. Do not persist or print them.
    child.once('error', () => { clearTimeout(timer); reject(new Error('The fixture command could not start.')); });
    child.once('close', (code) => { clearTimeout(timer); if (code !== 0 && !stdout.trimStart().startsWith('{')) reject(new Error(`Fixture command ${args[0]} failed or was interrupted; preserve the encrypted state.`)); else resolve(stdout); });
    child.stdin.end(input ? JSON.stringify(input) : undefined);
  });
}

function fixtureCli(workspace: string, dataDir: string) {
  return async (command: string[], input: Json): Promise<Json> => {
    let envelope: Json;
    try { envelope = JSON.parse(await processOutput(process.execPath, [cliPath, ...command, '--input', '-', '--json'], workspace, dataDir, input)); }
    catch { throw new Error(`Hypervibe ${command.join(' ')} failed; fixture recovery state was preserved.`); }
    if (envelope.ok !== true) {
      const blocked = (envelope.error?.details?.blocked ?? []).map((entry: unknown) => String(entry).slice(0, 800)).join('\n');
      throw new Error(`Hypervibe ${command.join(' ')} did not succeed (${envelope.error?.code ?? 'unknown'}): ${String(envelope.error?.message ?? '').slice(0, 600)}${blocked ? `\n${blocked}` : ''}`);
    }
    return envelope;
  };
}

async function webAnswer(url: string, problemOf: (status: number, body: unknown) => string | undefined, attempts = 45) {
  let problem: string | undefined = 'the web service did not answer';
  for (let attempt = 0; attempt < attempts && problem; attempt++) {
    if (attempt) await sleep(20_000);
    try {
      const response = await fetch(new URL('/', url), { signal: AbortSignal.timeout(30_000), redirect: 'error' });
      problem = problemOf(response.status, await response.json());
    } catch { problem = 'the web service did not answer'; }
  }
  if (problem) throw new Error(problem);
}

async function assertFixtureLog(cli: ReturnType<typeof fixtureCli>, input: Json, origin: string) {
  const marker = randomUUID();
  const response = await fetch(new URL('/health', origin), { redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'x-hypervibe-fixture-log': marker } });
  if (!response.ok || (await response.json()).fixtureLog !== marker) throw new Error('Deploy the current fixture before verifying log delivery.');
  let logError: unknown;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await sleep(15_000);
    try {
      const { data: logs } = await cli(['logs'], { ...input, source: 'service', limit: 100 });
      if (logs?.logs?.some((row: Json) => row.message?.trim() === `Hypervibe fixture log ${marker}`)) return;
      logError = undefined;
    } catch (error) { logError = error; }
  }
  throw logError ?? new Error('The fixture’s log message did not appear in Hypervibe.');
}

const verify = verifyExisting ? describe : describe.skip;
verify('already deployed cloud fixtures', () => {
  it('checks all selected test environments and reports each outcome', async () => {
    const workspace = required('HYPERVIBE_LIVE_REPOSITORY_WORKTREE');
    const dataDir = required('HYPERVIBE_LIVE_DATA_DIR');
    const project = required('HYPERVIBE_LIVE_PROJECT');
    if (!path.isAbsolute(workspace) || !path.isAbsolute(dataDir)) throw new Error('Use absolute repository and state directories.');
    const fixture = JSON.parse(readFileSync(path.join(workspace, 'package.json'), 'utf8'));
    const spec = JSON.parse(readFileSync(path.join(workspace, '.hypervibe', 'spec.json'), 'utf8'));
    if (fixture.name !== 'hypervibe-provider-conformance-database-fixture' || spec.project !== project) {
      throw new Error('Use the dedicated database fixture checkout for the selected Hypervibe project.');
    }
    const supported = new Set(['cloudrun', 'aws', 'azure']);
    const names = (process.env.HYPERVIBE_LIVE_VERIFY_ENVIRONMENTS ?? '').split(',').map(name => name.trim()).filter(Boolean);
    const environments = Object.entries(spec.environments ?? {}).flatMap(([env, value]) => {
      const settings = value as Json;
      if (settings.production !== false || !supported.has(settings.hosting?.provider) || (names.length && !names.includes(env))) return [];
      const revision = settings.envVars?.CONFORMANCE_APP_REVISION;
      return typeof revision === 'string' && revision ? [{ env, provider: settings.hosting.provider as string, revision, hasQueueWorker: Boolean(settings.services?.queueworker) }] : [];
    });
    if (!environments.length || names.some(name => !environments.some(({env}) => env === name))) {
      throw new Error('Select deployed, nonproduction fixture environments with a declared revision.');
    }
    if (process.env.HYPERVIBE_SECRET_KEY === '00'.repeat(32)) delete process.env.HYPERVIBE_SECRET_KEY;
    // The recorded resources own these read-only health and log observations.
    const cli = fixtureCli(tmpdir(), dataDir);
    const release = process.env.HYPERVIBE_LIVE_VERIFY_RELEASE?.trim();
    const verifyLogs = process.env.HYPERVIBE_LIVE_VERIFY_LOGS === '1';
    const results = await Promise.allSettled(environments.map(async ({ env, provider, revision, hasQueueWorker }) => {
      const input = { project, env, service: 'web' };
      const { data } = await cli(['health'], { ...input, path: '/health', timeoutMs: 5000 });
      if (typeof data?.baseUrl !== 'string' || new URL(data.baseUrl).protocol !== 'https:') {
        throw new Error('Hypervibe did not report an HTTPS address for the web service.');
      }
      if (!data.deploymentHealth?.environments?.some((bound: Json) => bound.environment === env && bound.provider === provider)) {
        throw new Error('Hypervibe reported a different hosting provider for this fixture.');
      }
      await webAnswer(data.baseUrl, (status, body) => engineFixtureResponseProblem(status, body, revision, undefined, hasQueueWorker), 12);
      if (release) await readReleaseProof(data.baseUrl, release);
      if (!verifyLogs) return;
      await assertFixtureLog(cli, input, data.baseUrl);
    }));
    const evidence = results.map((result, index) => {
      const { env, provider } = environments[index]!;
      return { env, provider, passed: result.status === 'fulfilled',
        ...(result.status === 'rejected' && { problem: result.reason instanceof Error ? result.reason.message : 'Fixture verification failed.' }) };
    });
    console.log(JSON.stringify({ checkedLogs: verifyLogs, expectedRelease: release, environments: evidence }, null, 2));
    if (evidence.some(result => !result.passed)) throw new Error('One or more cloud fixtures failed verification.');
  }, 10 * 60_000);
});

/**
 * AWS, Azure and Google Cloud testing environment with a web service, workers, a scheduled job,
 * file storage and a database. Every change goes through the installed CLI; the provider calls
 * here only read. Leftovers are found by comparing what the dedicated account region (AWS),
 * project resource group (Azure) or Google project holds with what was there before the run.
 */
live('AWS, Azure and Google Cloud engine disposable environment fixture', () => {
  it(process.env.HYPERVIBE_LIVE_CLEANUP_ONLY === '1' ? 'resumes teardown without claiming full lifecycle proof'
    : process.env.HYPERVIBE_LIVE_MODE !== 'run' ? 'shows the first plan without applying or claiming live lifecycle proof'
    : 'creates, serves, keeps the database off the internet, noops, updates and leaves nothing behind', async () => {
    const profile = selectLiveFixtureProfile(selected!);
    if (profile.path !== 'engine-environment') throw new Error(`Use ${profile.runner} for ${profile.id}.`);
    const cloud = profile.provider as EngineFixtureCloud;
    const workspace = required('HYPERVIBE_LIVE_FIXTURE_DIR');
    const dataDir = required('HYPERVIBE_LIVE_DATA_DIR');
    const projectName = required('HYPERVIBE_LIVE_PROJECT');
    const markerFile = required('HYPERVIBE_LIVE_FIXTURE_MARKER');
    const mode = process.env.HYPERVIBE_LIVE_MODE ?? 'preview';
    if (!['preview', 'run'].includes(mode)) throw new Error('HYPERVIBE_LIVE_MODE must be preview or run.');
    const cleanupOnly = process.env.HYPERVIBE_LIVE_CLEANUP_ONLY === '1';
    const combined = process.env.HYPERVIBE_LIVE_PROFILE === 'cloud-journey';
    const failedReleaseDrill = process.env.HYPERVIBE_LIVE_FAILED_RELEASE === '1';
    const rollbackDrill = process.env.HYPERVIBE_LIVE_ROLLBACK === '1';
    const releaseMarker = (revision: 'create' | 'update') => `fixture-${revision}`;
    if (!path.isAbsolute(workspace) || !path.isAbsolute(dataDir) || workspace === dataDir) throw new Error('Use separate absolute fixture and state directories.');
    if (!existsSync(cliPath)) throw new Error('Build the installed CLI with npm run build before selecting live tests.');
    const databaseFile = path.join(dataDir, 'hypervibe.db');
    if (!existsSync(databaseFile)) throw new Error(`The dedicated ${cloud} test project must already be connected through Hypervibe in HYPERVIBE_LIVE_DATA_DIR.`);
    // Ordinary tests run with a placeholder key so they never touch a real one. A live run must use the
    // data directory's own key, here and in the CLI processes it starts.
    if (process.env.HYPERVIBE_SECRET_KEY === '00'.repeat(32)) delete process.env.HYPERVIBE_SECRET_KEY;
    const db = new Database(databaseFile, { readonly: true, fileMustExist: true });
    const previousDataDir = process.env.HYPERVIBE_DATA_DIR;
    const interrupted = new AbortController();
    const stop = () => interrupted.abort();
    try {
      const project = db.prepare('SELECT id, git_remote_url FROM projects WHERE name = ?').get(projectName) as { id: string; git_remote_url?: string } | undefined;
      if (!project) throw new Error('The dedicated test project does not exist in HYPERVIBE_LIVE_DATA_DIR.');
      // Google connections belong to a GitHub repository. A project that has not applied yet carries that identity only in its spec.
      if (!project.git_remote_url) {
        const stored = db.prepare('SELECT document FROM project_specs WHERE project_id = ? ORDER BY revision DESC LIMIT 1').get(project.id) as { document: string } | undefined;
        const remote = stored ? (JSON.parse(stored.document) as Json).gitRemoteUrl : undefined;
        if (typeof remote === 'string' && remote) project.git_remote_url = remote;
      }
      const repository = project.git_remote_url?.replace(/^.*github\.com[/:]/, '').replace(/\.git$/, '').replace(/\/$/, '') || projectName;

      // The saved deploy access, matched to the marker's exact account or subscription before any call.
      process.env.HYPERVIBE_DATA_DIR = dataDir; SecretStore.resetInstance();
      const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as Json;
      SqliteAdapter.resetInstance();
      const saved = cloud === 'gcp' ? undefined : new ConnectionRepository().findBestVerifiedMatch(cloud, repository);
      const credentials = saved ? getSecretStore().decryptObject(saved.credentialsEncrypted) : undefined;
      const aws = cloud === 'aws' ? AwsEngineCredentialsSchema.safeParse(credentials).data : undefined;
      const azure = cloud === 'azure' ? AzureEngineCredentialsSchema.safeParse(credentials).data : undefined;
      const gcp = cloud === 'gcp' ? (db.prepare('SELECT credentials_encrypted FROM connections WHERE provider = ? AND status = ?').all('cloudrun', 'verified') as Array<{ credentials_encrypted: string }>)
        .map(({ credentials_encrypted }) => CloudRunCredentialsSchema.safeParse(getSecretStore().decryptObject(credentials_encrypted)))
        .find(value => value.success && value.data.projectId === marker.nativeProjectId)?.data : undefined;
      if (!aws && !azure && !gcp) throw new Error(`No verified Hypervibe ${cloud} connection is available for the fixture repository.`);
      const effectiveRegion = process.env.HYPERVIBE_LIVE_REGION?.trim() || aws?.region || azure?.location || marker.region;
      const approvedScope = { cloud, nativeProjectId: aws?.accountId ?? azure?.subscriptionId ?? gcp!.projectId, region: effectiveRegion,
        ...(azure && { resourceGroup: azure.resourceGroup }) };
      readFixtureTarget(markerFile, { profile: profile.id, project: projectName, internalProjectId: project.id, repository,
        nativeProjectId: approvedScope.nativeProjectId, region: effectiveRegion });

      let google: { projectId: string; region: string; token: () => Promise<string> } | undefined;
      if (gcp) {
        const adapter = new CloudRunAdapter(); await adapter.connect(gcp); adapter.configureTarget({ region: effectiveRegion });
        google = { projectId: gcp.projectId, region: effectiveRegion, token: () => adapter.engineAccessToken() };
      }

      const tokens = azure ? new AzureTokens(azure) : undefined;
      const inventoryNow = async (): Promise<NativeFixtureResource[]> => {
        if (azure) return readAzureInventory(tokens!, azure.subscriptionId, azure.resourceGroup);
        if (google) return readGcpInventory(google, includeLegacyCache, true);
        const auth = await awsEngineAuthentication(aws!); // One-hour role credentials; taken fresh for each read.
        return readAwsInventory({ region: effectiveRegion, credentials: { accessKeyId: auth.env.AWS_ACCESS_KEY_ID!, secretAccessKey: auth.env.AWS_SECRET_ACCESS_KEY!, sessionToken: auth.env.AWS_SESSION_TOKEN! } });
      };
      const exposure = async (created: NativeFixtureResource[]): Promise<DatabaseExposure> => {
        if (azure) {
          const servers = created.filter((resource) => resource.type === 'microsoft.dbforpostgresql/flexibleservers');
          if (servers.length !== 1) throw new Error(`The fixture should have created exactly one database server; found ${servers.length}.`);
          return readAzureDatabaseExposure(tokens!, servers[0]!.id);
        }
        if (google) return readGcpDatabaseExposure(google, created, environmentName);
        const auth = await awsEngineAuthentication(aws!);
        return readAwsDatabaseExposure({ region: effectiveRegion, credentials: { accessKeyId: auth.env.AWS_ACCESS_KEY_ID!, secretAccessKey: auth.env.AWS_SECRET_ACCESS_KEY!, sessionToken: auth.env.AWS_SESSION_TOKEN! } }, created);
      };

      const journalFile = path.join(workspace, 'fixture-evidence.json');
      const baselineFile = path.join(workspace, 'fixture-baseline.json');
      if (existsSync(workspace) && !existsSync(journalFile)) throw new Error('The new fixture directory must not already exist. This protects unrelated checkout contents.');
      if (cleanupOnly && !(existsSync(journalFile) && existsSync(baselineFile))) throw new Error('Cleanup-only requires the existing fixture journal and baseline.');
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      const existingJournal = existsSync(journalFile) ? readFixtureJournal(journalFile) : undefined;
      // The fixture saves its testing purpose and placement. The journal retains its environment name for cleanup.
      const environmentName = existingJournal?.environment ?? `fx-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
      const journal: FixtureJournal = existingJournal ?? { version: 1, profile: profile.id, project: projectName, environment: environmentName, phase: 'prepared', resources: [],
        checks: { created: false, noop: false, updated: false, absent: false } };
      if (journal.profile !== profile.id || journal.project !== projectName) throw new Error('The fixture journal identifies a different target.');
      const repoSpecFile = path.join(workspace, '.hypervibe', 'spec.json');
      // An interrupted older fixture can still own a cache, even if its inventory was not saved.
      const includeLegacyCache = Boolean(google && cleanupOnly && (journal.resources.some(resource => resource.type === 'cache')
        || (existsSync(repoSpecFile) && JSON.parse(readFileSync(repoSpecFile, 'utf8')).environments?.[environmentName]?.cache)));
      const save = (value: FixtureJournal) => saveFixtureJournal(journalFile, value);
      save(journal);
      // What the account held before this fixture; written once, before the first change, and kept for cleanup.
      if (!existsSync(baselineFile)) {
        if (journal.phase !== 'prepared') throw new Error('The fixture baseline is missing after changes began; leftovers cannot be told apart from earlier resources.');
        writeFileSync(baselineFile, `${JSON.stringify((await inventoryNow()).map(resourceKey), null, 2)}\n`, { mode: 0o600 });
      }
      const baseline = JSON.parse(readFileSync(baselineFile, 'utf8')) as string[];
      const inventory = async () => sinceBaseline(await inventoryNow(), baseline);

      const cli = fixtureCli(workspace, dataDir);
      if (!existsSync(path.join(workspace, '.git'))) {
        cpSync(path.join(import.meta.dirname, 'fixture-database'), workspace, { recursive: true });
        if (cloud === 'aws') {
          // AWS runs the web start-command checks, which need an image with its own entrypoint.
          writeFileSync(path.join(workspace, 'entry.sh'), ENGINE_FIXTURE_ENTRYPOINT);
          writeFileSync(path.join(workspace, 'Dockerfile'), engineFixtureEntrypointDockerfile(readFileSync(path.join(workspace, 'Dockerfile'), 'utf8')));
        }
        const dockerfile = path.join(workspace, 'Dockerfile');
        writeFileSync(dockerfile, readFileSync(dockerfile, 'utf8') + `\nENV CONFORMANCE_RELEASE_ID=${releaseMarker('create')}\n`);
        writeFileSync(path.join(workspace, '.gitignore'), '.hypervibe/\nnode_modules/\nfixture-evidence.json\nfixture-baseline.json\nfixture-preview.json\nfixture-failed-release.json\n.env*\n');
        // Hypervibe builds from the repository that holds the project's spec file. Without it a plan has no
        // source, builds no image and creates no workloads (live 2026-11-18: the release was then refused).
        const stored = db.prepare('SELECT document FROM project_specs WHERE project_id = ? ORDER BY revision DESC LIMIT 1').get(project.id) as { document: string } | undefined;
        if (!stored) throw new Error('The dedicated project has no readable desired state.');
        mkdirSync(path.join(workspace, '.hypervibe'), { recursive: true });
        writeFileSync(repoSpecFile, `${JSON.stringify(JSON.parse(stored.document), null, 2)}\n`);
        for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Hypervibe fixture'], ['config', 'user.email', 'fixture@hypervibe.invalid'],
          ...(project.git_remote_url ? [['remote', 'add', 'origin', project.git_remote_url]] : []),
          ['add', 'Dockerfile', 'package.json', 'server.mjs', '.gitignore', ...(cloud === 'aws' ? ['entry.sh'] : [])], ['commit', '-m', 'Disposable engine conformance fixture']]) {
          await processOutput('git', args, workspace, dataDir);
        }
      }

      const savedSpec = (): Json => {
        // The fixture repository's spec file is what the CLI reads and writes here.
        if (!existsSync(repoSpecFile)) throw new Error('The fixture repository has no spec file; existing environments cannot be preserved.');
        const spec = JSON.parse(readFileSync(repoSpecFile, 'utf8'));
        if (!spec.environments || spec.project !== projectName) throw new Error('The dedicated project specification is invalid.');
        return spec;
      };
      // A second, smaller environment that joins the first one's shared pieces for part of the run.
      // A different start, not a longer name: Azure and AWS cut long names short, so `<name>b` would land on the same cloud names (see the issue on shared name prefixes).
      const siblingName = environmentName.replace(/^fx-/, 'fs-');
      const region = effectiveRegion;
      const inSpec = (name = environmentName) => Boolean(savedSpec().environments[name]);
      const setSpecEnvironment = async (name: string, environment: Json | undefined) => {
        const original = savedSpec();
        const { [name]: _removed, ...others } = original.environments;
        const desired = environment && gcp ? { ...environment, hosting: { ...environment.hosting, gcpProjectId: gcp.projectId } } : environment;
        await cli(['spec'], { project: projectName, replace: true, spec: { ...original,
          runtime: original.runtime ?? { kind: 'node', version: '22', installCommand: 'npm install --omit=dev' },
          environments: desired ? { ...others, [name]: desired } : others } });
      };
      // On AWS the web service starts as its image says, gains a start command, changes it and drops it again.
      const imageStart = cloud === 'aws' ? { entrypoint: true, startedWith: null } : undefined;
      const setEnvironment = (revision: 'create' | 'update' | undefined, webStart: string | null | undefined = cloud === 'aws' ? null : undefined) =>
        setSpecEnvironment(environmentName, revision ? engineFixtureEnvironment(cloud, revision, marker.region, region, webStart) : undefined);
      const plan = async (input: Json = {}, name = environmentName) => {
        const envelope = await cli(['plan'], { project: projectName, env: name, ...input });
        if (!Array.isArray(envelope.data?.actions) || (envelope.data.blocked ?? []).length) throw new Error('The fixture plan is blocked or incomplete.');
        const stored = db.prepare('SELECT plan FROM runs WHERE id = ? AND project_id = ?').get(envelope.data.planId, project.id) as { plan: string } | undefined;
        assertFixturePlanPlacement(stored && JSON.parse(stored.plan).engine, approvedScope);
        return envelope;
      };
      const changesOf = (envelope: Json): Json[] => envelope.data.actions.filter((action: Json) => action.type !== 'noop');
      const apply = async (envelope: Json, refresh?: ReturnType<typeof retryGoogleFixtureUpdate<Json>>): Promise<boolean> => {
        const confirmActions = changesOf(envelope).filter((action) => action.billable || action.dataBearing || action.requiresConfirm).map((action) => action.id);
        const applied = await cli(['apply'], { project: projectName, planId: envelope.data.planId, confirmActions });
        if (!Array.isArray(applied.data?.receipts)) return false;
        const failed = applied.data.receipts.filter((receipt: Json) => !['succeeded', 'success', 'skipped_noop'].includes(receipt.status));
        // Hypervibe's own redacted reason for each step that did not finish; without it a failed run says nothing useful.
        for (const receipt of failed) process.stdout.write(`\nApply step ${receipt.step ?? receipt.action?.id ?? '?'}: ${receipt.status}. ${String(receipt.error ?? receipt.message ?? '').slice(0, 1200)}\n`);
        const refreshed = await refresh?.(envelope, applied.data.receipts);
        if (refreshed) return apply(refreshed);
        return failed.length === 0;
      };

      const previewFile = path.join(workspace, 'fixture-preview.json');
      const previewTarget = { profile: profile.id, project: projectName, environment: environmentName };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      if (!cleanupOnly && mode === 'preview') {
        if (journal.phase !== 'prepared') throw new Error('Existing fixture resources require cleanup-only before another preview.');
        await setEnvironment('create');
        try {
          const envelope = await plan();
          const changes = changesOf(envelope);
          const cost = envelope.data.costReview;
          writeFileSync(previewFile, `${JSON.stringify({
            ...fixturePreview(envelope, previewTarget), approvedScope,
            ...(cost && { cost: { referenceRegion: cost.referenceRegion, region: cost.region, modeledFixedCostsUsd: cost.modeledFixedCostsUsd,
              modeledSharedCostsUsd: cost.modeledSharedCostsUsd, items: cost.items, assumptions: cost.assumptions } }),
          }, null, 2)}\n`, { mode: 0o600 });
          process.stdout.write(`\nFirst plan for ${environmentName} on ${cloud}: ${changes.length} change(s).\n${changes.map((action) => `- ${action.type} ${action.resource?.kind} ${action.resource?.name}`).join('\n')}\nNothing was applied.\n`);
        } finally { await setEnvironment(undefined); }
        return;
      }
      let approvedPreview: (FixturePreview & { approvedScope: typeof approvedScope }) | undefined;
      if (!cleanupOnly) {
        assertFixtureLifecycleConsent(process.env.HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE);
        if (combined) {
          approvedPreview = JSON.parse(readFileSync(previewFile, 'utf8'));
          assertFixtureContinuation(approvedPreview!, previewTarget, process.env.HYPERVIBE_LIVE_APPROVED_PLAN);
          if (JSON.stringify(approvedPreview!.approvedScope) !== JSON.stringify(approvedScope)) throw new Error('The selected native target changed since preview.');
        }
      }

      const tearDown = async (name: string) => {
        // A teardown that reports leftovers is planned again, as its own message asks.
        for (let attempt = 0; attempt < 4 && inSpec(name); attempt++) {
          await apply(await plan({ scope: 'teardown', ...(cloud === 'aws' && name === environmentName ? { deleteFinalSnapshot: true } : {}) }, name));
        }
        if (inSpec(name)) throw new Error(`Teardown of ${name} did not finish within its bounded attempts.`);
      };
      const webOrigin = (name: string): string => {
        // The address Hypervibe recorded for the web service when it applied. `status` on these engines reports workers only.
        const row = db.prepare('SELECT platform_bindings FROM environments WHERE project_id = ? AND name = ?').get(project.id, name) as { platform_bindings: string } | undefined;
        const bindings = row ? JSON.parse(row.platform_bindings) as Json : {};
        const url = bindings.services?.web?.url ?? bindings[cloud]?.services?.web?.url;
        if (typeof url !== 'string' || new URL(url).protocol !== 'https:') throw new Error(`Hypervibe recorded no HTTPS address for the web service of ${name}.`);
        return new URL(url).origin;
      };
      const git = (args: string[]) => processOutput('git', args, workspace, dataDir);
      let originalRelease: Awaited<ReturnType<typeof readReleaseProof>> | undefined;
      const assertWebAnswer = (name: string, problemOf: (status: number, body: unknown) => string | undefined) => webAnswer(webOrigin(name), problemOf);
      const assertUnchanged = async (name: string) => {
        if (changesOf(await plan({}, name)).length) throw new Error(`${name} has changes to make although its desired state did not change.`);
      };
      /**
       * A second environment joins the project, is used, and leaves, while the first keeps working.
       * It has no worker of its own, so a worker write showing up there would mean it was handed the first one's database.
       */
      const siblingJoinsAndLeaves = async () => {
        await setSpecEnvironment(siblingName, engineFixtureSiblingEnvironment(cloud, region));
        for (let attempt = 0; ; attempt++) {
          if (attempt === 6) throw new Error('The second environment did not converge within its bounded apply steps.');
          const envelope = await plan({}, siblingName);
          if (!changesOf(envelope).length) break;
          if (!await apply(envelope)) throw new Error('The second environment could not be applied.');
        }
        await cli(['deploy'], { project: projectName, env: siblingName, confirm: true });
        await assertWebAnswer(siblingName, engineFixtureSiblingResponseProblem);
        // One database server or cluster still: `exposure` refuses any other count.
        if ((await exposure(await inventory())).problems.length) throw new Error('The database is exposed after a second environment joined.');
        await assertWebAnswer(environmentName, (status, body) => engineFixtureResponseProblem(status, body, 'create'));
        await assertUnchanged(environmentName);
        await tearDown(siblingName);
        await assertWebAnswer(environmentName, (status, body) => engineFixtureResponseProblem(status, body, 'create'));
        await assertUnchanged(environmentName);
        journal.checks.sibling = true; save(journal);
      };

      await runDisposableFixture({ journal, save, cleanupOnly, signal: interrupted.signal, driver: {
        inventory,
        replacedOnRestart: (resource) => resource.type === 'network-interface',
        observe: async (resource) => (await inventoryNow()).some((entry) => resourceKey(entry) === resourceKey(resource)) ? 'present' : 'absent',
        assertNoop: async () => {
          if (!inSpec()) return; // Teardown removed the environment from the spec; there is nothing left to plan.
          const envelope = await plan();
          if (changesOf(envelope).length) throw new Error('Unchanged fixture desired state is not a noop.');
          const applied = await cli(['apply'], { project: projectName, planId: envelope.data.planId, confirmActions: [] });
          if (!Array.isArray(applied.data?.receipts) || applied.data.receipts.some((receipt: Json) => receipt.status !== 'skipped_noop')) throw new Error('Applying a noop fixture plan did not report zero mutations.');
        },
        converge: async (revision) => {
          if (revision === 'absent') {
            if (!inSpec() && !inSpec(siblingName)) return;
            // Nothing was ever built (for example the first plan was blocked): only the spec entry needs removing.
            if (!journal.resources.length && !(await inventory()).length) { await setSpecEnvironment(siblingName, undefined); await setEnvironment(undefined); return; }
            // The sibling goes first: the shared pieces leave with the last environment.
            await tearDown(siblingName);
            await tearDown(environmentName);
            // Deletions settle after the commands return; wait a bounded time for the account to match its baseline.
            for (let wait = 0; wait < 30 && (await inventory()).length; wait++) await sleep(30_000);
            return;
          }
          // Between the first environment's checks and its update, a second one comes and goes.
          if (revision === 'update' && !journal.checks.sibling) await siblingJoinsAndLeaves();
          const refreshPlan = google && revision === 'update' ? retryGoogleFixtureUpdate(() => plan(), previewTarget) : undefined;
          const settle = async () => {
          for (let attempt = 0; attempt < 8; attempt++) {
            const envelope = await plan();
            if (approvedPreview && revision === 'create' && attempt === 0 &&
              JSON.stringify(fixturePreview(envelope, previewTarget).actions) !== JSON.stringify(approvedPreview.actions)) {
              throw new Error('The first infrastructure actions changed. Preview the fixture again before applying.');
            }
            if (!changesOf(envelope).length) {
              try { await cli(['deploy'], { project: projectName, env: environmentName, confirm: true }); } catch (error) {
                // Teardown follows a failed release, so record how AWS describes the web service first.
                if (aws) {
                  const auth = await awsEngineAuthentication(aws);
                  const name = `hv-${projectName}-${environmentName}`;
                  process.stdout.write(`\n${await sampleAwsWebRelease({ region: effectiveRegion, credentials: { accessKeyId: auth.env.AWS_ACCESS_KEY_ID!, secretAccessKey: auth.env.AWS_SECRET_ACCESS_KEY!, sessionToken: auth.env.AWS_SESSION_TOKEN! } },
                    `arn:aws:ecs:${effectiveRegion}:${aws.accountId}:service/${name}/${name}-web`)}\n`);
                }
                throw error;
              }
              return;
            }
            if (!await apply(envelope, refreshPlan)) {
              // Teardown deletes the services and their logs, so read why they are not running first.
              if (aws) {
                const auth = await awsEngineAuthentication(aws);
                process.stdout.write(`\n${await readAwsContainerTrouble({ region: effectiveRegion, credentials: { accessKeyId: auth.env.AWS_ACCESS_KEY_ID!, secretAccessKey: auth.env.AWS_SECRET_ACCESS_KEY!, sessionToken: auth.env.AWS_SESSION_TOKEN! } }, `/hypervibe/hv-${projectName}-${environmentName}/tasks`)}\n`);
              }
              throw new Error('Fixture apply is incomplete; no dependent release is authorized.');
            }
          }
          throw new Error('Fixture convergence exceeded its bounded apply steps.');
          };
          if (revision === 'update' && cloud === 'aws' && !journal.checks.webCommand) {
            for (const word of ['gained', 'changed']) {
              await setEnvironment('create', `node server.mjs ${word}`);
              await settle();
              await assertWebAnswer(environmentName, (status, body) => engineFixtureResponseProblem(status, body, 'create', { entrypoint: false, startedWith: word }));
            }
            journal.checks.webCommand = true; save(journal);
          }
          if (revision === 'update') {
            const dockerfile = path.join(workspace, 'Dockerfile');
            const before = await git(['show', 'HEAD:Dockerfile']);
            const original = `\nENV CONFORMANCE_RELEASE_ID=${releaseMarker('create')}\n`;
            if (before !== readFileSync(dockerfile, 'utf8') || !before.endsWith(original)) {
              throw new Error('The fixture Dockerfile changed outside the lifecycle. Keep the disposable fixture checkout for cleanup.');
            }
            writeFileSync(dockerfile, before.slice(0, -original.length) + `\nENV CONFORMANCE_RELEASE_ID=${releaseMarker('update')}\n`);
            await git(['commit', '--only', 'Dockerfile', '-m', 'Change the disposable app release marker']);
          }
          await setEnvironment(revision);
          await settle();
        },
        verifyRunning: async (revision) => {
          await assertWebAnswer(environmentName, (status, body) => engineFixtureResponseProblem(status, body, revision, imageStart));
          const origin = webOrigin(environmentName);
          const proof = await readReleaseProof(origin, releaseMarker(revision), originalRelease);
          if (revision === 'create') originalRelease = proof;
          journal.releaseCommits = { ...journal.releaseCommits, [revision]: (await git(['rev-parse', 'HEAD'])).trim() };
          save(journal);
          // After the start command is dropped the image's own startup is back, and nothing is left to change.
          if (revision === 'update' && cloud === 'aws') await assertUnchanged(environmentName);
          // The app reached its database above. From this computer the same database must be closed.
          const database = await exposure(await inventory());
          if (database.problems.length) throw new Error(`The database is exposed: ${database.problems.join('; ')}.`);
          if (await probeDatabaseFromHere(database.host) !== 'closed') throw new Error('The database accepted a connection attempt from this computer.');
          journal.checks.databaseClosed = true; save(journal);
          if (revision === 'update') {
            await assertFixtureLog(cli, { project: projectName, env: environmentName, service: 'web' }, origin);
            journal.checks.logs = true; save(journal);
          }
          if (revision === 'update' && failedReleaseDrill) {
            const before = await readReleaseProof(origin, releaseMarker('update'), originalRelease);
            const baselineObservedAt = new Date().toISOString();
            const baselineCommit = (await git(['rev-parse', 'HEAD'])).trim();
            const dockerfile = path.join(workspace, 'Dockerfile');
            writeFileSync(dockerfile, readFileSync(dockerfile, 'utf8') + failingReadinessInstruction);
            await git(['add', 'Dockerfile']);
            await git(['commit', '-m', 'Make only the disposable candidate readiness probe fail']);
            const candidateCommit = (await git(['rev-parse', 'HEAD'])).trim();
            const [baselineDockerfile, candidateDockerfile, committedAt] = await Promise.all([
              git(['show', baselineCommit + ':Dockerfile']), git(['show', candidateCommit + ':Dockerfile']), git(['show', '-s', '--format=%cI', candidateCommit]),
            ]);
            const configurationChange = readinessConfigurationChange(baselineDockerfile, candidateDockerfile, committedAt.trim());
            const evidence = { hostname: new URL(origin).hostname, baselineCommit, baselineObservedAt, candidateCommit, configurationChange,
              attemptedAt: new Date().toISOString(), failureObservedAt: '', baselineVerifiedAt: '' };
            const saveEvidence = () => writeFileSync(path.join(workspace, 'fixture-failed-release.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
            saveEvidence();
            const reply = await processOutput(process.execPath, [cliPath, 'deploy', '--input', '-', '--json'], workspace, dataDir,
              { project: projectName, env: environmentName, services: ['web'], confirm: true });
            assertFailedWebRelease(JSON.parse(reply), environmentName, cloud);
            evidence.failureObservedAt = new Date().toISOString();
            saveEvidence();
            await readReleaseProof(origin, releaseMarker('update'), before);
            evidence.baselineVerifiedAt = new Date().toISOString();
            saveEvidence();
            journal.checks.failedRelease = true; save(journal);
          }
          if (revision === 'update' && rollbackDrill) {
            const toSha = journal.releaseCommits?.create;
            if (!toSha || !originalRelease) throw new Error('The original fixture release was not verified.');
            const input = { project: projectName, env: environmentName, toSha };
            const preview = await cli(['rollback'], { ...input, action: 'preview' });
            if (preview.data?.rollbackToSha !== toSha || preview.data.status !== 'evidence-compatible') {
              throw new Error('Hypervibe could not identify the original immutable fixture release.');
            }
            const restored = await cli(['rollback'], { ...input, confirm: true });
            if (restored.data?.rollbackToSha !== toSha) throw new Error('Hypervibe did not restore the expected fixture commit.');
            await readReleaseProof(origin, releaseMarker('create'), originalRelease);
            await assertUnchanged(environmentName);
            journal.checks.rollback = true; save(journal);
          }
        },
      } });
    } finally {
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
      db.close(); SqliteAdapter.resetInstance(); SecretStore.resetInstance();
      if (previousDataDir === undefined) delete process.env.HYPERVIBE_DATA_DIR; else process.env.HYPERVIBE_DATA_DIR = previousDataDir;
    }
  }, 4 * 60 * 60_000);
});
