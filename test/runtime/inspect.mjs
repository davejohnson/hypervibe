// Exercise the installed interfaces without importing either implementation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

assert(process.argv[2], 'Usage: node test/runtime/inspect.mjs <dist/index.js or native executable>');
const target = path.resolve(process.argv[2]);
const node = target.endsWith('.js');
const command = node ? process.execPath : target;
const args = node ? ['--import', new URL('./offline.mjs', import.meta.url).href, target] : [];
const home = mkdtempSync(path.join(tmpdir(), 'hv-inspect-'));
const cwd = path.join(home, 'app');
const env = {
  ...getDefaultEnvironment(),
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  HYPERVIBE_DATA_DIR: path.join(home, 'state'),
  HYPERVIBE_SECRET_KEY: '00'.repeat(32),
  HYPERVIBE_DISABLE_IMPLICIT_DEPLOY_ENV_FILE: '1',
};
const client = new Client({ name: 'hypervibe-contract', version: '1.0.0' });
const protocolErrors = [];
client.onerror = error => protocolErrors.push(error.message);

async function inspect(input, code, action) {
  const label = `hv_inspect(${JSON.stringify(input)})`;
  const cli = spawnSync(command, [...args, 'inspect', '--input', '-', '--json', '--non-interactive'], {
    cwd, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 15_000,
  });
  if (cli.error) throw cli.error;
  assert.equal(cli.status, code ? 1 : 0, `${label} CLI exit status. ${cli.stderr}`);
  const result = JSON.parse(cli.stdout);
  assert.equal(result.ok, !code, label);
  assert.equal(result.error?.code, code, label);
  assert.equal(result.agentInstruction?.action, action, label);
  assert.equal(result.confirmation, undefined, label);
  if (action === 'stop_and_report') assert.equal(result.error.details?.suggestedCall, undefined, label);

  const response = await client.callTool({ name: 'hv_inspect', arguments: input });
  assert.equal(response.isError ?? false, Boolean(code), `${label} MCP error flag`);
  const mcp = response.structuredContent;
  assert(mcp, `${label} missing structured MCP result`);
  // Registration order differs between the two launchers.
  for (const reply of [result, mcp]) {
    reply.data?.providers?.sort((a, b) => a.provider.localeCompare(b.provider));
    reply.error?.details?.providers?.sort();
  }
  // MCP adds process-specific build metadata and update notices.
  for (const key of ['ok', 'data', 'agentInstruction', 'hint', 'next', 'confirmation', 'resolutions']) {
    assert.deepEqual(mcp[key], result[key], `${label} MCP and CLI disagree on ${key}`);
  }
  for (const key of ['code', 'details', 'message']) {
    assert.deepEqual(mcp.error?.[key], result.error?.[key], `${label} MCP and CLI disagree on error.${key}`);
  }
  if (action) {
    const text = response.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    assert(result.agentInstruction.message && text.includes(result.agentInstruction.message),
      `${label} missing agent instruction in MCP text`);
    if (action === 'continue') {
      const call = result.error.details.suggestedCall;
      assert(text.includes(JSON.stringify(call)), `${label} missing exact retry in MCP text`);
    }
  }
  return result;
}

try {
  mkdirSync(cwd);
  await client.connect(new StdioClientTransport({ command, args: [...args, 'mcp'], cwd, env }));
  const tool = (await client.listTools()).tools.find(tool => tool.name === 'hv_inspect');
  assert.equal(tool?.annotations?.readOnlyHint, true, 'hv_inspect must be advertised as read-only');

  const { providers } = (await inspect({})).data;
  const names = providers.map(entry => entry.provider);
  assert.equal(new Set(names).size, names.length, 'Duplicate provider in discovery');
  for (const name of ['cloudrun', 'aws', 'azure']) assert(names.includes(name), `Missing ${name}`);
  for (const entry of providers) {
    assert.deepEqual(entry.connections, [], `Unexpected saved access for ${entry.provider}`);
    const connection = entry.inspectionModes.find(mode => mode.resource === 'connection');
    assert.equal(connection?.acceptsLimit, false, `Invalid connection contract for ${entry.provider}`);
  }

  // Dropping a typo would silently turn a scoped read into provider discovery.
  await inspect({ provder: 'cloudrun' }, 'VALIDATION', 'stop_and_report');
  const unscoped = await inspect({ scope: 'fixture-project' }, 'VALIDATION', 'stop_and_report');
  assert.deepEqual(unscoped.error.details.selectors, ['scope']);
  const missing = await inspect({ provider: 'fixture-uninstalled' }, 'VALIDATION', 'stop_and_report');
  assert.deepEqual(missing.error.details.providers, names.sort(), 'Offer only registered providers');

  const setupFields = {};
  for (const [provider, scope, region, method] of [
    ['aws', '123456789012', 'us-west-2', 'sign-in'],
    ['azure', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'westus2', 'sign-in'],
    ['cloudrun', 'fixture-project', 'us-central1', 'bootstrap'],
  ]) {
    const connection = { provider, scope, resource: 'connection' };
    const rejected = await inspect({ ...connection, limit: 1 }, 'VALIDATION', 'continue');
    const retry = rejected.error.details.suggestedCall;
    assert.deepEqual(retry, { command: 'hv_inspect', input: connection }, 'Retry must remove only the invalid limit');
    for (const extra of [{ region }, { region, limit: 1 }]) {
      const regional = await inspect({ ...connection, ...extra }, 'VALIDATION', 'continue');
      assert.deepEqual(regional.error.details.suggestedCall, retry, 'Retry must keep the same connection');
    }

    const blocked = await inspect(retry.input, 'MISSING_CONNECTION', 'ask_user');
    const setup = blocked.error.details.connectionSetup;
    assert.equal(setup.provider, provider);
    assert.equal(setup.scope, scope);
    assert.equal(setup.setupMethod, method);
    setupFields[provider] = Object.keys(setup).sort();
  }
  assert.deepEqual(protocolErrors, []);

  console.log(JSON.stringify({
    inputs: Object.keys(tool.inputSchema.properties).sort(),
    resources: Object.fromEntries(providers.map(p => [p.provider, p.resources.toSorted()])),
    setupFields,
  }));
} finally {
  try {
    await client.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
