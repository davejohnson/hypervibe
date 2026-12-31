// Compare the candidate's checkout summary with the installed runtime's file readers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readRepoSpecFile } from '../../.build/runtime-source/domain/spec/repo-spec-file.js';
import { localOnlyBindingKeys, readRepoBindingsFile } from '../../.build/runtime-source/domain/spec/repo-bindings-file.js';

const command = path.resolve(process.argv[2]);
const root = mkdtempSync(path.join(tmpdir(), 'hv-checkout-'));
const cwd = path.join(root, 'app');
const dir = path.join(root, '.hypervibe');
const env = { ...getDefaultEnvironment(), HOME: root, USERPROFILE: root, HYPERVIBE_DATA_DIR: path.join(root, 'private') };
process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
const client = new Client({ name: 'checkout-contract', version: '1' });
const specPath = path.join(dir, 'spec.json');
const bindingsPath = path.join(dir, 'bindings.json');

function files() {
  return [root, cwd, dir].map(location => readdirSync(location).sort().map(name => {
    const file = path.join(location, name);
    const stat = statSync(file, { bigint: true });
    return [name, stat.mode, stat.mtimeNs, stat.isFile() && readFileSync(file)];
  }));
}

async function check(input, expected) {
  const before = files();
  const cli = spawnSync(command, ['spec', '--input', '-', '--json'], {
    cwd, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 15_000,
  });
  if (cli.error) throw cli.error;
  assert.equal(cli.status, expected ? 0 : 1, cli.stderr);
  const result = JSON.parse(cli.stdout);
  const response = await client.callTool({ name: 'hv_spec', arguments: input });
  assert.doesNotMatch(cli.stdout + cli.stderr + JSON.stringify(response), /private-marker|sk-proj-|ghp_|fixture-secret|sk-example_|AIza/);
  assert.deepEqual(response.structuredContent, result);
  assert.equal(response.isError ?? false, !expected);
  if (expected) {
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, expected);
    assert(response.content[0].text.includes(expected.project.name));
    for (const environment of expected.repositorySummary.environments) {
      const label = environment.name === environment.key ? environment.key : `${environment.name} (key ${environment.key})`;
      assert(response.content[0].text.includes(`${label} · ${environment.provider}`));
    }
  } else {
    assert.equal(result.ok, false);
    assert.equal(result.agentInstruction.action, 'stop_and_report');
    assert.equal(result.data, undefined);
  }
  assert.deepEqual(files(), before);
}

async function compare() {
  const { spec } = readRepoSpecFile(cwd);
  const bindings = readRepoBindingsFile(spec.project, cwd)?.document;
  const environments = Object.entries(spec.environments).sort().map(([key, environment]) => {
    const saved = bindings?.environments[key]?.platformBindings;
    return {
      key, name: spec.environmentNames?.[key] ?? key, provider: environment.hosting.provider,
      recorded: !!saved,
      services: Object.entries(environment.services).sort().map(([name, service]) => ({
        name, workloadKind: service.workloadKind, hasServiceId: !!saved?.services?.[name]?.serviceId,
      })),
    };
  });
  await check({ project: spec.project }, {
    project: { name: spec.project }, repositorySummary: { bindingsFile: !!bindings, environments },
  });
}

const input = { project: 'demo' };
const spec = {
  version: 1, project: 'demo', primaryEnvironment: 'prod', environmentNames: { prod: 'production' },
  environments: {
    prod: { hosting: { provider: 'cloudrun', engine: 'opentofu' }, services: { web: {}, jobs: { workloadKind: 'worker', startCommand: 'private-marker' } },
      envVars: { PUBLIC_TITLE: 'private-marker' }, secretRotation: { note: 'private-marker' } },
    preview: { hosting: { provider: 'aws' } },
    stage: { hosting: { provider: 'azure' } },
  },
};
const bindings = {
  version: 1, project: 'demo', hypervibe: { writtenBy: '99.0.0', oldestReader: '0.1.50' },
  environments: { prod: { platformBindings: {
    provider: 'cloudrun', projectId: 'private-marker', apiToken: 'fixture-secret',
    services: { web: { serviceId: 'private-marker' } },
  } } },
};
function write(file, data) {
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}

