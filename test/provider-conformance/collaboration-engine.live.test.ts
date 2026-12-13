/**
 * Opt-in live two-person cloud collaboration conformance runner (GCP, AWS, Azure).
 *
 * Exercises two completely separate Hypervibe data directories (`HYPERVIBE_LIVE_DATA_DIR_OWNER`
 * and `HYPERVIBE_LIVE_DATA_DIR_TEAMMATE`) with distinct cloud operator identities and separate
 * Git checkouts sharing one remote, verifying:
 *   1. Owner sets up `managementState: "project"`, provisions web + PostgreSQL, deploys `alice-create`,
 *      writes a durable PostgreSQL marker UUID, commits `.hypervibe/`, and pushes.
 *   2. Teammate clones fresh, adopts via `hv_spec`, runs `hv_plan` against real remote cloud state -> noop.
 *   3. Teammate updates app code (`CONFORMANCE_RELEASE_ID=bob-update`) + spec (`CONFORMANCE_APP_REVISION=bob-update`),
 *      applies & deploys, verifies live HTTPS serves `bob-update` with Owner's exact PostgreSQL UUID preserved,
 *      commits & pushes.
 *   4. Owner tries to apply a pre-teammate saved plan -> must be rejected (stale remote state / plan).
 *   5. Owner pulls Teammate's commit, syncs via `hv_spec`, runs `hv_plan` -> noop.
 *   6. Teammate tears down the environment (`hv_plan scope="teardown"` -> `hv_apply`), pushes removal,
 *      Owner pulls & syncs, and independent read-only inventory confirms every environment resource is absent.
 */
import { describe, it } from 'vitest';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import { assertFixtureLifecycleConsent, readFixtureTarget } from './fixture-authorization.js';
import { readAwsInventory, readAzureInventory, readGcpInventory, sinceBaseline } from './engine-fixture.js';
import { readReleaseProof } from './failed-release-proof.js';
import { resourceKey, type NativeFixtureResource } from './lifecycle-live-harness.js';
import { selectLiveFixtureProfile } from './live-fixture-profiles.js';
import {
  collaborationFixtureEnvironment,
  collaborationResponseProblem,
  readCollaborationJournal,
  runCollaborationLifecycle,
  saveCollaborationJournal,
  validateCollaborationInputs,
  type CollaborationJournal,
} from './collaboration-live-harness.js';

type Json = Record<string, any>;
const selected = process.env.HYPERVIBE_LIVE_COLLABORATION?.trim();
const live = selected ? describe : describe.skip;
const cliPath = path.resolve(import.meta.dirname, '../../dist/index.js');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runProcess(executable: string, args: string[], cwd: string, dataDir: string, input?: Json, extraEnv?: Record<string, string>): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const { HYPERVIBE_DISABLE_REPO_SPEC: _spec, HYPERVIBE_DISABLE_IMPLICIT_DEPLOY_ENV_FILE: _envFile, ...inherited } = process.env;
    const child = spawn(executable, args, {
      cwd,
      env: { ...inherited, ...extraEnv, HYPERVIBE_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let bytes = 0;
    const timer = setTimeout(() => child.kill('SIGTERM'), 75 * 60_000);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) child.kill('SIGTERM');
      else stdout += chunk;
    });
    child.stderr.resume(); // Provider diagnostics can echo secrets. Never persist or print them.
    child.once('error', () => { clearTimeout(timer); reject(new Error(`Collaboration fixture command ${executable} could not start.`)); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout }); });
    child.stdin.end(input ? JSON.stringify(input) : undefined);
  });
}

function makeCli(workspace: string, dataDir: string) {
  const execRaw = async (command: string[], input: Json): Promise<Json> => {
    const { code, stdout } = await runProcess(process.execPath, [cliPath, ...command, '--input', '-', '--json'], workspace, dataDir, input);
    if (code !== 0 && !stdout.trimStart().startsWith('{')) {
      throw new Error(`Hypervibe ${command.join(' ')} failed; fixture recovery state was preserved.`);
    }
    return JSON.parse(stdout) as Json;
  };
  return {
    raw: execRaw,
    ok: async (command: string[], input: Json): Promise<Json> => {
      const envelope = await execRaw(command, input);
      if (envelope.ok !== true) {
        const blocked = (envelope.error?.details?.blocked ?? []).map((entry: unknown) => String(entry).slice(0, 800)).join('\n');
        throw new Error(`Hypervibe ${command.join(' ')} did not succeed (${envelope.error?.code ?? 'unknown'}): ${String(envelope.error?.message ?? '').slice(0, 600)}${blocked ? `\n${blocked}` : ''}`);
      }
      return envelope;
    },
  };
}

