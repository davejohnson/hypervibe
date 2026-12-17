import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Exercise the installed extension in isolation, including its own copy of
// the runtime. Only cross-builds substitute the host executable and add-ons.
export async function checkExtension(extension, home) {
  const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));
  const config = manifest.server.mcp_config;
  assert.equal(manifest.server.type, 'binary');
  assert.equal(config.command, '${__dirname}/node.exe');
  assert.equal(manifest.server.entry_point, 'node.exe');
  assert.equal(config.env.HYPERVIBE_CLAUDE_FOLDER, '${user_config.folder}');
  assert.equal(manifest.user_config.folder.default, '');
  const binary = join(extension, 'node.exe');
  assert(statSync(binary).isFile());
  const command = process.platform === 'win32' ? binary : process.execPath;
  const args = config.args.map(arg => arg.replace('${__dirname}', extension));
  const project = join(home, 'Sample app');
  execFileSync('git', ['init', '-q', project]);
  const sample = JSON.parse(readFileSync(new URL('../macos/Tests/HypervibeCompanionCoreTests/Fixtures/current-core-refresh.json', import.meta.url), 'utf8'));
  mkdirSync(join(project, '.hypervibe'));
  writeFileSync(join(project, '.hypervibe/spec.json'), JSON.stringify(sample.spec.data.spec));
  const env = { HOME: home, USERPROFILE: home, HYPERVIBE_DATA_DIR: join(home, 'data') };
  const nested = join(project, '.hypervibe');
  for (const folder of [manifest.user_config.folder.default, project, nested]) {
    const client = new Client({ name: 'extension-check', version: '1.0.0' });
    try {
      await client.connect(new StdioClientTransport({
        command, args, cwd: home, stderr: 'pipe',
        // A first connection doesn't need Git, npm or a system Node on PATH.
        env: { ...env, ...(!folder && { PATH: '' }), HYPERVIBE_CLAUDE_FOLDER: folder },
      }));
      assert.equal(client.getServerVersion()?.version, manifest.version);
      const result = await client.callTool({ name: 'hv_spec', arguments: {} });
      if (folder === nested) {
        assert.equal(result.structuredContent?.error?.code, 'VALIDATION');
        assert.match(result.structuredContent.error.message, /choose the top folder/);
        continue;
      }
      const discovery = await client.callTool({ name: 'hv_inspect', arguments: {} });
      assert.equal(discovery.structuredContent?.ok, true);
      if (folder) assert.equal(result.structuredContent?.data?.project?.name, 'companion-refresh');
      else assert.equal(result.structuredContent?.error?.code, 'NOT_FOUND');
    } finally {
      await client.close();
    }
  }
}
