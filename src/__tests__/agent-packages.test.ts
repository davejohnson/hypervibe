import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const directories: string[] = [];
afterEach(() => { directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })); });

describe('released agent packages', () => {
  it('redirects only the exact www hostname with the original path and query', async () => {
    const asset = new URL('../../skills/hypervibe/assets/www-redirect.mjs', import.meta.url);
    const { wwwRedirect } = await import(asset.href);
    const redirect = wwwRedirect('example.com', { cloudFrontOrigin: 'site.aws.example.net' });
    const server = createServer((req, res) => redirect(req, res, () => res.end('site')));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      const check = (host: string, path: string) => new Promise((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port: address.port, path, headers: { host, 'x-forwarded-host': 'www.example.com' } }, res => {
          res.resume();
          resolve([res.statusCode, res.headers.location]);
        });
        req.on('error', reject);
        req.end();
      });
      expect(await check('WWW.Example.com:443', '/orders/42?x=a%2Fb&x=y')).toEqual([308, 'https://example.com/orders/42?x=a%2Fb&x=y']);
      expect(await check('site.aws.example.net', '/account')).toEqual([308, 'https://example.com/account']);
      expect(await check('www.example.com', '//other.example/a')).toEqual([308, 'https://example.com//other.example/a']);
      for (const host of ['example.com', 'www.example.com.other.net', 'staging.example.com']) {
        expect(await check(host, '/')).toEqual([200, undefined]);
      }
    } finally { server.close(); }
  });

  it('builds version-matched Codex and Claude plugins from the canonical skill', () => {
    const output = mkdtempSync(path.join(tmpdir(), 'hypervibe-agent-packages-'));
    directories.push(output);
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/build-agent-packages.mjs'), '--output', output], {
      encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const metadata = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const sourceSkill = readFileSync(path.join(root, 'skills/hypervibe/SKILL.md'), 'utf8');
    for (const client of ['codex', 'claude']) {
      const plugin = path.join(output, client);
      const manifest = JSON.parse(readFileSync(path.join(plugin, client === 'codex' ? 'plugin.json' : '.claude-plugin/plugin.json'), 'utf8'));
      expect(manifest).toMatchObject({ name: 'hypervibe', version: metadata.version });
      expect(readFileSync(path.join(plugin, 'skills/hypervibe/SKILL.md'), 'utf8')).toBe(sourceSkill);
      expect(readFileSync(path.join(plugin, 'skills/hypervibe/assets/www-redirect.mjs'), 'utf8'))
        .toBe(readFileSync(path.join(root, 'skills/hypervibe/assets/www-redirect.mjs'), 'utf8'));
      expect(readFileSync(path.join(plugin, 'skills/hypervibe-architecture/SKILL.md'), 'utf8'))
        .toBe(readFileSync(path.join(root, 'skills/hypervibe-architecture/SKILL.md'), 'utf8'));
      const mcp = JSON.parse(readFileSync(path.join(plugin, client === 'codex' ? 'mcp.json' : '.mcp.json'), 'utf8'));
      expect(mcp.mcpServers.hypervibe).toMatchObject({ type: 'stdio', command: 'node' });
      expect(mcp.mcpServers.hypervibe.args).toEqual([
        `${client === 'codex' ? '${PLUGIN_ROOT}' : '${CLAUDE_PLUGIN_ROOT}'}/launch-mcp.cjs`,
      ]);
      if (process.platform !== 'win32') {
        const bin = path.join(output, 'bin');
        mkdirSync(bin, { recursive: true });
        writeFileSync(path.join(bin, 'npx'), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\nprocess.exitCode = 7;\n`, { mode: 0o700 });
        const launched = spawnSync(process.execPath, [path.join(plugin, 'launch-mcp.cjs')], {
          cwd: output, encoding: 'utf8', env: { ...process.env, PATH: bin }, timeout: 10_000,
        });
        expect(launched.status, launched.stderr).toBe(7);
        expect(JSON.parse(launched.stdout)).toEqual({ args: ['-y', `@hypervibe/hypervibe@${metadata.version}`, 'mcp'], cwd: realpathSync(output) });
      }
    }
  });
});
