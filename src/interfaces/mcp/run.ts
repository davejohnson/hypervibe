import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { initializeDatabase } from '../../adapters/db/sqlite.adapter.js';
import { loadConfiguredPlugins } from '../../plugin/loader.js';
import { latestPublishedVersion } from './running-build.js';
import { createServer } from '../../server.js';

export async function runMcpServer(extensionFolder?: string | null): Promise<void> {
  initializeDatabase();
  await loadConfiguredPlugins();
  const server = createServer({ latestVersion: latestPublishedVersion }, extensionFolder);
  await server.connect(new StdioServerTransport());
  // MCP reserves stdout for protocol messages.
  console.error('Hypervibe MCP server running on stdio');
}
