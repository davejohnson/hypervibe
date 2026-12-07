/**
 * Shared setup for the OpenTofu live tests: one private data directory and one
 * engine per test file, using the managed pinned binary. The tests are split
 * over several files so they run side by side instead of one after another.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll } from 'vitest';
import type { EngineConfiguration, EngineStateIdentity, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import { OpenTofuEngine } from '../engine.js';
import { ensureEngineBinary } from '../install.js';
import { engineStatePaths } from '../workspace.js';

export const SECRET = 'hv-representative-secret-7f3a9c';
export const cipher = { encrypt: (v: string) => Buffer.from(v).toString('base64'), decrypt: (v: string) => Buffer.from(v, 'base64').toString() };

export const builtinBackend: InfrastructureEngineBackend = {
  provider: 'test', engine: 'opentofu', capabilities: ['hosting'], providerRequirements: {},
  buildConfiguration: () => { throw new Error('unused'); },
  buildAuthenticationProbe: () => { throw new Error('unused'); },
};

export function config(resources: Record<string, Record<string, unknown>>): EngineConfiguration {
  return {
    files: {
      'main.tf.json': {
        variable: { secret: { type: 'string', sensitive: true } },
        resource: { terraform_data: resources },
      },
    },
    resources: Object.fromEntries(Object.keys(resources).map((name) => [
      `terraform_data.${name}`, { actionId: `service:${name}`, kind: 'service' as const, name },
    ])),
  };
}

export const auth = { env: { TF_VAR_secret: SECRET }, redact: [SECRET] };

/** Call inside a describe block. `engine` and `binary` are ready once its beforeAll has run. */
export function useLiveEngine() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-engine-'));
  let engine: OpenTofuEngine;
  let binary: string;
  beforeAll(async () => {
    const previous = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = dataDir;
    try {
      const installed = await ensureEngineBinary();
      if (!installed.ok) throw new Error(installed.error);
      binary = installed.binary;
      engine = new OpenTofuEngine({ binary, cipher, dataDir, pluginCacheDir: process.env.TF_PLUGIN_CACHE_DIR || path.join(dataDir, 'plugins'), timeoutMs: 300_000 });
    } finally {
      if (previous === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previous;
    }
  }, 300_000);
  afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const state: EngineStateIdentity = { provider: 'test', projectId: 'p1', environmentId: 'e1', partition: 'environment' };
  const paths = engineStatePaths(state, dataDir);
  fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
  return { dataDir, state, paths, get engine() { return engine; }, get binary() { return binary; } };
}
