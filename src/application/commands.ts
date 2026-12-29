import { withProjectLogin } from './project-login.js';
import { readOnlyScope } from '../lib/operator-login.js';
import { withEnvironmentNames } from './named-command.js';
import { checkoutPreview } from '../lib/workspace-context.js';
import { withProductionCheckout } from './production-checkout.js';
import { withCommandReview } from './command-review.js';
import { compactOperation, compactOperations } from './compact-operation.js';
import { withCloudLogin, type CloudLoginReader } from './cloud-login.js';
import { z } from 'zod';
import './providers.js';
import type { CommandContext } from './context.js';
import {
  commandError,
  commandErrorFromUnknown,
  redactCommandEnvelope,
  wrapCommandHandler,
  type CommandEnvelope,
} from './results.js';
import { registerCoreTools } from '../tools/core.tools.js';
import { registerLifecycleTools } from '../tools/lifecycle.tools.js';
import { registerConnectionsTools } from '../tools/connections.tools.js';
import { registerHvDeployTools } from '../tools/hv-deploy.tools.js';
import { registerHvLaunchTools } from '../tools/hv-launch.tools.js';
import { registerHvMigrateTools } from '../tools/hv-migrate.tools.js';
import { registerHvObservabilityTools } from '../tools/hv-observability.tools.js';
import { registerHvDbTools } from '../tools/hv-db.tools.js';
import { registerHvSecretsTools } from '../tools/hv-secrets.tools.js';
import { registerHvCiTools } from '../tools/hv-ci.tools.js';
import { registerHvDevxTools } from '../tools/hv-devx.tools.js';
import { registerHvCloudTools } from '../tools/hv-cloud.tools.js';
import { registerHvCloudConnectionsTools } from '../tools/hv-cloud-connections.tools.js';
import { registerHvCloudSecretsTools } from '../tools/hv-cloud-secrets.tools.js';
import { registerBackupFile } from './backup-file.js';
import { registerCloudRequestCommands } from './cloud-requests.js';
import { ensurePluginActive, getPluginCommand, getPluginCommands } from '../plugin/registry.js';
import { createPluginCommandContext } from '../plugin/runtime-context.js';

/** Commands use the classic public schema API for CLI parsing and guidance. */
export type CommandInputShape = Record<string, z.ZodType>;

export type CommandAccess = 'read' | 'write';

export interface CommandDefinition {
  /** Stable command identity. MCP exposes this value unchanged. */
  id: string;
  /** Human-oriented CLI path, for example ["spec"]. */
  cliPath: string[];
  description: string;
  inputShape: CommandInputShape;
  inputSchema: z.ZodObject<CommandInputShape>;
  access: CommandAccess;
  execute(input: Record<string, unknown>): Promise<CommandEnvelope>;
}

function confirmationFieldForCommand(
  id: string,
  inputShape: CommandInputShape
): string | undefined {
  if (id === 'hv_spec' && inputShape.confirmNativeDeploy) {
    return 'confirmNativeDeploy';
  }
  if (id === 'hv_db_query' && inputShape.allowMutations) {
    return 'allowMutations';
  }
  if (inputShape.confirm) {
    return 'confirm';
  }
  return undefined;
}

function addConfirmationMetadata(
  id: string,
  inputShape: CommandInputShape,
  result: CommandEnvelope
): CommandEnvelope {
  if (result.ok || result.error?.code !== 'CONFIRM_REQUIRED' || result.confirmation) {
    return result;
  }
  const field = confirmationFieldForCommand(id, inputShape);
  if (!field) {
    return result;
  }
  return {
    ...result,
    confirmation: {
      message: result.error.message,
      retryInput: { [field]: true },
    },
  };
}

export interface CommandRegistrar {
  register<Args extends CommandInputShape>(
    name: string,
    description: string,
    inputShape: Args,
    handler: (
      args: z.infer<z.ZodObject<Args>>
    ) => Promise<CommandEnvelope> | CommandEnvelope,
    options?: { access?: CommandAccess }
  ): unknown;
}

// Access metadata (including MCP readOnlyHint) applies to the entire command.
// hv_runs can write local HTML reports.
// hv_secrets can collect outside keys as well as read secret inventory.
const READ_ONLY_COMMANDS = new Set([
  'hv_review_wait',
  'hv_status',
  'hv_inspect',
  'hv_logs',
  'hv_health',
  'hv_ci_status',
]);

const ROOT_COMMANDS = new Set([
  'apply',
  'deploy',
  'destroy',
  'health',
  'import',
  'inspect',
  'logs',
  'plan',
  'rollback',
  'runs',
  'status',
]);

export function cliPathForCommand(id: string): string[] {
  const segments = id.replace(/^hv_/, '').split('_');
  return segments.length === 1 || ROOT_COMMANDS.has(segments.join('_'))
    ? [segments.join('-')]
    : segments;
}

export class CommandRegistry implements CommandRegistrar {
  private readonly definitions = new Map<string, CommandDefinition>();
  /** The interfaces a person uses pass readCloudLogin; registries built to run a command internally do not. */
  constructor(private readonly context?: CommandContext, private readonly readCloudLogin?: CloudLoginReader) {}

