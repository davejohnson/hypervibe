import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommandRegistry } from '../../../application/commands.js';
import { commandError, commandSuccess } from '../../../application/results.js';
import { SqliteAdapter } from '../../../adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../../adapters/secrets/secret-store.js';
import { toMcpToolResponse } from '../../mcp/adapter.js';
import { runWithWorkspaceDirectories } from '../../../lib/workspace-context.js';
import { runCli } from '../run.js';
import type { CliIo } from '../io.js';

function makeIo(options: { tty?: boolean; confirm?: boolean; stdin?: string } = {}) {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    writeOut(text) {
      stdout += text;
    },
    writeErr(text) {
      stderr += text;
    },
    async readStdin() {
      return options.stdin ?? '';
    },
    async confirm() {
      return options.confirm ?? false;
    },
    stdinIsTTY: options.tty ?? false,
  };
  return { io, stdout: () => stdout, stderr: () => stderr };
}

function makeRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  registry.register(
    'hv_spec',
    'Read a project spec.',
    {
      project: z.string().optional().describe('Project name'),
      includeHistory: z.boolean().optional().describe('Include revision history'),
      tags: z.array(z.string()).optional().describe('Tags to include'),
    },
    async (input) => commandSuccess(input)
  );
  registry.register(
    'hv_destroy',
    'Delete local records.',
    {
      project: z.string(),
      confirm: z.boolean().optional(),
    },
    async (input) => input.confirm
      ? commandSuccess({ deleted: input.project })
      : commandError('CONFIRM_REQUIRED', `Delete ${input.project}?`)
  );
  registry.register(
    'hv_connections',
    'Store a provider connection.',
    {
      provider: z.string(),
      credentials: z.record(z.string(), z.unknown()).optional(),
      credentialsRef: z.string().optional(),
    },
    async (input) => commandSuccess(input)
  );
  registry.register(
    'hv_health',
    'Return a deliberately unsafe test payload.',
    {},
    async () => ({
      ok: true,
      data: { apiToken: 'ghp_abcdefghijklmnopqrstuvwxyz123456' },
    })
  );
  registry.register(
    'hv_plan',
    'Plan with encrypted environment overrides.',
    { envVars: z.record(z.string(), z.string()).optional() },
    async (input) => commandSuccess(input)
  );
  registry.register(
    'hv_db_query',
    'Run a parameterized database query.',
    { sql: z.string(), params: z.array(z.unknown()).optional() },
    async (input) => commandSuccess(input)
  );
  return registry;
}

