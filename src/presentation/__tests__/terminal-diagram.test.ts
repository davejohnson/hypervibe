import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { projectSpecSchema, type ProjectSpec } from '../../domain/spec/spec.schema.js';
import type { PlanReport } from '../../domain/plan/plan-report.js';
import {
  buildEnvironmentDiagramModel,
  buildPlanDiagramModel,
  environmentDiagram,
  planDiagram,
  stripAnsi,
  type LiveEnvironmentOverlay,
} from '../terminal-diagram.js';
import { liveOverlayFromCommands } from '../terminal-diagram-live.js';
import { createTuiState, handleTuiKey, renderTuiFrame } from '../terminal-diagram-tui.js';
import { runCli } from '../../interfaces/cli/run.js';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';
import { commandError, commandSuccess } from '../../application/results.js';
import type { CommandRegistry } from '../../application/commands.js';

const sampleSpec = {
  version: 1,
  project: 'hlspropertycare',
  environments: {
    production: {
      hosting: { provider: 'railway' },
      domain: 'hlspropertycare.com',
      domainService: 'web',
      services: {
        web: { workloadKind: 'web', cpu: '1', memory: '512Mi' },
        worker: { workloadKind: 'worker', cpu: '0.5', memory: '512Mi' },
        cron: { workloadKind: 'cron', cronSchedule: '0 */9 * * *', startCommand: 'npm run sync' },
      },
      database: { placement: 'environment', automatedBackups: true },
      storage: {
        documents: { provider: 's3', type: 'bucket', injectInto: ['web', 'worker', 'cron'] },
        'hypervibe-backups': { provider: 's3', type: 'bucket', injectInto: [] },
      },
      envVars: { SECRET_API_KEY: 'super-secret-value' },
      email: { enabled: false },
    },
  },
} as unknown as ProjectSpec;

const sampleLive: LiveEnvironmentOverlay = {
  spend: '$24.50 (MTD)',
  services: {
    web: { status: 'Online', health: 'healthy', running: 2, desired: 2, httpStatus: 200, latencyMs: 42, cpuPct: 34, memoryPct: 61, rps: 18 },
    worker: { status: 'Online', health: 'healthy', activity: 'running', running: 1, desired: 1, cpuPct: 72, memoryPct: 48 },
    cron: { status: 'Last run ok', health: 'healthy', nextRun: 'Next in 9 hours' },
  },
  database: { status: 'Online', health: 'healthy', backupSummary: 'backup 2h ago' },
  storage: {
    documents: { sizeLabel: '638.0 MB' },
    'hypervibe-backups': { sizeLabel: 'empty' },
  },
  alarms: [
    { name: 'web-errors', state: 'ok' },
    { name: 'db-capacity', state: 'ok' },
  ],
};

const samplePlan: PlanReport = {
  planId: 'plan-123',
  project: 'hlspropertycare',
  environment: 'production',
  hostingProvider: 'cloudrun',
  siteHostname: 'hlspropertycare.com',
  scope: 'full',
  actions: [
    {
      id: 'db:postgres',
      type: 'noop',
      kind: 'database',
      name: 'postgres',
      provider: 'gcp',
      fields: [],
      dependsOn: [],
      billable: true,
      dataBearing: true,
      requiresConfirm: false,
      verified: true,
      addresses: [],
    },
    {
      id: 'bucket:documents',
      type: 'create',
      kind: 'storage',
      name: 'documents',
      provider: 'gcp',
      fields: ['bucket'],
      dependsOn: [],
      billable: true,
      dataBearing: true,
      requiresConfirm: false,
      verified: true,
      reason: 'Create Cloud Storage bucket for uploads.',
      addresses: [],
    },
    {
      id: 'svc:web',
      type: 'update',
      kind: 'service',
      name: 'web',
      provider: 'gcp',
      fields: ['memory'],
      fieldChanges: ['memory: 512Mi -> 1Gi'],
      dependsOn: ['db:postgres', 'bucket:documents'],
      billable: true,
      dataBearing: false,
      requiresConfirm: false,
      verified: true,
      addresses: [],
    },
    {
      id: 'svc:legacy',
      type: 'destroy',
      kind: 'service',
      name: 'legacy',
      provider: 'gcp',
      fields: [],
      dependsOn: [],
      billable: false,
      dataBearing: false,
      requiresConfirm: true,
      verified: true,
      reason: 'Removed from spec.',
      addresses: [],
    },
  ],
  blocked: [],
  warnings: ['Verify staging before applying production memory increase.'],
};

