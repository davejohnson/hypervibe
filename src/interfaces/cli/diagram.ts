import { initializeDatabase } from '../../adapters/db/sqlite.adapter.js';
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';
import { createCommandRegistry, type CommandRegistry } from '../../application/commands.js';
import { createCommandContext, type CommandContext } from '../../application/context.js';
import { readEnvironmentMetrics } from '../../application/environment-metrics.js';
import type { EnvironmentMetricsReport } from '../../domain/services/runtime-metrics.js';
import { environmentKey, environmentName } from '../../domain/spec/environment-names.js';
import { readRepoSpecFile } from '../../domain/spec/repo-spec-file.js';
import type { EnvironmentSpec, ProjectSpec } from '../../domain/spec/spec.schema.js';
import {
  buildEnvironmentDiagramModel,
  buildPlanDiagramModel,
  renderDiagram,
  type LiveEnvironmentOverlay,
} from '../../presentation/terminal-diagram.js';
import { liveOverlayFromCommands } from '../../presentation/terminal-diagram-live.js';
import { runDiagramTui, type TuiDocument } from '../../presentation/terminal-diagram-tui.js';
import type { CliIo } from './io.js';

const usage = 'Usage: hypervibe diagram [--env <environment> | --plan <saved-plan-id>] [--live] [--tui] [--changes-only] [--color | --no-color] [--width <cols>]\n';

export interface RunDiagramOptions {
  registry?: CommandRegistry;
  initialize?: boolean;
  readMetrics?: (projectName: string, spec: ProjectSpec, envKey: string) => Promise<EnvironmentMetricsReport>;
}

interface ParsedDiagramArgs {
  help: boolean;
  env?: string;
  plan?: string;
  live: boolean;
  tui: boolean;
  changesOnly: boolean;
  color?: boolean;
  width?: number;
}

function parseDiagramArgs(args: string[]): ParsedDiagramArgs | { error: string } {
  const parsed: ParsedDiagramArgs = {
    help: false,
    live: false,
    tui: false,
    changesOnly: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      return parsed;
    }
    if (arg === '--live') {
      parsed.live = true;
      continue;
    }
    if (arg === '--tui' || arg === '-i' || arg === '--interactive') {
      parsed.tui = true;
      continue;
    }
    if (arg === '--changes-only') {
      parsed.changesOnly = true;
      continue;
    }
    if (arg === '--color') {
      parsed.color = true;
      continue;
    }
    if (arg === '--no-color') {
      parsed.color = false;
      continue;
    }
    if (arg === '--env' || arg === '--plan' || arg === '--width') {
      const next = args[++i];
      if (!next || next.startsWith('--')) return { error: usage };
      if (arg === '--env') {
        if (parsed.env !== undefined) return { error: usage };
        parsed.env = next;
      } else if (arg === '--plan') {
        if (parsed.plan !== undefined) return { error: usage };
        parsed.plan = next;
      } else {
        const width = Number(next);
        if (!Number.isInteger(width) || width < 40 || width > 240) {
          return { error: 'Width must be an integer between 40 and 240.\n' + usage };
        }
        parsed.width = width;
      }
      continue;
    }
    return { error: usage };
  }
  if (parsed.env && parsed.plan) return { error: usage };
  if (parsed.live && parsed.plan) return { error: 'Cannot combine --live with --plan.\n' + usage };
  return parsed;
}

function resolveColor(explicit: boolean | undefined, io: CliIo): boolean {
  if (explicit !== undefined) return explicit;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  return Boolean(io.stdoutIsTTY);
}