describe('Hypervibe CLI', () => {
  it.each([['cloudrun', 'Google Cloud', 'gcs'], ['aws', 'AWS', 's3'], ['azure', 'Azure', 'azureblob']])(
    'draws the selected %s environment from a checkout without cloud access', async (provider, title, bucketProvider) => {
      const root = mkdtempSync(path.join(tmpdir(), 'hv-cli-diagram-'));
      try {
        vi.stubEnv('HYPERVIBE_DISABLE_REPO_SPEC', '0');
        vi.stubEnv('HYPERVIBE_DATA_DIR', path.join(root, 'unused'));
        mkdirSync(path.join(root, '.git'));
        mkdirSync(path.join(root, '.hypervibe'));
        const spec = { version: 1, project: 'sample', environmentNames: { old: 'preview' }, environments: {
          old: { hosting: { provider }, services: { site: {}, batch: { workloadKind: 'worker' } },
            domain: 'shop.example.com', database: { placement: 'app' },
            envVars: { PRIVATE_VALUE: 'never-print-this' },
            storage: { uploads: { provider: bucketProvider, type: 'bucket', region: 'west', injectInto: ['site'] } } },
          other: { hosting: { provider }, services: { unrelated: {} } },
        } };
        writeFileSync(path.join(root, '.hypervibe/spec.json'), JSON.stringify(spec));
        const output = makeIo();
        const code = await runWithWorkspaceDirectories([root], () => runCli(['diagram', '--env', 'preview'], { io: output.io }));
        expect(code, output.stderr()).toBe(0);
        expect(output.stdout()).toContain('sample / preview / ' + title);
        expect(output.stdout()).toContain('shop.example.com');
        expect(output.stdout()).toContain('→ site');
        expect(output.stdout()).toContain('site');
        expect(output.stdout()).toContain('batch');
        expect(output.stdout()).toContain('postgres');
        expect(output.stdout()).toContain('app-shared server');
        expect(output.stdout()).toContain('uploads');
        expect(output.stdout()).toContain('← site, batch');
        expect(output.stdout()).toContain('← site');
        expect(output.stdout()).not.toMatch(/never-print-this|unrelated/);
        expect(existsSync(path.join(root, 'unused'))).toBe(false);
        expect(await runWithWorkspaceDirectories([root], () => runCli(['diagram', '--env', 'missing'], { io: output.io }))).toBe(1);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    });

  it('routes friendly nested commands and coerces schema-backed flags', async () => {
    const output = makeIo();
    const exitCode = await runCli(
      ['spec', '--project', 'invoice-perfect', '--include-history', '--tags', 'one', '--tags', 'two', '--json'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      ok: true,
      data: {
        project: 'invoice-perfect',
        includeHistory: true,
        tags: ['one', 'two'],
      },
    });
    expect(output.stderr()).toBe('');
  });

  it('reads complete command input from stdin', async () => {
    const output = makeIo({ stdin: '{"project":"stdin-project","includeHistory":true}' });
    const exitCode = await runCli(
      ['spec', '--input', '-', '--json'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(output.stdout()).data.project).toBe('stdin-project');
  });

  // Malformed credential input must not be quoted back: the JSON parser's own
  // message contains an excerpt of the text it failed on.
  it.each([
    ['unquoted value', '{"apiToken": S3CR3T-VALUE}'],
    ['missing closing quote', '{"apiToken": "S3CR3T-VALUE}'],
    ['trailing text', '{"apiToken": "x"} S3CR3T-VALUE'],
    ['not JSON at all', 'S3CR3T-VALUE'],
  ])('reports malformed input without echoing it (%s)', async (_name, malformed) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'hv-cli-malformed-'));
    const file = path.join(directory, 'input.json'); writeFileSync(file, malformed);
    try {
      for (const args of [['--input', '-'], ['--input', file], ['--file', file]]) {
        for (const json of [true, false]) {
          const output = makeIo({ stdin: malformed });
          const exitCode = await runCli(['spec', ...args, ...(json ? ['--json'] : [])], { registry: makeRegistry(), io: output.io, initialize: false });
          const shown = output.stdout() + output.stderr();
          expect(exitCode).toBe(2);
          expect(shown).toContain('is not valid JSON');
          expect(shown).toContain(args[1] === '-' ? 'stdin' : file);
          expect(shown).not.toContain('S3CR');
          expect(shown).not.toContain('apiToken');
        }
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('rejects unknown fields in complete JSON input instead of silently dropping typos', async () => {
    const output = makeIo({ stdin: '{"project":"stdin-project","incldueHistory":true}' });
    const exitCode = await runCli(
      ['spec', '--input', '-', '--json'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(output.stdout())).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(output.stdout()).toContain('incldueHistory');
  });

  it('uses the same command-aware human presentation as MCP', async () => {
    const output = makeIo();
    const exitCode = await runCli(
      ['spec', '--project', 'invoice-perfect'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(0);
    expect(output.stdout()).toContain('✅  HYPERVIBE · SPEC READY');
    expect(output.stdout()).not.toMatch(/\u001b\[/);
  });

  it('explains proposed changes and their risks in CLI and MCP text while retaining the exact machine result', async () => {
    // hv_plan's public review actions omit private metadata, including the publication operation.
    const plan = commandSuccess({
      planId: 'plan-for-review', environment: 'staging', verified: true,
      actions: [
        { id: 'repo:github-infrastructure-pr', type: 'update', verified: true,
          resource: { kind: 'repo', name: 'acme/store', provider: 'github' },
          reason: 'The release workflow differs.',
          diff: [{ field: 'file:.github/workflows/release.yml', from: 'Existing file', to: 'Changes permissions' }] },
        { id: 'database:orders', type: 'destroy', verified: false,
          resource: { kind: 'database', name: 'orders', provider: 'railway' },
          dataBearing: true, reason: 'The database is missing from the requested settings.' },
      ],
      confirmActions: ['database:orders'],
    });
    const registry = new CommandRegistry();
    registry.register('hv_plan', 'Review a saved plan.', {}, () => plan);
    const human = makeIo();
    const json = makeIo();

    expect(await runCli(['plan'], { registry, io: human.io, initialize: false })).toBe(0);
    expect(await runCli(['plan', '--json'], { registry, io: json.io, initialize: false })).toBe(0);
    const mcp = toMcpToolResponse(await registry.execute('hv_plan', {}), 'hv_plan');
    expect(human.stdout()).toBe(mcp.content[0]!.text + '\n');
    expect(JSON.parse(json.stdout())).toEqual(plan);
    expect(mcp.structuredContent).toEqual(plan);

    const text = human.stdout();
    expect(text).toMatch(/pull request[^\n]*acme\/store/i);
    expect(text).toMatch(/merg(?:e|es|ed)/i);
    expect(text).toContain('Changes permissions');
    expect(text).toMatch(/delete[^\n]*orders/i);
    expect(text).toMatch(/holds data|stores data|stored data|data (?:may|can|will|could) be lost/i);
    expect(text).toMatch(/needs your (?:ok|approval)|confirmation required/i);
    expect(text).toMatch(/not (?:confirmed|verified) the current state with Railway/i);
    expect(text).toContain('The database is missing from the requested settings.');
  });

  it('prompts only on a TTY and retries with the safe confirmation patch', async () => {
    const output = makeIo({ tty: true, confirm: true });
    const exitCode = await runCli(
      ['destroy', '--project', 'old-project'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(0);
    expect(output.stdout()).toContain('CONFIRM_REQUIRED');
    expect(output.stdout()).toContain('Deleted: old-project');
  });

  it('does not prompt in JSON mode', async () => {
    const output = makeIo({ tty: true, confirm: true });
    const exitCode = await runCli(
      ['destroy', '--project', 'old-project', '--json'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(output.stdout()).error.code).toBe('CONFIRM_REQUIRED');
  });

  it('rejects literal secret flags and points to safe input paths', async () => {
    const output = makeIo();
    const exitCode = await runCli(
      ['connections', '--provider', 'railway', '--credentials', '{"apiToken":"secret"}'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(2);
    expect(output.stderr()).toContain('literal secrets can leak through shell history');
    expect(output.stderr()).not.toContain('apiToken');
    expect(output.stderr()).not.toContain('{"apiToken":"secret"}');
  });

  it('rejects secret-bearing env overrides and query parameters in shell flags', async () => {
    for (const argv of [
      ['plan', '--env-vars', '{"SESSION_SECRET":"do-not-save"}'],
      ['db', 'query', '--sql', 'SELECT $1', '--params', '["do-not-save"]'],
    ]) {
      const output = makeIo();
      const exitCode = await runCli(argv, {
        registry: makeRegistry(),
        io: output.io,
        initialize: false,
      });

      expect(exitCode).toBe(2);
      expect(output.stderr()).toContain('literal secrets can leak through shell history');
      expect(output.stderr()).not.toContain('do-not-save');
    }
  });

  it('redacts handler results in the command runner before CLI rendering', async () => {
    const output = makeIo();
    const exitCode = await runCli(
      ['health', '--json'],
      { registry: makeRegistry(), io: output.io, initialize: false }
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(output.stdout()).data.apiToken).toBe('[redacted]');
    expect(output.stdout()).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
  });

  it('generates root and command help from the registry', async () => {
    const root = makeIo();
    const rootCode = await runCli(
      ['--help'],
      { registry: makeRegistry(), io: root.io, initialize: false }
    );
    expect(rootCode).toBe(0);
    expect(root.stdout()).toContain('spec');

    const command = makeIo();
    const commandCode = await runCli(
      ['spec', '--help'],
      { registry: makeRegistry(), io: command.io, initialize: false }
    );
    expect(commandCode).toBe(0);
    expect(command.stdout()).toContain('--include-history');
    expect(command.stdout()).toContain('--input <path|->');
  });

  it.each([
    { args: ['--help'], expected: undefined },
    { args: ['review', 'wait', '--plan-id', '00000000-0000-4000-8000-000000000000', '--review-digest', 'ab'.repeat(32), '--wait-seconds', '0', '--json'], expected: 'unavailable' },
  ])('keeps an empty local profile read-only for $args', async ({ args, expected }) => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'hypervibe-cli-help-'));
    const previous = process.env.HYPERVIBE_DATA_DIR;
    SqliteAdapter.resetInstance();
    SecretStore.resetInstance();
    process.env.HYPERVIBE_DATA_DIR = dataDir;
    try {
      const output = makeIo();
      expect(await runCli(args, { io: output.io })).toBe(0);
      if (expected) expect(JSON.parse(output.stdout())).toMatchObject({ data: { status: expected } });
      expect(existsSync(path.join(dataDir, 'hypervibe.db'))).toBe(false);
      expect(existsSync(path.join(dataDir, '.secret-key'))).toBe(false);
    } finally {
      SqliteAdapter.resetInstance();
      SecretStore.resetInstance();
      if (previous === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previous;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