async function waitForWeb(url: string, problemOf: (status: number, body: unknown) => string | undefined, attempts = 45) {
  let problem: string | undefined = 'the collaboration web service did not answer';
  for (let attempt = 0; attempt < attempts && problem; attempt++) {
    if (attempt) await sleep(20_000);
    try {
      const response = await fetch(new URL('/', url), { signal: AbortSignal.timeout(30_000), redirect: 'error' });
      problem = problemOf(response.status, await response.json());
    } catch {
      problem = 'the collaboration web service did not answer';
    }
  }
  if (problem) throw new Error(problem);
}

function writeLocalSshShim(fixtureDir: string, bareRemote: string): string {
  const shim = path.join(fixtureDir, 'git-ssh-local.sh');
  const escaped = bareRemote.replace(/'/g, "'\\''");
  writeFileSync(
    shim,
    [
      '#!/bin/sh',
      'for last in "$@"; do :; done',
      'case "$last" in',
      `  git-upload-pack\\ *) exec git-upload-pack '${escaped}' ;;`,
      `  git-receive-pack\\ *) exec git-receive-pack '${escaped}' ;;`,
      '  *) echo "Unsupported git transport command: $last" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  return shim;
}

live('live two-person cloud collaboration conformance fixture', () => {
  it(
    process.env.HYPERVIBE_LIVE_CLEANUP_ONLY === '1'
      ? 'resumes collaboration teardown without claiming full collaboration proof'
      : process.env.HYPERVIBE_LIVE_MODE !== 'run'
        ? 'previews the collaboration plan without applying or claiming live proof'
        : 'proves owner create, teammate clone/noop/update, stale-plan rejection, owner sync, and teammate teardown',
    async () => {
      const inputs = validateCollaborationInputs(process.env);
      const profile = selectLiveFixtureProfile(inputs.profile);
      if (profile.path !== 'collaboration') throw new Error(`Use ${profile.runner} for ${profile.id}.`);
      if (!existsSync(cliPath)) throw new Error('Build the installed CLI with npm run build before selecting live tests.');
      const ownerDbFile = path.join(inputs.ownerDataDir, 'hypervibe.db');
      if (!existsSync(ownerDbFile)) throw new Error(`Prepare the owner ${inputs.cloud} connection in HYPERVIBE_LIVE_DATA_DIR_OWNER first.`);
      if (!existsSync(inputs.teammateDataDir)) throw new Error(`Prepare the teammate ${inputs.cloud} sign-in in HYPERVIBE_LIVE_DATA_DIR_TEAMMATE first.`);
      if (process.env.HYPERVIBE_SECRET_KEY === '00'.repeat(32)) delete process.env.HYPERVIBE_SECRET_KEY;

      const ownerDb = new Database(ownerDbFile, { readonly: true, fileMustExist: true });
      const previousDataDir = process.env.HYPERVIBE_DATA_DIR;
      const interrupted = new AbortController();
      const stop = () => interrupted.abort();
      try {
        const project = ownerDb.prepare('SELECT id, git_remote_url FROM projects WHERE name = ?').get(inputs.projectName) as
          | { id: string; git_remote_url?: string }
          | undefined;
        if (!project) throw new Error('The dedicated collaboration test project does not exist in HYPERVIBE_LIVE_DATA_DIR_OWNER.');
        if (!project.git_remote_url) {
          const stored = ownerDb.prepare('SELECT document FROM project_specs WHERE project_id = ? ORDER BY revision DESC LIMIT 1').get(project.id) as
            | { document: string }
            | undefined;
          const remote = stored ? (JSON.parse(stored.document) as Json).gitRemoteUrl : undefined;
          if (typeof remote === 'string' && remote) project.git_remote_url = remote;
        }
        if (!project.git_remote_url) throw new Error('Collaboration testing requires a project with a GitHub gitRemoteUrl.');
        const repository = project.git_remote_url.replace(/^.*github\.com[/:]/, '').replace(/\.git$/, '').replace(/\/$/, '');

        process.env.HYPERVIBE_DATA_DIR = inputs.ownerDataDir;
        SecretStore.resetInstance();
        SqliteAdapter.resetInstance();
        const marker = JSON.parse(readFileSync(inputs.markerFile, 'utf8')) as Json;
        const saved = inputs.cloud === 'gcp' ? undefined : new ConnectionRepository().findBestVerifiedMatch(inputs.cloud, repository);
        const credentials = saved ? getSecretStore().decryptObject(saved.credentialsEncrypted) : undefined;
        const aws = inputs.cloud === 'aws' ? AwsEngineCredentialsSchema.safeParse(credentials).data : undefined;
        const azure = inputs.cloud === 'azure' ? AzureEngineCredentialsSchema.safeParse(credentials).data : undefined;
        const gcp = inputs.cloud === 'gcp'
          ? (ownerDb
              .prepare('SELECT credentials_encrypted FROM connections WHERE provider = ? AND status = ?')
              .all('cloudrun', 'verified') as Array<{ credentials_encrypted: string }>)
              .map(({ credentials_encrypted }) => CloudRunCredentialsSchema.safeParse(getSecretStore().decryptObject(credentials_encrypted)))
              .find((parsed) => parsed.success && parsed.data.projectId === marker.nativeProjectId)?.data
          : undefined;
        if (!(aws ?? azure ?? gcp)) throw new Error(`No verified owner ${inputs.cloud} connection matches the marker's account.`);
        const effectiveRegion = inputs.region || aws?.region || azure?.location || marker.region;
        readFixtureTarget(inputs.markerFile, {
          profile: profile.id,
          project: inputs.projectName,
          internalProjectId: project.id,
          repository,
          nativeProjectId: aws?.accountId ?? azure?.subscriptionId ?? gcp!.projectId,
          region: effectiveRegion,
        });

        let google: { projectId: string; region: string; token: () => Promise<string> } | undefined;
        if (gcp) {
          const adapter = new CloudRunAdapter();
          await adapter.connect(gcp);
          adapter.configureTarget({ region: effectiveRegion });
          google = { projectId: gcp.projectId, region: effectiveRegion, token: () => adapter.engineAccessToken() };
        }
        const azureTokens = azure ? new AzureTokens(azure) : undefined;
        const inventoryNow = async (): Promise<NativeFixtureResource[]> => {
          if (azure) return readAzureInventory(azureTokens!, azure.subscriptionId, azure.resourceGroup);
          if (google) return readGcpInventory(google);
          const auth = await awsEngineAuthentication(aws!);
          return readAwsInventory({
            region: effectiveRegion,
            credentials: {
              accessKeyId: auth.env.AWS_ACCESS_KEY_ID!,
              secretAccessKey: auth.env.AWS_SECRET_ACCESS_KEY!,
              sessionToken: auth.env.AWS_SESSION_TOKEN!,
            },
          });
        };

        const journalFile = path.join(inputs.fixtureDir, 'fixture-evidence.json');
        const baselineFile = path.join(inputs.fixtureDir, 'fixture-baseline.json');
        if (existsSync(inputs.fixtureDir) && !existsSync(journalFile)) {
          throw new Error('The new collaboration fixture directory must not already exist.');
        }
        if (inputs.cleanupOnly && !(existsSync(journalFile) && existsSync(baselineFile))) {
          throw new Error('Cleanup-only requires the existing collaboration fixture journal and baseline.');
        }
        mkdirSync(inputs.fixtureDir, { recursive: true, mode: 0o700 });
        const existingJournal = existsSync(journalFile) ? readCollaborationJournal(journalFile) : undefined;
        const environmentName = existingJournal?.environment ?? `cx-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
        const journal: CollaborationJournal = existingJournal ?? {
          version: 1,
          profile: profile.id,
          project: inputs.projectName,
          environment: environmentName,
          phase: 'prepared',
          resources: [],
          checks: {
            ownerCreated: false,
            teammateNoop: false,
            teammateUpdated: false,
            ownerStaleRejected: false,
            ownerSyncedNoop: false,
            teammateTornDown: false,
            absent: false,
          },
        };
        if (journal.profile !== profile.id || journal.project !== inputs.projectName) {
          throw new Error('The collaboration fixture journal identifies a different target.');
        }
        const save = (value: CollaborationJournal) => saveCollaborationJournal(journalFile, value);
        save(journal);

        if (!existsSync(baselineFile)) {
          if (journal.phase !== 'prepared') throw new Error('The collaboration fixture baseline is missing after changes began.');
          writeFileSync(baselineFile, `${JSON.stringify((await inventoryNow()).map(resourceKey), null, 2)}\n`, { mode: 0o600 });
        }
        const baseline = JSON.parse(readFileSync(baselineFile, 'utf8')) as string[];
        const inventory = async () => sinceBaseline(await inventoryNow(), baseline);

        // Shared Git remote & two independent working checkouts (owner + teammate).
        const bareRemote = path.join(inputs.fixtureDir, 'origin.git');
        const ownerDir = path.join(inputs.fixtureDir, 'owner');
        const teammateDir = path.join(inputs.fixtureDir, 'teammate');
        const gitUrl = inputs.gitTransport === 'real' ? project.git_remote_url : `git@github.com:${repository}.git`;
        const sshShim = inputs.gitTransport === 'local-bare' ? writeLocalSshShim(inputs.fixtureDir, bareRemote) : undefined;

        const git = async (cwd: string, dataDir: string, who: 'Alice' | 'Bob', args: string[]) => {
          const result = await runProcess('git', args, cwd, dataDir, undefined, {
            GIT_AUTHOR_NAME: who,
            GIT_AUTHOR_EMAIL: `${who.toLowerCase()}@hypervibe.invalid`,
            GIT_COMMITTER_NAME: who,
            GIT_COMMITTER_EMAIL: `${who.toLowerCase()}@hypervibe.invalid`,
          });
          if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${path.basename(cwd)}.`);
          return result.stdout.trim();
        };

        if (inputs.gitTransport === 'local-bare' && !existsSync(bareRemote)) {
          await git(inputs.fixtureDir, inputs.ownerDataDir, 'Alice', ['init', '--quiet', '--bare', '--initial-branch=main', bareRemote]);
        }

        const ownerCli = makeCli(ownerDir, inputs.ownerDataDir);
        const teammateCli = makeCli(teammateDir, inputs.teammateDataDir);
        const ownerSpecFile = path.join(ownerDir, '.hypervibe', 'spec.json');
        const teammateSpecFile = path.join(teammateDir, '.hypervibe', 'spec.json');

        if (!existsSync(path.join(ownerDir, '.git'))) {
          mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
          cpSync(path.join(import.meta.dirname, 'fixture-database'), ownerDir, { recursive: true });
          const dockerfile = path.join(ownerDir, 'Dockerfile');
          writeFileSync(dockerfile, readFileSync(dockerfile, 'utf8') + '\nENV CONFORMANCE_RELEASE_ID=alice-create\n');
          writeFileSync(path.join(ownerDir, '.gitignore'), 'node_modules/\n.env*\n');
          const stored = ownerDb.prepare('SELECT document FROM project_specs WHERE project_id = ? ORDER BY revision DESC LIMIT 1').get(project.id) as
            | { document: string }
            | undefined;
          if (!stored) throw new Error('The dedicated owner project has no readable desired state.');
          mkdirSync(path.join(ownerDir, '.hypervibe'), { recursive: true });
          writeFileSync(ownerSpecFile, `${JSON.stringify(JSON.parse(stored.document), null, 2)}\n`);
          await git(ownerDir, inputs.ownerDataDir, 'Alice', ['init', '-b', 'main']);
          if (sshShim) await git(ownerDir, inputs.ownerDataDir, 'Alice', ['config', 'core.sshCommand', sshShim]);
          await git(ownerDir, inputs.ownerDataDir, 'Alice', ['remote', 'add', 'origin', gitUrl]);
          await git(ownerDir, inputs.ownerDataDir, 'Alice', ['add', 'Dockerfile', 'package.json', 'server.mjs', '.gitignore', '.hypervibe/spec.json']);
          await git(ownerDir, inputs.ownerDataDir, 'Alice', ['commit', '-m', 'Initial disposable collaboration fixture']);
          await git(ownerDir, inputs.ownerDataDir, 'Alice', ['push', '-u', 'origin', 'main']);
          await git(ownerDir, inputs.ownerDataDir, 'Alice', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
        }

        const readSpecAt = (file: string): Json => JSON.parse(readFileSync(file, 'utf8')) as Json;
        const changesOf = (envelope: Json): Json[] => envelope.data.actions.filter((action: Json) => action.type !== 'noop');
        const setSpecEnv = async (cli: ReturnType<typeof makeCli>, specFile: string, environment: Record<string, unknown> | undefined) => {
          const original = readSpecAt(specFile);
          const { [environmentName]: _removed, ...others } = original.environments;
          const desired = environment && gcp
            ? { ...environment, hosting: { ...(environment.hosting as Record<string, unknown>), gcpProjectId: gcp.projectId } }
            : environment;
          await cli.ok(['spec'], {
            project: inputs.projectName,
            replace: true,
            spec: {
              ...original,
              runtime: original.runtime ?? { kind: 'node', version: '22', installCommand: 'npm install --omit=dev' },
              environments: desired ? { ...others, [environmentName]: desired } : others,
            },
          });
        };
        const planWith = async (cli: ReturnType<typeof makeCli>, extra: Json = {}) => {
          const envelope = await cli.ok(['plan'], { project: inputs.projectName, env: environmentName, ...extra });
          if (!Array.isArray(envelope.data?.actions) || (envelope.data.blocked ?? []).length) {
            throw new Error('The collaboration fixture plan is blocked or incomplete.');
          }
          return envelope;
        };
        const applyWith = async (cli: ReturnType<typeof makeCli>, envelope: Json): Promise<boolean> => {
          const confirmActions = changesOf(envelope)
            .filter((action) => action.billable || action.dataBearing || action.requiresConfirm)
            .map((action) => action.id);
          const applied = await cli.ok(['apply'], { project: inputs.projectName, planId: envelope.data.planId, confirmActions });
          if (!Array.isArray(applied.data?.receipts)) return false;
          const failed = applied.data.receipts.filter((receipt: Json) => !['succeeded', 'success', 'skipped_noop'].includes(receipt.status));
          for (const receipt of failed) {
            process.stdout.write(`\nApply step ${receipt.step ?? receipt.action?.id ?? '?'}: ${receipt.status}. ${String(receipt.error ?? receipt.message ?? '').slice(0, 1200)}\n`);
          }
          return failed.length === 0;
        };
        const convergeWith = async (cli: ReturnType<typeof makeCli>) => {
          for (let attempt = 0; attempt < 8; attempt++) {
            const envelope = await planWith(cli);
            if (!changesOf(envelope).length) {
              await cli.ok(['deploy'], { project: inputs.projectName, env: environmentName, confirm: true });
              return;
            }
            if (!(await applyWith(cli, envelope))) {
              throw new Error('Collaboration fixture apply is incomplete; no dependent release is authorized.');
            }
          }
          throw new Error('Collaboration fixture convergence exceeded its bounded apply steps.');
        };
        const webOriginFrom = (dataDir: string): string => {
          const db = new Database(path.join(dataDir, 'hypervibe.db'), { readonly: true, fileMustExist: true });
          try {
            const row = db
              .prepare('SELECT platform_bindings FROM environments WHERE project_id = ? AND name = ?')
              .get(project.id, environmentName) as { platform_bindings: string } | undefined;
            const bindings = row ? (JSON.parse(row.platform_bindings) as Json) : {};
            const url = bindings.services?.web?.url ?? bindings[inputs.cloud]?.services?.web?.url;
            if (typeof url !== 'string' || new URL(url).protocol !== 'https:') {
              throw new Error(`Hypervibe recorded no HTTPS address for ${environmentName}.`);
            }
            return new URL(url).origin;
          } finally {
            db.close();
          }
        };

        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        if (!inputs.cleanupOnly && inputs.mode === 'preview') {
          if (journal.phase !== 'prepared') throw new Error('Existing collaboration fixture resources require cleanup-only before another preview.');
          await setSpecEnv(ownerCli, ownerSpecFile, collaborationFixtureEnvironment(inputs.cloud, 'alice-create', marker.region, inputs.region));
          try {
            const changes = changesOf(await planWith(ownerCli));
            process.stdout.write(
              `\nCollaboration preview for ${environmentName} on ${inputs.cloud}: ${changes.length} change(s).\n`
              + `${changes.map((action) => `- ${action.type} ${action.resource?.kind} ${action.resource?.name}`).join('\n')}\nNothing was applied.\n`
            );
          } finally {
            await setSpecEnv(ownerCli, ownerSpecFile, undefined);
          }
          return;
        }
        if (!inputs.cleanupOnly) assertFixtureLifecycleConsent(process.env.HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE);

        let aliceProofRecord: { releaseId: string; record: string; entrypoint: boolean; startedWith: string | null } | undefined;
        let ownerStalePlan: Json | undefined;

        await runCollaborationLifecycle({
          journal,
          save,
          cleanupOnly: inputs.cleanupOnly,
          signal: interrupted.signal,
          driver: {
            inventory,
            replacedOnRestart: (resource) => resource.type === 'network-interface',
            observe: async (resource) => ((await inventoryNow()).some((entry) => resourceKey(entry) === resourceKey(resource)) ? 'present' : 'absent'),
            ownerCreateAndPublish: async () => {
              await setSpecEnv(ownerCli, ownerSpecFile, collaborationFixtureEnvironment(inputs.cloud, 'alice-create', marker.region, inputs.region));
              await convergeWith(ownerCli);
              const origin = webOriginFrom(inputs.ownerDataDir);
              await waitForWeb(origin, (status, body) => collaborationResponseProblem(status, body, 'alice-create'));
              aliceProofRecord = await readReleaseProof(origin, 'alice-create');
              await git(ownerDir, inputs.ownerDataDir, 'Alice', ['add', '.hypervibe']);
              await git(ownerDir, inputs.ownerDataDir, 'Alice', ['commit', '-m', 'Alice creates collaboration environment and publishes bindings']);
              await git(ownerDir, inputs.ownerDataDir, 'Alice', ['push', 'origin', 'HEAD']);
            },
            ownerPrepareStalePlan: async () => {
              // Alice edits an existing declared env var locally and saves a plan before Bob modifies the live environment.
              const spec = readSpecAt(ownerSpecFile);
              spec.environments[environmentName].envVars.CONFORMANCE_APP_REVISION = 'alice-stale';
              await setSpecEnv(ownerCli, ownerSpecFile, spec.environments[environmentName]);
              ownerStalePlan = await planWith(ownerCli);
              if (!changesOf(ownerStalePlan).length) throw new Error('Expected a non-empty stale candidate plan for owner.');
              // Restore owner's working tree to the published commit while retaining the saved stale plan in owner's DB.
              await git(ownerDir, inputs.ownerDataDir, 'Alice', ['checkout', '--', '.hypervibe/spec.json']);
            },
            teammateCloneAndAssertNoop: async () => {
              if (!existsSync(path.join(teammateDir, '.git'))) {
                const cloneTarget = inputs.gitTransport === 'local-bare' ? bareRemote : gitUrl;
                await git(inputs.fixtureDir, inputs.teammateDataDir, 'Bob', ['clone', '--quiet', cloneTarget, teammateDir]);
                if (sshShim) {
                  await git(teammateDir, inputs.teammateDataDir, 'Bob', ['config', 'core.sshCommand', sshShim]);
                  await git(teammateDir, inputs.teammateDataDir, 'Bob', ['remote', 'set-url', 'origin', gitUrl]);
                }
              }
              await teammateCli.ok(['spec'], { project: inputs.projectName, spec: {} });
              const noopPlan = await planWith(teammateCli);
              if (changesOf(noopPlan).length) {
                throw new Error('Teammate’s first plan from a fresh clone was not a noop.');
              }
            },
            teammateUpdateAndPublish: async () => {
              const dockerfile = path.join(teammateDir, 'Dockerfile');
              writeFileSync(dockerfile, readFileSync(dockerfile, 'utf8').replace('CONFORMANCE_RELEASE_ID=alice-create', 'CONFORMANCE_RELEASE_ID=bob-update'));
              await setSpecEnv(teammateCli, teammateSpecFile, collaborationFixtureEnvironment(inputs.cloud, 'bob-update', marker.region, inputs.region));
              await git(teammateDir, inputs.teammateDataDir, 'Bob', ['add', 'Dockerfile', '.hypervibe/spec.json']);
              await git(teammateDir, inputs.teammateDataDir, 'Bob', ['commit', '-m', 'Bob updates app release and spec']);
              await convergeWith(teammateCli);
              const origin = webOriginFrom(inputs.teammateDataDir);
              await waitForWeb(origin, (status, body) => collaborationResponseProblem(status, body, 'bob-update'));
              // Prove Bob's release served Bob's image while preserving Alice's exact PostgreSQL UUID.
              await readReleaseProof(origin, 'bob-update', aliceProofRecord);
              await git(teammateDir, inputs.teammateDataDir, 'Bob', ['add', '.hypervibe']);
              const status = await git(teammateDir, inputs.teammateDataDir, 'Bob', ['status', '--porcelain']);
              if (status) {
                await git(teammateDir, inputs.teammateDataDir, 'Bob', ['commit', '-m', 'Bob publishes updated bindings']);
              }
              await git(teammateDir, inputs.teammateDataDir, 'Bob', ['push', 'origin', 'HEAD']);
            },
            ownerAssertStalePlanRejected: async () => {
              if (!ownerStalePlan) throw new Error('Owner stale plan was not recorded.');
              const confirmActions = changesOf(ownerStalePlan)
                .filter((action) => action.billable || action.dataBearing || action.requiresConfirm)
                .map((action) => action.id);
              const reply = await ownerCli.raw(['apply'], { project: inputs.projectName, planId: ownerStalePlan.data.planId, confirmActions });
              const succeeded = reply.ok === true && Array.isArray(reply.data?.receipts)
                && reply.data.receipts.every((receipt: Json) => ['succeeded', 'success', 'skipped_noop'].includes(receipt.status));
              if (succeeded) throw new Error('Owner’s stale pre-teammate plan unexpectedly succeeded after teammate applied.');
            },
            ownerSyncAndAssertNoop: async () => {
              await git(ownerDir, inputs.ownerDataDir, 'Alice', ['pull', '--quiet', '--ff-only']);
              await ownerCli.ok(['spec'], { project: inputs.projectName, spec: {} });
              const syncedPlan = await planWith(ownerCli);
              if (changesOf(syncedPlan).length) {
                throw new Error('Owner’s plan after pulling teammate’s changes was not a noop.');
              }
            },
            tearDown: async (useOwnerFallback) => {
              const useTeammate = !useOwnerFallback && existsSync(teammateSpecFile) && Boolean(readSpecAt(teammateSpecFile).environments?.[environmentName]);
              const activeCli = useTeammate ? teammateCli : ownerCli;
              const activeSpec = useTeammate ? teammateSpecFile : ownerSpecFile;
              const activeDir = useTeammate ? teammateDir : ownerDir;
              const activeData = useTeammate ? inputs.teammateDataDir : inputs.ownerDataDir;
              const activeWho = useTeammate ? 'Bob' : 'Alice';
              if (!existsSync(activeSpec) || !readSpecAt(activeSpec).environments?.[environmentName]) return;
              for (let attempt = 0; attempt < 4 && Boolean(readSpecAt(activeSpec).environments?.[environmentName]); attempt++) {
                await applyWith(
                  activeCli,
                  await planWith(activeCli, { scope: 'teardown', ...(inputs.cloud === 'aws' ? { deleteFinalSnapshot: true } : {}) })
                );
              }
              if (readSpecAt(activeSpec).environments?.[environmentName]) {
                throw new Error(`Collaboration teardown of ${environmentName} did not finish within its bounded attempts.`);
              }
              await git(activeDir, activeData, activeWho, ['add', '.hypervibe']);
              if (await git(activeDir, activeData, activeWho, ['status', '--porcelain'])) {
                await git(activeDir, activeData, activeWho, ['commit', '-m', `${activeWho} removes collaboration environment`]);
                await git(activeDir, activeData, activeWho, ['push', 'origin', 'HEAD']);
              }
              if (useTeammate && existsSync(path.join(ownerDir, '.git'))) {
                await git(ownerDir, inputs.ownerDataDir, 'Alice', ['pull', '--quiet', '--ff-only']);
                await ownerCli.ok(['spec'], { project: inputs.projectName, spec: {} });
              }
              for (let wait = 0; wait < 30 && (await inventory()).filter((r) => !/^hv-state-[a-f0-9]{24}$/.test(r.id)).length; wait++) {
                await sleep(30_000);
              }
            },
          },
        });
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        ownerDb.close();
        SqliteAdapter.resetInstance();
        SecretStore.resetInstance();
        if (previousDataDir === undefined) delete process.env.HYPERVIBE_DATA_DIR;
        else process.env.HYPERVIBE_DATA_DIR = previousDataDir;
      }
    },
    4 * 60 * 60_000
  );
});
