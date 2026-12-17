import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type {
  CommandDefinition,
  CommandInputShape,
  CommandRegistrar,
} from '../../application/commands.js';
import { CommandRegistry } from '../../application/commands.js';
import { commandError, type CommandEnvelope } from '../../application/results.js';
import { findRepoRoot } from '../../domain/spec/repo-spec-file.js';
import { formatCommandResult } from '../../application/presentation.js';
import { fileURLToPath } from 'node:url';
import { runWithWorkspaceDirectories } from '../../lib/workspace-context.js';

export interface McpToolResponse {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

export function toMcpToolResponse(
  envelope: CommandEnvelope,
  commandId = 'unknown'
): McpToolResponse {
  return {
    content: [{ type: 'text', text: formatCommandResult(commandId, envelope) }],
    structuredContent: envelope as unknown as Record<string, unknown>,
    ...(envelope.ok ? {} : { isError: true }),
  };
}

function registerDefinition(
  server: McpServer,
  registry: CommandRegistry,
  definition: CommandDefinition,
  extensionFolder?: string | null
): void {
  server.registerTool(
    definition.id,
    {
      description: definition.description,
      // The SDK validates before invoking our callback. Preserve unknown keys
      // at that transport boundary so the canonical strict command runner can
      // return the same structured VALIDATION envelope as the CLI instead of
      // silently stripping a misspelled option.
      inputSchema: definition.inputSchema.passthrough(),
      annotations: {
        readOnlyHint: definition.access === 'read',
      },
    },
    async (args) => {
      const capabilities = server.server.getClientCapabilities();
      let workspaceDirectories: string[] | undefined;
      if (extensionFolder !== undefined) {
        // Recheck the pick on every call. If a checkout disappears, Git
        // discovery could otherwise walk up to an unrelated parent project.
        const discovery = definition.id === 'hv_inspect' && Object.keys(args).length === 0;
        if (!discovery && findRepoRoot(extensionFolder ?? process.cwd()) !== extensionFolder) {
          const message = extensionFolder
            ? 'In Claude’s Hypervibe extension, choose the top folder of a Git project or clear the folder to connect without a project.'
            : 'Choose an app folder in Claude’s Hypervibe extension. The folder containing Claude is not your selected project.';
          return toMcpToolResponse(commandError('VALIDATION', message), definition.id);
        }
        // An empty selection excludes the legacy single-project fallback.
        workspaceDirectories = extensionFolder ? [extensionFolder] : [];
      } else if (capabilities?.roots) {
        try {
          const { roots } = await server.server.listRoots();
          workspaceDirectories = roots.flatMap((root) => {
            try {
              const url = new URL(root.uri);
              return url.protocol === 'file:' ? [fileURLToPath(url)] : [];
            } catch {
              return [];
            }
          });
        } catch {
          workspaceDirectories = [];
        }
      }
      const execute = () => registry.execute(definition.id, args);
      const envelope = workspaceDirectories === undefined
        ? await execute()
        : await runWithWorkspaceDirectories(workspaceDirectories, execute);
      return toMcpToolResponse(envelope, definition.id);
    }
  );
}

export function registerCommandRegistry(
  server: McpServer,
  registry: CommandRegistry,
  extensionFolder?: string | null
): void {
  for (const definition of registry.list()) {
    registerDefinition(server, registry, definition, extensionFolder);
  }
}

/**
 * Compatibility adapter for focused tests that register one command group.
 * Production server construction uses registerCommandRegistry instead.
 */
export function createMcpCommandRegistrar(server: McpServer): CommandRegistrar {
  return {
    register<Args extends CommandInputShape>(
      name: string,
      description: string,
      inputShape: Args,
      handler: (
        args: z.infer<z.ZodObject<Args>>
      ) => Promise<CommandEnvelope> | CommandEnvelope
    ): void {
      const registry = new CommandRegistry();
      registry.register(name, description, inputShape, handler);
      registerDefinition(server, registry, registry.get(name)!);
    },
  };
}