  register<Args extends CommandInputShape>(
    name: string,
    description: string,
    inputShape: Args,
    handler: (
      args: z.infer<z.ZodObject<Args>>
    ) => Promise<CommandEnvelope> | CommandEnvelope,
    options?: { access?: CommandAccess }
  ): void {
    if (this.definitions.has(name)) {
      throw new Error(`Duplicate Hypervibe command: ${name}`);
    }

    // Command inputs are contracts, not bags of best-effort options. Zod
    // objects strip unknown keys by default, which made misspelled JSON/MCP
    // arguments disappear before a handler could report them. Keep the
    // canonical application boundary strict so every adapter rejects typos.
    const publicShape = compactOperations.has(name) ? {
      ...inputShape, compact: z.boolean().optional().describe('Skip access history and successful provider details. Keep changes, costs, warnings and approvals.'),
    } : inputShape;
    const inputSchema = z.object(publicShape).strict();
    const runHandler = async (input: Record<string, unknown>) => addConfirmationMetadata(
      name, inputShape, redactCommandEnvelope(await handler(input as z.infer<z.ZodObject<Args>>))
    );
    const execute = (input: Record<string, unknown>) => name === 'hv_plan'
      ? checkoutPreview.run(true, () => runHandler(input)) : runHandler(input);
    const context = this.context;
    const access: CommandAccess = options?.access ?? (READ_ONLY_COMMANDS.has(name) ? 'read' : 'write');
    this.definitions.set(name, {
      id: name,
      cliPath: cliPathForCommand(name),
      description,
      inputShape: publicShape,
      inputSchema,
      // Anything not proven read-only is classified as write so future
      // interfaces cannot accidentally grant mutation through a loose policy.
      access,
      // Waiting only reads the local review. The usual command wrapper can renew a GitHub sign-in.
      execute: context && name !== 'hv_review_wait'
        ? wrapCommandHandler(input => withEnvironmentNames(context, name, input, scoped => withProductionCheckout(context, name, scoped, () => execute(scoped))))
        : execute,
    });
  }

  list(): CommandDefinition[] {
    return Array.from(this.definitions.values());
  }

  get(id: string): CommandDefinition | undefined {
    return this.definitions.get(id);
  }

  findByCliPath(path: string[]): CommandDefinition | undefined {
    return this.list().find((definition) => (
      definition.cliPath.length === path.length
      && definition.cliPath.every((segment, index) => segment === path[index])
    ));
  }

  async execute(id: string, input: unknown): Promise<CommandEnvelope> {
    const definition = this.get(id);
    if (!definition) {
      return commandError('NOT_FOUND', `Unknown Hypervibe command "${id}".`);
    }

    const parsed = definition.inputSchema.safeParse(input);
    if (!parsed.success) {
      return commandError('VALIDATION', `Invalid input for ${id}.`, {
        details: parsed.error.flatten(),
        hint: `Run "hypervibe ${definition.cliPath.join(' ')} --help" to inspect its input fields.`,
      });
    }

    try {
      // Presentation options must never enter a saved plan, fingerprint or retry.
      const args = parsed.data;
      const compact = compactOperations.has(id) && args.compact === true;
      if (compactOperations.has(id)) delete args.compact;
      const run = async () => {
        const reviewed = await withCommandReview(id, args, await definition.execute(args));
        const envelope = compact ? compactOperation(reviewed, args.project) : reviewed;
        return this.readCloudLogin ? withCloudLogin(envelope, this.readCloudLogin) : envelope;
      };
      const scoped = () => this.context ? withProjectLogin(this.context, args, run) : run();
      return await (definition.access === 'read' ? readOnlyScope.run(true, scoped) : scoped());
    } catch (error) {
      return commandErrorFromUnknown(error);
    }
  }
}

export function createCommandRegistry(ctx: CommandContext, readCloudLogin?: CloudLoginReader): CommandRegistry {
  const registry = new CommandRegistry(ctx, readCloudLogin);

  registerCoreTools(registry, ctx);
  registerLifecycleTools(registry, ctx);
  registerConnectionsTools(registry, ctx);
  registerHvDeployTools(registry, ctx);
  registerHvLaunchTools(registry, ctx);
  registerHvMigrateTools(registry, ctx);
  registerHvObservabilityTools(registry, ctx);
  registerHvDbTools(registry, ctx);
  registerBackupFile(registry, ctx);
  registerHvSecretsTools(registry, ctx);
  registerHvCiTools(registry, ctx);
  registerHvDevxTools(registry, ctx);
  registerHvCloudTools(registry, ctx);
  registerHvCloudSecretsTools(registry, ctx);
  registerHvCloudConnectionsTools(registry, ctx);
  registerCloudRequestCommands(registry, ctx);

  for (const entry of getPluginCommands()) {
    if (registry.get(entry.command.name)) continue;
    registry.register(
      entry.command.name,
      entry.command.description,
      entry.command.inputShape,
      (args) => {
        if (!ensurePluginActive(entry.pluginName)) {
          return commandError(
            'UNSUPPORTED',
            `Command "${entry.command.name}" is unavailable because plugin "${entry.pluginName}" is no longer loaded.`
          );
        }
        const current = getPluginCommand(entry.command.name);
        if (!current || current.pluginName !== entry.pluginName || current.command !== entry.command) {
          return commandError(
            'UNSUPPORTED',
            `Command "${entry.command.name}" is unavailable because plugin "${entry.pluginName}" is no longer loaded.`
          );
        }
        return current.command.execute(
          createPluginCommandContext(ctx, current.allowedProviders, { allowAppStoreSubmit: current.allowAppStoreSubmit }),
          args
        );
      },
      { access: entry.command.access }
    );
  }

  return registry;
}
