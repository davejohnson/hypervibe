import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

function releaseJobs() {
  return parse(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')).jobs;
}

describe('public release configuration', () => {
  it('configures the same optional desktop client before validating and building both distributions', () => {
    const jobs = releaseJobs();
    for (const [job, build] of [['validate-package', 'npm run release:check'], ['publish-package', 'npm publish --access public --provenance'], ['build-macos', './scripts/build-macos-installer.sh'], ['build-windows', 'node apps/windows/build.mjs']]) {
      const steps = jobs[job].steps as { run?: string; env?: Record<string, string> }[];
      const index = steps.findIndex(step => step.run === 'node scripts/configure-google-desktop-client.mjs');
      expect(index).toBeGreaterThanOrEqual(0);
      expect(steps[index].env).toEqual({ HYPERVIBE_GOOGLE_DESKTOP_REGISTRATION: '${{ secrets.HYPERVIBE_GOOGLE_DESKTOP_REGISTRATION }}' });
      expect(steps.findIndex(step => step.run === build)).toBeGreaterThan(index);
    }
  });

  it('accepts an empty desktop registration and rejects other credentials without copying or logging them', () => {
    const directory = mkdtempSync(join(tmpdir(), 'hypervibe-desktop-registration-'));
    const folder = join(directory, 'src/adapters/providers/gcp');
    const asset = join(folder, 'google-desktop-client.json');
    mkdirSync(folder, { recursive: true });
    const run = (input: string) => spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/configure-google-desktop-client.mjs', import.meta.url))], {
      cwd: directory, encoding: 'utf8', env: { HYPERVIBE_GOOGLE_DESKTOP_REGISTRATION: input },
    });
    const marker = 'private-credential-must-stay-out';
    const desktop = { client_id: '12345-test.apps.googleusercontent.com', client_secret: 'GOCSPX-' + 'x'.repeat(28),
      auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token', redirect_uris: ['http://localhost'] };
    try {
      expect(run(JSON.stringify({ installed: { ...desktop, project_id: marker } })).status).toBe(0);
      expect(JSON.parse(readFileSync(asset, 'utf8'))).toEqual({ clientId: desktop.client_id, clientSecret: desktop.client_secret });
      expect(run('').status).toBe(0);
      const empty = readFileSync(asset, 'utf8');
      expect(JSON.parse(empty)).toEqual({ clientId: '' });
      for (const input of [marker, { type: 'service_account', private_key: marker }, { type: 'authorized_user', refresh_token: marker },
        { web: desktop }, { installed: desktop, private_key: marker }, { installed: { ...desktop, refresh_token: marker } },
        { installed: { ...desktop, redirect_uris: ['https://example.com/callback'] } },
        { installed: { ...desktop, token_uri: 'https://example.com/token' } }, { installed: { ...desktop, client_secret: marker } }]) {
        const result = run(typeof input === 'string' ? input : JSON.stringify(input));
        expect(result.status).not.toBe(0);
        expect(result.stderr + result.stdout).not.toContain(marker);
        expect(readFileSync(asset, 'utf8')).toBe(empty);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('leaves the full test suite to the release workflow, which must pass before anything is published', () => {
    const metadata = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const script = readFileSync(new URL('../../scripts/release.mjs', import.meta.url), 'utf8');
    expect(metadata.scripts['release:precheck']).toBe('npm audit --audit-level=high && npm run typecheck && npm run build && npm run prepublish-check');
    expect(script).toContain("run('npm', ['run', 'release:precheck']);");
    expect(script).not.toContain("'release:check'");
    const jobs = releaseJobs();
    expect(jobs['validate-package'].steps).toContainEqual(expect.objectContaining({ run: 'npm run release:check' }));
    expect(metadata.scripts['release:check']).toContain('npm test');
    expect(jobs['publish-package'].needs).toContain('validate-package');
    expect(jobs['publish-package'].if).toContain("needs['validate-package'].result == 'success'");
  });

  it.each([0, 29])('requires the high-severity dependency audit before release checks; audit exit=%s', (auditExit) => {
    const directory = mkdtempSync(join(tmpdir(), 'hypervibe-release-audit-'));
    try {
      const npm = join(directory, 'npm');
      const calls = join(directory, 'calls');
      writeFileSync(npm, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RELEASE_TEST_CALLS"\nif [ "$1" = "audit" ]; then exit "$RELEASE_TEST_AUDIT_EXIT"; fi\n');
      chmodSync(npm, 0o755);
      const metadata = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
      const result = spawnSync('/bin/sh', ['-c', metadata.scripts['release:check']], {
        encoding: 'utf8',
        env: {
          PATH: directory,
          RELEASE_TEST_CALLS: calls,
          RELEASE_TEST_AUDIT_EXIT: String(auditExit),
        },
      });

      expect(result.status).toBe(auditExit);
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(auditExit === 0
        ? ['audit --audit-level=high', 'test', 'run typecheck', 'run build', 'run prepublish-check']
        : ['audit --audit-level=high']);
      expect(releaseJobs()['validate-package'].steps).toContainEqual(expect.objectContaining({
        run: 'npm run release:check',
      }));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('publishes the scoped package publicly through the npm registry', () => {
    const packageMetadata = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    ) as {
      name?: string;
      publishConfig?: {
        access?: string;
        registry?: string;
      };
    };

    expect(packageMetadata.name).toBe('@hypervibe/hypervibe');
    expect(packageMetadata.publishConfig).toEqual({
      access: 'public',
      registry: 'https://registry.npmjs.org',
    });
  });

  it('publishes the side-effect-free hosted inspection boundary', () => {
    const packageMetadata = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    ) as {
      exports?: Record<string, unknown>;
    };

    expect(packageMetadata.exports).toMatchObject({
      './hosted': {
        types: './dist/hosted.d.ts',
        import: './dist/hosted.js',
      },
      './*': './*',
    });
  });

  it('publishes tagged releases publicly with provenance', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/release.yml', import.meta.url),
      'utf8'
    );
    const releaseScript = readFileSync(
      new URL('../../scripts/release.mjs', import.meta.url),
      'utf8'
    );

    expect(workflow).toContain('registry-url: https://registry.npmjs.org');
    expect(workflow).toContain('scope: "@hypervibe"');
    expect(workflow).toContain('id-token: write');
    expect(workflow).toContain('npm publish --access public --provenance');
    expect(workflow).not.toContain('NODE_AUTH_TOKEN');
    expect(workflow).not.toContain('secrets.NPM_TOKEN');
    expect(workflow).not.toContain('npm.pkg.github.com');
    expect(workflow).not.toContain('--access restricted');
    expect(releaseScript).toContain("const releaseWorkflow = 'release.yml';");
  });

  it('supports an explicit npm-only release without starting macOS publication', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/release.yml', import.meta.url),
      'utf8'
    );
    const releaseScript = readFileSync(
      new URL('../../scripts/release.mjs', import.meta.url),
      'utf8'
    );

    expect(releaseScript).toContain("'--npm-only'");
    expect(releaseScript).toContain("`Release-Mode: ${releaseMode}`");
    expect(workflow).toContain('git cat-file tag "$GITHUB_REF_NAME"');
    expect(workflow).toContain("grep -Fxq 'Release-Mode: npm-only'");
    expect(workflow).toContain(
      "if: ${{ needs['release-mode'].outputs.npm_only != 'true' }}"
    );
    expect(workflow).toContain("needs['release-mode'].outputs.npm_only != 'true'");
    expect(workflow).toContain("needs['build-macos'].result == 'skipped' && needs['build-windows'].result == 'skipped' &&");
    expect(workflow).toContain("needs['release-mode'].outputs.npm_only == 'true'");
  });

  it.each([false, true])('requires validation and every installer in the matching build mode before npm publication; npm-only=%s', npmOnly => {
    const job = releaseJobs()['publish-package'];
    // Execute this workflow's boolean GitHub expression against both release
    // modes. The expression uses only needs, always(), &&, || and equality.
    const expression = job.if.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
    const admission = new Function('needs', 'always', `return (${expression});`);
    const needs = {
      'release-mode': { result: 'success', outputs: { npm_only: String(npmOnly) } },
      'validate-package': { result: 'success' },
      'build-macos': { result: npmOnly ? 'skipped' : 'success' },
      'build-windows': { result: npmOnly ? 'skipped' : 'success', outputs: { installer: 'false' } },
      'sign-windows': { result: 'skipped' },
    };
    expect(admission(needs, () => true)).toBe(true);
    if (!npmOnly) {
      const signed = { ...needs, 'build-windows': { result: 'success', outputs: { installer: 'true' } } };
      expect(admission({ ...signed, 'sign-windows': { result: 'success' } }, () => true)).toBe(true);
      for (const result of ['failure', 'skipped', 'cancelled']) {
        expect(admission({ ...signed, 'sign-windows': { result } }, () => true)).toBe(false);
      }
      expect(admission({ ...needs, 'build-windows': { result: 'success', outputs: {} } }, () => true)).toBe(false);
    }
    expect(admission({ ...needs, 'validate-package': { result: 'failure' } }, () => true)).toBe(false);
    if (!npmOnly) expect(admission({ ...needs, 'build-macos': { result: 'skipped' } }, () => true)).toBe(false);
    // Nothing is published when the Windows preview did not build.
    if (!npmOnly) expect(admission({ ...needs, 'build-windows': { result: 'failure' } }, () => true)).toBe(false);
    expect(admission({ ...needs, 'build-windows': { result: npmOnly ? 'success' : 'skipped' } }, () => true)).toBe(false);
  });

  it('queues release tags together so two runs cannot replace the same Windows update feed out of order', () => {
    const workflow = parse(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8'));
    expect(workflow.concurrency).toEqual({ group: 'hypervibe-release', 'cancel-in-progress': false, queue: 'max' });
  });

  it('keeps Store packaging manual, read-only and separate from public release downloads', () => {
    const workflow = parse(readFileSync(new URL('../../.github/workflows/windows-store.yml', import.meta.url), 'utf8'));
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const job = workflow.jobs.package;
    expect(job.permissions).toBeUndefined();
    const uploads = job.steps.filter((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(uploads).toHaveLength(1);
    expect(uploads[0].with.path).toBe('build/windows/store/*.msix');
    expect(uploads[0].with.name).not.toMatch(/^Hypervibe-/);
  });

  it('preserves existing Windows update subscriptions and rejects incomplete or misdirected signing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'windows-release-'));
    const release = join(directory, 'previous.json');
    const script = fileURLToPath(new URL('../../apps/windows/installer/distribution.mjs', import.meta.url));
    const id = '52787a54-ed91-4fcb-ae34-fb06ef8b0e42';
    const config = {
      endpoint: 'https://eus.codesigning.azure.net/', account: 'example', profile: 'test',
      publisher: 'CN=Example & Co', clientId: id, tenantId: id, subscriptionId: id,
    };
    const run = (settings: string, tag = 'v0.10.0') => spawnSync(process.execPath, [script, release], {
      encoding: 'utf8', env: { ...process.env, WINDOWS_SIGNING: settings, GITHUB_REF_NAME: tag },
    });
    try {
      writeFileSync(release, JSON.stringify({ tagName: 'v0.9.0', assets: [{ name: 'windows.zip' }] }));
      expect(run('').stdout.trim()).toBe('installer=false');
      expect(run(JSON.stringify(config)).stdout.trim()).toBe('installer=true');
      expect(run(JSON.stringify({ ...config, profile: '' })).status).not.toBe(0);
      expect(run(JSON.stringify({ ...config, endpoint: 'https://eus.codesigning.azure.net.example.com/' })).status).not.toBe(0);
      writeFileSync(release, JSON.stringify({ tagName: 'v0.9.0', assets: [{ name: 'Hypervibe.appinstaller' }] }));
      expect(run('').status).not.toBe(0);
      expect(run(JSON.stringify(config), 'v0.9.0').status).not.toBe(0);
      expect(run(JSON.stringify(config), 'v0.8.10').status).not.toBe(0);
      expect(run(JSON.stringify(config)).stdout.trim()).toBe('updating=true\ninstaller=true');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not declare or bind a long-lived npm publishing token', () => {
    const spec = JSON.parse(
      readFileSync(new URL('../../.hypervibe/spec.json', import.meta.url), 'utf8')
    ) as {
      secrets?: Record<string, unknown>;
    };
    let bindings: {
      environments?: {
        repository?: {
          platformBindings?: {
            github?: {
              delegatedActionsBindings?: Array<{ name?: string }>;
            };
          };
        };
      };
    } = {};
    try {
      bindings = JSON.parse(
        readFileSync(new URL('../../.hypervibe/bindings.json', import.meta.url), 'utf8')
      );
    } catch (error) {
      // Hypervibe removes this optional export when no public bindings remain.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    expect(spec.secrets?.NPM_TOKEN).toBeUndefined();
    expect(
      bindings.environments?.repository?.platformBindings?.github?.delegatedActionsBindings ?? []
    ).not.toContainEqual(expect.objectContaining({ name: 'NPM_TOKEN' }));
  });

  it('requires signed and notarized macOS release artifacts', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/release.yml', import.meta.url),
      'utf8'
    );
    const installer = readFileSync(
      new URL('../../scripts/build-macos-installer.sh', import.meta.url),
      'utf8'
    );
    const nodeEntitlements = readFileSync(
      new URL('../../apps/macos/Distribution/BundledNode.entitlements', import.meta.url),
      'utf8'
    );

    for (const secret of [
      'MACOS_CERTIFICATE_P12_BASE64',
      'MACOS_CERTIFICATE_PASSWORD',
      'APP_STORE_CONNECT_KEY_ID',
      'APP_STORE_CONNECT_ISSUER_ID',
      'APP_STORE_CONNECT_PRIVATE_KEY',
    ]) {
      expect(workflow).toContain(`secrets.${secret}`);
    }
    expect(workflow).toContain('./scripts/configure-macos-release-signing.sh');
    expect(installer).toContain('REPOSITORY_NODE_VERSION="$(tr -d');
    expect(installer).toContain("ACTIVE_NODE_VERSION=\"$(node -p 'process.versions.node')\"");
    expect(installer).toContain('SHASUMS256.txt');
    expect(installer).not.toMatch(/NODE_VERSION="\$\{NODE_VERSION:-\d/);
    expect(installer).not.toContain('22.17.1');
    expect(installer).toContain('--entitlements "$NODE_ENTITLEMENTS"');
    expect(installer).toContain('scripts/smoke-macos-mcp.mjs');
    expect(nodeEntitlements).toMatch(
      /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/
    );
    expect(nodeEntitlements).not.toContain('allow-unsigned-executable-memory');
    expect(nodeEntitlements).not.toContain('disable-library-validation');
    expect(nodeEntitlements).not.toContain('disable-executable-page-protection');
    expect(installer).toContain('xcrun stapler validate "$DMG"');
    expect(installer).toContain('spctl --assess --type open');
  });

  it('fails closed before touching a keychain when signing inputs are missing', () => {
    const script = new URL('../../scripts/configure-macos-release-signing.sh', import.meta.url);
    const result = spawnSync('/bin/bash', [script.pathname], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Missing required macOS release signing input(s)');
    expect(result.stderr).toContain('MACOS_CERTIFICATE_P12_BASE64');
    expect(result.stderr).toContain('APP_STORE_CONNECT_PRIVATE_KEY');
  });
});
