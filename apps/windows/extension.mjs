import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function makeZip(cwd, name, entries) {
  if (process.platform === 'win32') execFileSync('tar.exe', ['-a', '-cf', name, ...entries], { cwd });
  else execFileSync('zip', ['-qr', name, ...entries], { cwd });
}

export function packageExtension(app) {
  const { version, license } = JSON.parse(readFileSync(join(app, 'server/package.json'), 'utf8'));
  const manifest = {
    manifest_version: '0.3', name: 'hypervibe', display_name: 'Hypervibe', version, license,
    author: { name: 'Hypervibe', url: 'https://github.com/davejohnson/hypervibe' },
    description: 'Check your app, plan hosting changes and deploy with approval. Setup adds no hosting charges. Services you approve later may cost money.',
    compatibility: { platforms: ['win32'] },
    server: {
      type: 'binary', entry_point: 'node.exe',
      mcp_config: {
        command: '${__dirname}/node.exe', args: ['${__dirname}/claude.mjs'],
        env: { HYPERVIBE_CLAUDE_FOLDER: '${user_config.folder}' },
      },
    },
    user_config: {
      folder: {
        type: 'directory', title: 'App folder (optional)', required: false, default: '',
        description: 'Leave blank to connect now. To work on an app, install Git for Windows and choose the top folder of a project you trust. Changing the tray project won’t switch Claude.',
      },
    },
  };
  // Package only distribution files, before the tray app or any user data
  // exists. Claude installs a private copy that survives moving the preview.
  writeFileSync(join(app, 'manifest.json'), JSON.stringify(manifest, null, 2));
  cpSync(join(import.meta.dirname, 'claude.mjs'), join(app, 'claude.mjs'));
  makeZip(app, 'extension.zip', ['manifest.json', 'claude.mjs', 'node.exe', 'Node-LICENSE', 'LICENSE', 'server']);
  renameSync(join(app, 'extension.zip'), join(app, 'Hypervibe.mcpb'));
  unlinkSync(join(app, 'manifest.json'));
  unlinkSync(join(app, 'claude.mjs'));
}
