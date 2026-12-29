import {
  getPluginInventory,
  installPlugin,
  loadConfiguredPlugins,
  removePlugin,
} from '../../plugin/loader.js';
import { redactSensitiveString } from '../../utils/redact-sensitive-string.js';
import type { CliIo } from './io.js';

const HELP = `Usage: hypervibe plugin <list|add|remove> [args] [--json]

Manage optional Hypervibe plugins without adding integrations to core.
Plugins execute in-process with your local user permissions; install only trusted plugins.

Commands:
  hypervibe plugin list
  hypervibe plugin add <npm-package-or-local-path>
  hypervibe plugin remove <plugin-name>

Examples:
  hypervibe plugin add @hypervibe/plugin-testmail
  hypervibe plugin add ./plugins/testmail
  hypervibe plugin list
  hypervibe plugin remove @hypervibe/plugin-testmail
`;

export async function runPluginCli(
  argv: string[],
  io: CliIo,
  options: { dataDir?: string; cwd?: string } = {}
): Promise<number> {
  const json = argv.includes('--json');
  const args = argv.filter((arg) => arg !== '--json');
  const subcommand = args[0];

  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    io.writeOut(HELP);
    return 0;
  }

  try {
    if (subcommand === 'list') {
      await loadConfiguredPlugins({ ...(options.dataDir ? { dataDir: options.dataDir } : {}) });
      const plugins = getPluginInventory(options.dataDir);
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, plugins }, null, 2)}\n`);
        return 0;
      }
      if (plugins.length === 0) {
        io.writeOut('No Hypervibe plugins installed. Add one with: hypervibe plugin add <package-or-path>\n');
        return 0;
      }
      for (const plugin of plugins) {
        const capabilities = [
          ...(plugin.providers?.length ? [`providers: ${plugin.providers.join(', ')}`] : []),
          ...(plugin.logSources?.length ? [`logs: ${plugin.logSources.join(', ')}`] : []),
          ...(plugin.serviceExtensions?.length ? [`extensions: ${plugin.serviceExtensions.join(', ')}`] : []),
          ...(plugin.commands?.length ? [`commands: ${plugin.commands.join(', ')}`] : []),
        ].join('; ');
        const state = plugin.error ? `ERROR (${plugin.error})` : plugin.loaded ? `v${plugin.version}` : 'disabled';
        io.writeOut(`${plugin.name} (${state})${capabilities ? ` — ${capabilities}` : ''}\n`);
      }
      return 0;
    }

    if (subcommand === 'add') {
      const specifier = args[1];
      if (!specifier) {
        io.writeErr('Usage: hypervibe plugin add <npm-package-or-local-path>\n');
        return 2;
      }
      const installed = await installPlugin(specifier, options);
      const summary = {
        name: installed.name,
        version: installed.plugin.version,
        description: installed.plugin.description,
        source: installed.source,
        providers: (installed.plugin.providers ?? []).map((p) => p.name),
        logSources: (installed.plugin.logSources ?? []).map((s) => s.name),
        serviceExtensions: (installed.plugin.serviceExtensions ?? []).map((e) => e.name),
        commands: (installed.plugin.commands ?? []).map((c) => c.name),
      };
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, plugin: summary, mcpRestartRequired: true }, null, 2)}\n`);
      } else {
        io.writeOut(`Installed plugin ${summary.name} v${summary.version}.\n`);
        if (summary.providers.length) io.writeOut(`  Providers: ${summary.providers.join(', ')}\n`);
        if (summary.logSources.length) io.writeOut(`  hv_logs sources: ${summary.logSources.join(', ')}\n`);
        if (summary.serviceExtensions.length) io.writeOut(`  Service extensions: ${summary.serviceExtensions.join(', ')}\n`);
        if (summary.commands.length) io.writeOut(`  Commands: ${summary.commands.join(', ')}\n`);
        io.writeOut('Restart any running MCP server or client session so it loads the new plugin tools.\n');
      }
      return 0;
    }

    if (subcommand === 'remove' || subcommand === 'rm') {
      const name = args[1];
      if (!name) {
        io.writeErr('Usage: hypervibe plugin remove <plugin-name>\n');
        return 2;
      }
      const result = await removePlugin(name, options);
      if (!result.removed) {
        const message = `Plugin "${name}" is not installed.`;
        if (json) io.writeOut(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
        else io.writeErr(`${message}\n`);
        return 1;
      }
      if (json) io.writeOut(`${JSON.stringify({ ok: true, removed: name, mcpRestartRecommended: true }, null, 2)}\n`);
      else io.writeOut(`Removed plugin ${name}. Running MCP servers revoke its commands immediately; restart your MCP client to refresh its tool list.\n`);
      return 0;
    }

    io.writeErr(`Unknown plugin subcommand "${subcommand}".\n\n${HELP}`);
    return 2;
  } catch (error) {
    const message = redactSensitiveString(error instanceof Error ? error.message : String(error));
    if (json) io.writeOut(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    else io.writeErr(`Hypervibe plugin error: ${message}\n`);
    return 1;
  }
}
