import { projectExecutorRequired, requiresProjectExecutor } from '../domain/plan/project-service-removal-authority.js';
import { withOwnerSession } from './owner-vault-access.js';
import { withOwnerOperation } from './owner-workspace.js';
import { appCheckouts, behindMessage, checkoutFreshness } from '../lib/checkout-freshness.js';
import { currentWorkspaceDirectories } from '../lib/workspace-context.js';
import { withCommandReview } from './command-review.js';
import { z } from 'zod';
import './providers.js';
import type { CommandContext } from './context.js';
import {
  commandError,
  commandErrorFromUnknown,
  redactCommandEnvelope,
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
import { registerHvAppstoreTools } from '../tools/hv-appstore.tools.js';
import { registerHvDevxTools } from '../tools/hv-devx.tools.js';
import { registerHvCloudTools } from '../tools/hv-cloud.tools.js';
import { registerHvCloudConnectionsTools } from '../tools/hv-cloud-connections.tools.js';
import { registerHvCloudSecretsTools } from '../tools/hv-cloud-secrets.tools.js';
import { registerCloudRequestCommands } from './cloud-requests.js';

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
    ) => Promise<CommandEnvelope> | CommandEnvelope
  ): unknown;
}

// Access metadata (including MCP readOnlyHint) applies to the entire command.
// hv_runs can write local HTML reports.
// hv_secrets is write-capable because collect/rotate change secrets; inventory
// and ages remain read-only operations within that mixed command.
const READ_ONLY_COMMANDS = new Set([
  'hv_status',
  'hv_inspect',
  'hv_logs',
  'hv_health',
  'hv_ci_status',
  'hv_appstore_status',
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

type CommandInput = Record<string, unknown>;
const always = (): boolean => true;
/**
 * The commands that read the app's setup from its checkout and then plan or change something, each with the calls of
 * it that do. Every such call refuses, before doing anything, a checkout that is behind its upstream branch. Calls
 * that only read are left out by their rule; commands not listed do not depend on the checkout's files.
 */
const CHECKOUT_GUARDED: Record<string, (input: CommandInput) => boolean> = {
  // hv_plan saves a plan run for every scope, so every scope is held to this.
  hv_plan: always,
  hv_apply: always,
  hv_deploy: always,
  hv_launch: always,
  hv_destroy: always,
  hv_import: always,
  hv_ci_trigger: always,
  hv_appstore_submit: always,
  // Comparing two existing databases reads only. inspectSource is not exempt: it still saves a setup (issue 882).
  hv_migrate: (input) => input.verifyOnly !== true && input.retirementStatus !== true,
  hv_rollback: (input) => input.action !== 'preview',
  // Reading the setup stays possible; saving one does not.
  hv_spec: (input) => input.spec !== undefined,
  hv_secrets: (input) => input.action === 'collect' || input.action === 'rotate',
};

async function checkoutGuard(name: string, input: unknown): Promise<{ refusal?: CommandEnvelope; warning?: string }> {
  const values = (input ?? {}) as CommandInput;
  if (!CHECKOUT_GUARDED[name]?.(values)) return {};
  // Every checkout the command could read this app from, not merely the first directory of the session.
  const checkouts = appCheckouts(typeof values.project === 'string' ? values.project : undefined);
  const unchecked: string[] = [];
  for (const root of checkouts) {
    const freshness = await checkoutFreshness(root);
    if (freshness.state === 'behind') {
      return { refusal: commandError('VALIDATION', behindMessage(freshness, checkouts.length > 1 || (currentWorkspaceDirectories()?.length ?? 1) > 1 ? root : undefined), {
        hint: 'Hypervibe reads the app\'s setup from files in this checkout; an older checkout describes an older app. Nothing was read, planned or changed.' }) };
    }
    if (freshness.state === 'unchecked') unchecked.push(freshness.reason);
  }
  // Not knowing is said, never passed off as up to date.
  return unchecked.length ? { warning: `Hypervibe could not confirm this checkout is up to date: ${unchecked.join('; ')}.` } : {};
}

export function cliPathForCommand(id: string): string[] {
  const segments = id.replace(/^hv_/, '').split('_');
  return segments.length === 1 || ROOT_COMMANDS.has(segments.join('_'))
    ? [segments.join('-')]
    : segments;
}

export class CommandRegistry implements CommandRegistrar {
  private readonly definitions = new Map<string, CommandDefinition>();
  constructor(private readonly context?: CommandContext) {}

  register<Args extends CommandInputShape>(
    name: string,
    description: string,
    inputShape: Args,
    handler: (
      args: z.infer<z.ZodObject<Args>>
    ) => Promise<CommandEnvelope> | CommandEnvelope
  ): void {
    if (this.definitions.has(name)) {
      throw new Error(`Duplicate Hypervibe command: ${name}`);
    }

    // Command inputs are contracts, not bags of best-effort options. Zod
    // objects strip unknown keys by default, which made misspelled JSON/MCP
    // arguments disappear before a handler could report them. Keep the
    // canonical application boundary strict so every adapter rejects typos.
    const inputSchema = z.object(inputShape).strict();
    this.definitions.set(name, {
      id: name,
      cliPath: cliPathForCommand(name),
      description,
      inputShape,
      inputSchema,
      // Anything not proven read-only is classified as write so future
      // interfaces cannot accidentally grant mutation through a loose policy.
      access: READ_ONLY_COMMANDS.has(name) ? 'read' : 'write',
      execute: async (input) => {
        const checkout = await checkoutGuard(name, input);
        if (checkout.refusal) return checkout.refusal;
        const result = addConfirmationMetadata(
          name,
          inputShape,
          redactCommandEnvelope(await handler(input as z.infer<z.ZodObject<Args>>))
        );
        return checkout.warning ? { ...result, warnings: [...(result.warnings ?? []), checkout.warning] } : result;
      },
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
      // Do this before resolving the checkout: normal commands must not import changed desired intent or apply an executor-only plan.
      const planId = parsed.data.planId;
      if (this.context && typeof planId === 'string' && requiresProjectExecutor(this.context.repos.runs.findById(planId)?.plan)) {
        return commandError('VALIDATION', projectExecutorRequired);
      }
      const execute = async () => withCommandReview(id, parsed.data, await definition.execute(parsed.data));
      const context = this.context;
      return context ? await withOwnerSession(() => withOwnerOperation(context, id, parsed.data, definition.access === 'read', execute)) : await execute();
    } catch (error) {
      return commandErrorFromUnknown(error);
    }
  }
}

export function createCommandRegistry(ctx: CommandContext): CommandRegistry {
  const registry = new CommandRegistry(ctx);

  registerCoreTools(registry, ctx);
  registerLifecycleTools(registry, ctx);
  registerConnectionsTools(registry, ctx);
  registerHvDeployTools(registry, ctx);
  registerHvLaunchTools(registry, ctx);
  registerHvMigrateTools(registry, ctx);
  registerHvObservabilityTools(registry, ctx);
  registerHvDbTools(registry, ctx);
  registerHvSecretsTools(registry, ctx);
  registerHvCiTools(registry, ctx);
  registerHvAppstoreTools(registry, ctx);
  registerHvDevxTools(registry, ctx);
  registerHvCloudTools(registry, ctx);
  registerHvCloudSecretsTools(registry, ctx);
  registerHvCloudConnectionsTools(registry, ctx);
  registerCloudRequestCommands(registry, ctx);

  return registry;
}
