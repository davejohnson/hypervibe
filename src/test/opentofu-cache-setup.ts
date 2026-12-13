import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineProviderRequirement } from '../domain/ports/infrastructure-engine.port.js';
import { DNS_PROVIDER_REQUIREMENTS } from '../adapters/dns/tofu/provider-pins.js';
import { ensureEngineBinary } from '../adapters/engine/opentofu/install.js';
import { runTofu } from '../adapters/engine/opentofu/runner.js';
import { OPENTOFU_VERSION } from '../adapters/engine/opentofu/versions.js';
import { materializeWorkingDirectory } from '../adapters/engine/opentofu/workspace.js';
import { awsEngineBackend } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import { azureDomainBackend } from '../adapters/providers/azure/tofu/azure-domain.config.js';
import { azureEngineBackend } from '../adapters/providers/azure/tofu/azure-engine.backend.js';
import { withBackupEnrollmentProvider } from '../adapters/providers/backup-enrollment-witness.js';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { gcpSetupBackend } from '../adapters/providers/gcp/tofu/gcp-setup.backend.js';

// Primary engine and add-on providers share one `tofu init` batch; alternate
// version pins for the same source (currently DNS aws/azurerm) run in a second
// batch only when absent from the plugin cache.
const PROVIDER_PREWARM_BATCHES: Array<Record<string, EngineProviderRequirement>> = [
  {
    google: gcpEngineBackend.providerRequirements.google!,
    'google-beta': gcpSetupBackend.providerRequirements['google-beta']!,
    aws: awsEngineBackend.providerRequirements.aws!,
    azurerm: azureEngineBackend.providerRequirements.azurerm!,
    random: azureEngineBackend.providerRequirements.random!,
    time: azureEngineBackend.providerRequirements.time!,
    cloudflare: DNS_PROVIDER_REQUIREMENTS.cloudflare!,
    external: withBackupEnrollmentProvider(awsEngineBackend).providerRequirements.external!,
    azapi: azureDomainBackend.providerRequirements.azapi!,
  },
  {
    aws: DNS_PROVIDER_REQUIREMENTS.aws!,
    azurerm: DNS_PROVIDER_REQUIREMENTS.azurerm!,
  },
];

function providerCached(pluginDir: string, requirement: EngineProviderRequirement): boolean {
  const dir = path.join(pluginDir, 'registry.opentofu.org', ...requirement.source.split('/'), requirement.version);
  try {
    return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * Installs the pinned OpenTofu binary and pre-warms checksum-verified public provider
 * plugins once per heavy test run so parallel Vitest workers reuse a single local cache
 * instead of re-downloading hundreds of megabytes per test file.
 */
export default async function prepareOpenTofuTestCache(): Promise<void> {
  const group = process.env.HYPERVIBE_TEST_GROUP;
  if (group === 'fast') return;

  const cacheRoot = process.env.HYPERVIBE_TEST_TOFU_CACHE_DIR?.trim()
    || path.join(process.cwd(), '.build', 'test-tofu-cache');
  const binPath = path.join(cacheRoot, 'engine', 'bin', OPENTOFU_VERSION, 'tofu');
  const pluginDir = path.join(cacheRoot, 'plugins');

  const shouldPrewarm = group === 'heavy' || group === 'heavy-1' || group === 'heavy-2'
    || process.env.HYPERVIBE_PREWARM_OPENTOFU === '1';

  if (!shouldPrewarm) {
    // Reuse an already-populated local cache with zero network work during ordinary `npm test`.
    if (!process.env.HYPERVIBE_TOFU_BINARY && fs.existsSync(binPath)) {
      process.env.HYPERVIBE_TOFU_BINARY = binPath;
    }
    if (fs.existsSync(pluginDir)) {
      process.env.HYPERVIBE_TOFU_PLUGIN_CACHE_DIR ??= pluginDir;
      process.env.TF_PLUGIN_CACHE_DIR ??= pluginDir;
    }
    return;
  }

  fs.mkdirSync(pluginDir, { recursive: true, mode: 0o700 });

  let binary = process.env.HYPERVIBE_TOFU_BINARY?.trim();
  if (!binary) {
    const previousDataDir = process.env.HYPERVIBE_DATA_DIR;
    process.env.HYPERVIBE_DATA_DIR = cacheRoot;
    try {
      const installed = await ensureEngineBinary();
      if (!installed.ok) return;
      binary = installed.binary;
    } finally {
      if (previousDataDir === undefined) delete process.env.HYPERVIBE_DATA_DIR;
      else process.env.HYPERVIBE_DATA_DIR = previousDataDir;
    }
    process.env.HYPERVIBE_TOFU_BINARY = binary;
  }

  process.env.HYPERVIBE_TOFU_PLUGIN_CACHE_DIR ??= pluginDir;
  process.env.TF_PLUGIN_CACHE_DIR ??= pluginDir;

  // Populate missing providers serially once before parallel workers start so
  // concurrent `tofu init` processes never race on plugin cache writes.
  for (const batch of PROVIDER_PREWARM_BATCHES) {
    const missing: Record<string, EngineProviderRequirement> = {};
    for (const [alias, req] of Object.entries(batch)) {
      if (!providerCached(pluginDir, req)) missing[alias] = req;
    }
    if (!Object.keys(missing).length) continue;

    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-tofu-prewarm-'));
    try {
      const work = materializeWorkingDirectory({
        parent: workRoot,
        requirements: missing,
        configuration: { files: {}, resources: {} },
      });
      const env: Record<string, string> = {
        TF_PLUGIN_CACHE_DIR: pluginDir,
        ...(process.env.TF_CLI_CONFIG_FILE ? { TF_CLI_CONFIG_FILE: process.env.TF_CLI_CONFIG_FILE } : {}),
      };
      await runTofu({ kind: 'init' }, { binary, workingDirectory: work, env, redact: [], timeoutMs: 300_000 });
    } finally {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
  }
}
