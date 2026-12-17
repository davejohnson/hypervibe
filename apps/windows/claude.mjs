import { isAbsolute, resolve } from 'node:path';
import { runMcpServer } from './server/dist/interfaces/mcp/run.js';
import { redactSensitiveString } from './server/dist/utils/redact-sensitive-string.js';

// The tray can switch projects while Claude is running. Only Claude's own
// folder picker selects this server's default project.
try {
  const folder = process.env.HYPERVIBE_CLAUDE_FOLDER;
  delete process.env.HYPERVIBE_CLAUDE_FOLDER;
  if (folder && !isAbsolute(folder)) {
    throw new Error('Choose the app folder again in Claude’s Hypervibe extension.');
  }
  process.chdir(folder || import.meta.dirname);
  await runMcpServer(folder ? resolve(folder) : null);
} catch (error) {
  console.error(error instanceof Error ? redactSensitiveString(error.message) : 'Unable to start Hypervibe.');
  process.exit(1);
}