try {
  mkdirSync(cwd);
  mkdirSync(dir);
  write(path.join(root, '.git'), 'gitdir: ../worktrees/fixture');
  await client.connect(new StdioClientTransport({ command, args: ['mcp'], cwd, env }));
  const tools = (await client.listTools()).tools;
  const tool = tools.find(item => item.name === 'hv_spec');
  assert.equal(tool?.annotations?.readOnlyHint, true, 'hv_spec must be read-only');
  assert.deepEqual(tool.inputSchema.required, ['project']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['project']);
  await check(input);
  write(specPath, spec);
  await compare();
  write(bindingsPath, bindings);
  await compare();
  const updated = structuredClone(bindings);
  updated.hypervibe.oldestReader = '0.1.55-beta.1';
  delete updated.environments.prod.platformBindings.services.web.serviceId;
  write(bindingsPath, updated);
  await compare();
  const filtered = structuredClone(spec);
  for (const name of ['token-worker', 'api_key-helper', ...localOnlyBindingKeys()]) {
    filtered.environments.prod.services[name] = {};
    updated.environments.prod.platformBindings.services[name] = { serviceId: 'private-marker' };
  }
  write(specPath, filtered);
  write(bindingsPath, updated);
  await compare();
  write(specPath, spec);
  write(bindingsPath, bindings);
  for (const bad of [{}, { project: 'other' }, { projct: 'demo' }, { ...input, replace: false }, { ...input, spec: {} }]) {
    await check(bad);
  }
  for (const bad of [
    '{', ' '.repeat(1024 * 1024) + JSON.stringify(spec), JSON.stringify(spec).replace('"prod":', '"prod":null,"prod":'),
    { ...spec, version: 2 }, { ...spec, primaryEnvironment: 'absent' },
    { ...spec, environmentNames: { prod: 'stage' } }, { ...spec, environmentNames: { prod: 'qa', stage: 'qa' } },
    { ...spec, environments: { prod: { hosting: { provider: 'cloudrun' }, servcies: {} } } },
    { ...spec, environments: { prod: { hosting: { provider: 'cloudrun' }, services: { web: { worklodKind: 'worker' } } } } },
    { ...spec, environments: { prod: { hosting: { provider: 'cloudrun' }, services: { web: { workloadKind: 'job' } } } } },
    { ...spec, environmentNames: { prod: 'sk-proj-' + 'a'.repeat(32) } },
    { ...spec, environments: { prod: { hosting: { provider: 'cloudrun' }, services: { ['sk-example_' + 'a'.repeat(29)]: {} } } } },
    { ...spec, environments: { prod: { hosting: { provider: 'cloudrun' }, services: { ['AIza' + 'b'.repeat(35)]: {} } } } },
  ]) {
    write(specPath, bad);
    await check(input);
  }
  write(specPath, spec);
  for (const bad of [
    '{', '', { ...bindings, project: 'other' }, { ...bindings, version: 2 }, { ...bindings, extra: true },
    { ...bindings, hypervibe: { writtenBy: '99.2.1', oldestReader: '99.2.0' } },
    { ...bindings, hypervibe: null }, { ...bindings, hypervibe: { writtenBy: 'latest', oldestReader: '0.1.0' } },
    { ...bindings, environments: { production: bindings.environments.prod } },
    { ...bindings, environments: { prod: { platformBindings: { provider: 'azure' } } } },
    { ...bindings, environments: { prod: { platformBindings: null } } },
  ]) {
    write(bindingsPath, bad);
    await check(input);
  }
  const old = new URL('../../src/application/__tests__/fixtures/legacy-railway-app-v0.1.50/', import.meta.url);
  for (const name of ['spec.json', 'bindings.json']) writeFileSync(path.join(dir, name), readFileSync(new URL(name, old)));
  await compare();
  const original = path.join(dir, 'original.json');
  writeFileSync(original, readFileSync(bindingsPath));
  rmSync(bindingsPath);
  symlinkSync(original, bindingsPath);
  await check({ project: 'legacy-railway-app' });
} finally {
  await client.close();
  rmSync(root, { recursive: true, force: true });
}
