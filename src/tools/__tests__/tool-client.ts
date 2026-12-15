import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { parseToolEnvelope } from './tool-result.js';

export function setupToolDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'hypervibe-tools-'));
  SqliteAdapter.resetInstance();
  SqliteAdapter.getInstance(join(dir, 'test.db')).migrate();
  return () => {
    SqliteAdapter.resetInstance();
    rmSync(dir, { recursive: true, force: true });
  };
}

export async function connectToolClient(server: McpServer, name: string) {
  const client = new Client({ name, version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const rawCall = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  return {
    client,
    rawCall,
    async call(name: string, args?: Record<string, unknown>) {
      return parseToolEnvelope(await rawCall(name, args)) as Record<string, any>;
    },
    async names() {
      return (await client.listTools()).tools.map(tool => tool.name);
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}