async function fetchLiveOverlay(
  registry: CommandRegistry,
  projectName: string,
  spec: ProjectSpec,
  envKey: string,
  metricsReader?: (projectName: string, spec: ProjectSpec, envKey: string) => Promise<EnvironmentMetricsReport>,
): Promise<LiveEnvironmentOverlay> {
  const [statusEnvelope, healthEnvelope, metricsReport] = await Promise.all([
    registry.execute('hv_status', { project: projectName, env: envKey }),
    registry.execute('hv_health', { project: projectName, env: envKey }),
    metricsReader ? metricsReader(projectName, spec, envKey).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  return liveOverlayFromCommands(envKey, statusEnvelope, healthEnvelope, metricsReport);
}

export async function runDiagram(
  args: string[],
  io: CliIo,
  options: RunDiagramOptions = {},
): Promise<number> {
  const parsed = parseDiagramArgs(args);
  if ('error' in parsed) {
    io.writeErr(parsed.error);
    return 2;
  }
  if (parsed.help) {
    io.writeOut(
      usage
      + 'Draw an app architecture or a saved plan in the terminal.\n'
      + '  --env <name>     Focus one environment from .hypervibe/spec.json\n'
      + '  --plan <id>      Draw a saved plan diff and dependencies\n'
      + '  --live           Overlay live status, health, alarms, backups and spend\n'
      + '  --tui, -i        Open the interactive terminal architecture explorer\n'
      + '  --changes-only   Hide unchanged resources in a saved plan\n'
      + '  --color/--no-color  Force ANSI styling on or off\n'
      + '  --width <cols>   Set diagram width (40-240)\n',
    );
    return 0;
  }

  const color = resolveColor(parsed.color, io);
  const width = parsed.width ?? io.columns ?? 88;

  try {
    if (parsed.plan) {
      const report = new LocalReviewCatalog().get(parsed.plan)?.report;
      if (!report) {
        io.writeErr('No resource map is available for that saved plan.\n');
        return 1;
      }
      const model = buildPlanDiagramModel(report);
      if (parsed.tui) {
        if (!io.stdinIsTTY || !io.stdoutIsTTY) {
          io.writeErr('Interactive --tui mode requires a TTY terminal.\n');
          return 1;
        }
        return await runDiagramTui({
          documents: [{ id: parsed.plan, label: report.environment ?? report.scope, model }],
          color,
          hideUnchanged: parsed.changesOnly,
          writeOut: io.writeOut,
        });
      }
      io.writeOut(renderDiagram(model, { color, width, hideUnchanged: parsed.changesOnly }) + '\n');
      return 0;
    }

    const spec = readRepoSpecFile()?.spec;
    if (!spec) {
      io.writeErr('Run this command in a checkout with .hypervibe/spec.json.\n');
      return 1;
    }
    const key = parsed.env && environmentKey(spec.environmentNames, parsed.env);
    const environments = Object.entries(spec.environments).filter(([name]) => !key || name === key);
    if (!environments.length) {
      io.writeErr(
        key
          ? 'That environment is not in the project settings. Run hypervibe diagram to see the environments.\n'
          : 'This project has no declared environments.\n',
      );
      return 1;
    }

    let registry: CommandRegistry | undefined;
    let ctx: CommandContext | undefined;
    let metricsReader = options.readMetrics;
    if (parsed.live) {
      if (!options.registry && options.initialize !== false) {
        initializeDatabase();
      }
      if (!options.registry) {
        ctx = createCommandContext();
        registry = createCommandRegistry(ctx);
      } else {
        registry = options.registry;
      }
      if (!metricsReader && ctx) {
        const activeCtx = ctx;
        metricsReader = (projectName, projectSpec, envKey) => readEnvironmentMetrics(activeCtx, projectName, projectSpec, envKey);
      }
    }

    const buildDoc = async (envKey: string, envSpec: EnvironmentSpec): Promise<TuiDocument> => {
      let live: LiveEnvironmentOverlay | undefined;
      if (registry) {
        try {
          live = await fetchLiveOverlay(registry, spec.project, spec, envKey, metricsReader);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          live = { warnings: [`Live status read failed: ${message}`] };
        }
      }
      const baseLabel = environmentName(spec.environmentNames, envKey);
      return {
        id: envKey,
        label: envSpec.maintenance?.enabled ? `${baseLabel} (off)` : baseLabel,
        model: buildEnvironmentDiagramModel(spec, envKey, envSpec, live),
      };
    };

    const docs = await Promise.all(environments.map(([name, envSpec]) => buildDoc(name, envSpec)));

    if (parsed.tui) {
      if (!io.stdinIsTTY || !io.stdoutIsTTY) {
        io.writeErr('Interactive --tui mode requires a TTY terminal.\n');
        return 1;
      }
      const envByKey = new Map<string, EnvironmentSpec>(environments);
      return await runDiagramTui({
        documents: docs,
        color,
        onRefresh: registry
          ? async (currentDoc) => {
            const envSpec = envByKey.get(currentDoc.id);
            if (!envSpec) return undefined;
            return buildDoc(currentDoc.id, envSpec);
          }
          : undefined,
        writeOut: io.writeOut,
      });
    }

    io.writeOut(docs.map(doc => renderDiagram(doc.model, { color, width })).join('\n\n') + '\n');
    return 0;
  } catch {
    io.writeErr(
      parsed.plan
        ? 'The saved plan could not be read.\n'
        : 'Check that .hypervibe/spec.json is readable and contains valid project settings.\n',
    );
    return 1;
  }
}