describe('terminal-diagram', () => {
  it('shows a queue worker as on-demand and keeps a live observation separate from its mode', () => {
    const spec = projectSpecSchema.parse({ version: 1, project: 'worker-modes', environments: { staging: {
      hosting: { provider: 'cloudrun' }, services: {
        queued: { workloadKind: 'worker', mode: 'on-demand' }, fixed: { workloadKind: 'worker' },
        paused: { workloadKind: 'worker', workerPaused: true },
        catchup: { workloadKind: 'cron', cronSchedule: '0 4 * * *', startCommand: 'npm run catchup', cronPaused: true },
      },
    } } });
    const diagram = (live?: LiveEnvironmentOverlay) => buildEnvironmentDiagramModel(spec, 'staging', spec.environments.staging!, live);
    const offline = diagram();
    expect(offline.nodes.find(n => n.id === 'service:queued')?.body[0]?.text).toBe('on-demand');
    expect(offline.nodes.find(n => n.id === 'service:fixed')?.body[0]?.text).toBe('always-on');
    expect(offline.nodes.find(n => n.id === 'service:paused')?.body[0]?.text).toBe('pause requested');
    const pausedCron = offline.nodes.find(n => n.id === 'service:catchup')!;
    expect(pausedCron.body[0]?.text).toBe('pause requested');
    expect(pausedCron.dashed).toBe(true);
    expect(pausedCron.details).toContain('Mode: pause requested');
    const current = diagram({ services: { queued: { activity: 'idle', status: 'Idle' } } });
    const worker = current.nodes.find(n => n.id === 'service:queued')!;
    expect(worker.body[0]?.text).toBe('Idle');
    expect(worker.details).toContain('Mode: on-demand worker');
  });

  it('renders layered swimlanes, live metrics, unlinked dashed storage, and never leaks secrets', () => {
    const out = environmentDiagram(sampleSpec, 'production', sampleSpec.environments.production!, {
      width: 90,
      live: sampleLive,
    });

    expect(out).toContain('hlspropertycare / production / Railway');
    expect(out).toContain('● 3 online');
    expect(out).toContain('✓ 2 alarms ok');
    expect(out).toContain('$24.50 (MTD)');
    expect(out).toContain('INGRESS');
    expect(out).toContain('COMPUTE');
    expect(out).toContain('STORAGE');
    expect(out).toContain('hlspropertycare.com');
    expect(out).toContain('HTTP 200 · 42ms');
    expect(out).toContain('CPU ██░░░░ 34%');
    expect(out).toContain('MEM ████░░ 61%');
    expect(out).toContain('638.0 MB');
    expect(out).toContain('hypervibe-backups');
    expect(out).toContain('unlinked');
    expect(out).toContain('╭┄'); // dashed border on unlinked bucket
    expect(out).toContain('← web, worker, cron');
    expect(out).not.toContain('super-secret-value');

    // Every line fits within requested width
    for (const line of out.split('\n')) {
      expect([...line].length).toBeLessThanOrEqual(90);
    }
  });

  it('shows Cloudflare Worker forwarding and paused maintenance state on retired Railway environments', () => {
    const migrationSpec = {
      version: 1,
      project: 'invoice-express',
      environments: {
        'railway-prod': {
          hosting: { provider: 'railway' },
          domain: 'invoice-express.com',
          domainProxy: true,
          domainTarget: { environment: 'gcp-prod', service: 'web' },
          maintenance: { enabled: true, mode: 'application', page: 'off' },
          deploy: { strategy: 'branch', autoDeploy: false },
          backups: { mode: 'disabled', reason: 'Migrated to GCP' },
          services: {
            web: { workloadKind: 'web' },
            worker: { workloadKind: 'worker' },
          },
          database: { placement: 'dedicated' },
          envVars: {},
          email: { enabled: false },
        },
        'gcp-prod': {
          hosting: { provider: 'cloudrun', region: 'us-central1' },
          edgeDomain: { hostname: 'invoice-express.com', service: 'web', fromEnvironment: 'railway-prod' },
          turnstile: {
            cloudflareAccountId: 'a'.repeat(32),
            allowedDomains: ['invoice-express.com'],
            mode: 'managed',
            siteKeySlot: 'TURNSTILE_SITE_KEY',
            secretKeySlot: 'TURNSTILE_SECRET_KEY',
          },
          services: {
            web: { workloadKind: 'web', cpu: '1', memory: '512Mi' },
          },
          database: { placement: 'dedicated', automatedBackups: true },
          envVars: {},
          email: { enabled: false },
        },
        'railway-staging': {
          hosting: { provider: 'railway' },
          domain: 'staging.invoice-express.com',
          domainProxy: true,
          maintenance: { enabled: true, mode: 'data', page: 'active' },
          services: { web: { workloadKind: 'web' } },
          database: { placement: 'dedicated' },
          envVars: {},
          email: { enabled: false },
        },
      },
    } as unknown as ProjectSpec;

    const railwayProd = environmentDiagram(migrationSpec, 'railway-prod', migrationSpec.environments['railway-prod']!, { width: 92 });
    expect(railwayProd).toContain('○ OFF · → gcp-prod');
    expect(railwayProd).toContain('OFF (maintenance) · traffic forwarded to gcp-prod / web');
    expect(railwayProd).toContain('CF WORKER');
    expect(railwayProd).toContain('Cloudflare Worker');
    expect(railwayProd).toContain('→ gcp-prod / web');
    expect(railwayProd).toContain('off (maintenance)');
    expect(railwayProd).toContain('available (app off)');
    expect(railwayProd).toContain('backups off');
    expect(railwayProd).toContain('auto-deploy off');
    expect(railwayProd).toContain('╭┄'); // paused services render dashed

    const gcpProd = environmentDiagram(migrationSpec, 'gcp-prod', migrationSpec.environments['gcp-prod']!, { width: 92 });
    expect(gcpProd).toContain('CF EDGE');
    expect(gcpProd).toContain('Cloudflare (railway-prod)');
    expect(gcpProd).toContain('→ web');
    expect(gcpProd).toContain('EXTERNAL');
    expect(gcpProd).toContain('turnstile');
    expect(gcpProd).toContain('CF BOT');
    expect(gcpProd).toContain('Cloudflare Turnstile');

    const railwayStaging = environmentDiagram(migrationSpec, 'railway-staging', migrationSpec.environments['railway-staging']!, { width: 92 });
    expect(railwayStaging).toContain('○ OFF (maintenance)');
    expect(railwayStaging).toContain('CF MAINT');
    expect(railwayStaging).toContain('Cloudflare maint page');
    expect(railwayStaging).toContain('off (maintenance)');

    // Color importance levels: paused envs stand out in bold/inverted yellow while preserving exact geometry
    const railwayColored = environmentDiagram(migrationSpec, 'railway-prod', migrationSpec.environments['railway-prod']!, { width: 92, color: true });
    expect(railwayColored).toContain('\x1b[1;30;43m○ OFF · → gcp-prod\x1b[0m');
    expect(railwayColored).toContain('\x1b[33m━');
    expect(stripAnsi(railwayColored)).toBe(railwayProd);

    // Critical live failure / destructive plan escalate to high-contrast red
    const failedLive = environmentDiagram(sampleSpec, 'production', sampleSpec.environments.production!, {
      width: 90,
      color: true,
      live: {
        services: { web: { status: 'Crashed', health: 'failed', activity: 'failed', running: 0, desired: 1 } },
      },
    });
    expect(failedLive).toContain('\x1b[1;37;41m✗ 1 failed\x1b[0m');
    expect(failedLive).toContain('\x1b[31m━');

    const destructivePlan = planDiagram(samplePlan, { width: 92, color: true });
    expect(destructivePlan).toContain('\x1b[1;37;41m-1 destroy\x1b[0m');
    expect(destructivePlan).toContain('\x1b[31m━');
  });

  it('produces identical geometry with ANSI color enabled vs disabled', () => {
    const plain = environmentDiagram(sampleSpec, 'production', sampleSpec.environments.production!, {
      width: 88,
      color: false,
      live: sampleLive,
    });
    const colored = environmentDiagram(sampleSpec, 'production', sampleSpec.environments.production!, {
      width: 88,
      color: true,
      live: sampleLive,
    });
    expect(colored).toContain('\x1b[');
    expect(stripAnsi(colored)).toBe(plain);
  });

  it('stacks cleanly for narrow terminals without overflowing width', () => {
    const narrow = environmentDiagram(sampleSpec, 'production', sampleSpec.environments.production!, {
      width: 54,
      live: sampleLive,
    });
    expect(narrow).toContain('INGRESS');
    expect(narrow).toContain('COMPUTE');
    expect(narrow).toContain('STORAGE');
    for (const line of narrow.split('\n')) {
      expect([...line].length).toBeLessThanOrEqual(54);
    }
  });

  it('renders saved plan diffs with semantic badges, dependencies, and changes-only filter', () => {
    const full = planDiagram(samplePlan, { width: 92 });
    expect(full).toContain('hlspropertycare / production / Google Cloud');
    expect(full).toContain('+1 create');
    expect(full).toContain('~1 update');
    expect(full).toContain('-1 destroy');
    expect(full).toContain('·1 unchanged');
    expect(full).toContain('service web');
    expect(full).toContain('UPDATE');
    expect(full).toContain('storage documents');
    expect(full).toContain('CREATE');
    expect(full).toContain('service legacy');
    expect(full).toContain('DESTROY');
    expect(full).toContain('database postgres');
    expect(full).toContain('UNCHANGED');
    expect(full).toContain('← needs database postgres,');
    expect(full).toContain('storage documents');
    expect(full).toContain('▲ Verify staging before applying production memory increase.');

    const changesOnly = planDiagram(samplePlan, { width: 92, hideUnchanged: true });
    expect(changesOnly).not.toContain('UNCHANGED');
    expect(changesOnly).toContain('service web');
    expect(changesOnly).toContain('storage documents');
  });

  it('maps hv_status and hv_health envelopes into a LiveEnvironmentOverlay honestly', () => {
    const status = commandSuccess({
      environment: 'production',
      workloads: [
        { service: 'web', kind: 'web', presence: 'present', deployment: 'running', activity: 'running', running: 2, desired: 2 },
        { service: 'worker', kind: 'worker', presence: 'present', deployment: 'failed', activity: 'failed', running: 0, desired: 1, reason: 'OOMKilled' },
      ],
      database: { status: 'available' },
      nativeBackups: { database: { enabled: true } },
      alarms: { state: 'ok', readings: [{ name: 'worker-errors', state: 'firing', since: '2026-12-05T10:00:00Z' }] },
      spend: { state: 'reported', total: 19.25, currency: 'USD', period: 'MTD' },
    }, { warnings: ['Worker restart count elevated.'] });
    const health = commandSuccess({
      service: 'web',
      check: { ok: true, status: 200, latencyMs: 55, url: 'https://hlspropertycare.com/health' },
      deploymentHealth: {
        state: 'failed',
        environments: [{
          environment: 'production',
          provider: 'aws',
          state: 'failed',
          services: [
            { service: 'web', state: 'healthy', status: 'running', runtime: { activity: 'running', running: 2, desired: 2 } },
            { service: 'worker', state: 'failed', status: 'failed', runtime: { activity: 'failed', running: 0, desired: 1 }, reason: 'OOMKilled' },
          ],
        }],
      },
    });

    const overlay = liveOverlayFromCommands('production', status, health);
    expect(overlay.spend).toBe('$19.25 (MTD)');
    expect(overlay.services?.web).toMatchObject({ health: 'healthy', httpStatus: 200, latencyMs: 55, running: 2, desired: 2 });
    expect(overlay.services?.worker).toMatchObject({ health: 'failed', activity: 'failed', reason: 'OOMKilled' });
    expect(overlay.database).toMatchObject({ status: 'available', health: 'healthy', backupSummary: 'native backups ok' });
    expect(overlay.alarms).toEqual([{ name: 'worker-errors', state: 'firing', since: '2026-12-05T10:00:00Z' }]);
    expect(overlay.warnings).toContain('Worker restart count elevated.');

    const blocked = liveOverlayFromCommands('production', commandError('MISSING_CONNECTION', 'Connect AWS first.'), undefined);
    expect(blocked.services).toBeUndefined();
    expect(blocked.warnings).toContain('Status unavailable: Connect AWS first.');
  });

  it('navigates cards, highlights focus, switches envs, toggles unchanged, and quits in TUI state', () => {
    const envDoc = {
      id: 'production',
      label: 'production',
      model: buildEnvironmentDiagramModel(sampleSpec, 'production', sampleSpec.environments.production!, sampleLive),
    };
    const planDoc = {
      id: 'plan-123',
      label: 'plan',
      model: buildPlanDiagramModel(samplePlan),
    };

    let state = createTuiState([envDoc, planDoc]);
    expect(state.selectedNodeId).toBe('ingress:0:hlspropertycare.com');

    // Jump down from INGRESS to COMPUTE
    state = handleTuiKey(state, '\x1b[B').state;
    expect(state.selectedNodeId).toBe('service:web');

    // Move right to worker
    state = handleTuiKey(state, '\x1b[C').state;
    expect(state.selectedNodeId).toBe('service:worker');

    // Render frame and verify inspector + tabs + selection marker
    const frame = renderTuiFrame(state, { width: 90, height: 40, color: false, canRefresh: true });
    expect(frame).toContain('INSPECTOR · worker (WORKER)');
    expect(frame).toContain('Outgoing → postgres, documents');
    expect(frame).toContain('r refresh');

    // Switch to plan document and toggle unchanged filter
    state = handleTuiKey(state, ']').state;
    expect(state.docIndex).toBe(1);
    expect(state.hideUnchanged).toBe(false);
    state = handleTuiKey(state, 'u').state;
    expect(state.hideUnchanged).toBe(true);

    // Refresh and quit effects
    expect(handleTuiKey(state, 'r').effect).toBe('refresh');
    expect(handleTuiKey(state, 'q').effect).toBe('quit');
    expect(handleTuiKey(state, '\x1b').effect).toBe('quit');
  });

  it('supports --live, --width, and rejects invalid flag combinations in CLI diagram command', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hv-diagram-live-'));
    try {
      vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
      mkdirSync(path.join(root, '.git'));
      mkdirSync(path.join(root, '.hypervibe'));
      const validCliSpec = {
        version: 1,
        project: 'hlspropertycare',
        environments: {
          production: {
            hosting: { provider: 'cloudrun' },
            domain: 'hlspropertycare.com',
            services: {
              web: { workloadKind: 'web' },
            },
            database: { placement: 'dedicated' },
            storage: {
              documents: { provider: 'gcs', type: 'bucket', region: 'us-central1', injectInto: ['web'] },
            },
          },
        },
      };
      writeFileSync(path.join(root, '.hypervibe/spec.json'), JSON.stringify(validCliSpec));

      let out = '';
      let err = '';
      const io = {
        writeOut: (t: string) => { out += t; },
        writeErr: (t: string) => { err += t; },
        readStdin: async () => '',
        confirm: async () => false,
        stdinIsTTY: false,
      };

      const registry = {
        execute: vi.fn(async (id: string) => {
          if (id === 'hv_status') {
            return commandSuccess({
              environment: 'production',
              workloads: [{ service: 'web', kind: 'web', presence: 'present', deployment: 'running', activity: 'running', running: 1, desired: 1 }],
              spend: { state: 'reported', total: 12, currency: 'USD', period: 'MTD' },
            });
          }
          return commandSuccess({
            service: 'web',
            check: { ok: true, status: 200, latencyMs: 31 },
          });
        }),
      } as unknown as CommandRegistry;

      const code = await runWithWorkspaceDirectories([root], () =>
        runCli(['diagram', '--env', 'production', '--live', '--width', '90'], { io, registry, initialize: false }));
      expect(code, err).toBe(0);
      expect(out).toContain('Live architecture');
      expect(out).toContain('HTTP 200 · 31ms');
      expect(out).toContain('$12.00 (MTD)');
      expect(registry.execute).toHaveBeenCalledWith('hv_status', { project: 'hlspropertycare', env: 'production' });
      expect(registry.execute).toHaveBeenCalledWith('hv_health', { project: 'hlspropertycare', env: 'production' });

      // Invalid combinations
      err = '';
      expect(await runCli(['diagram', '--plan', 'abc', '--live'], { io })).toBe(2);
      expect(err).toContain('Cannot combine --live with --plan');

      err = '';
      expect(await runWithWorkspaceDirectories([root], () => runCli(['diagram', '--tui'], { io }))).toBe(1);
      expect(err).toContain('requires a TTY');
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
