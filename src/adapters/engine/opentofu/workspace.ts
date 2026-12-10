import { projectDeclarationOutput } from './project-declarations.js';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  engineStateKey,
  type EngineConfiguration,
  type EngineProviderRequirement,
  type EngineStateIdentity,
  type ProjectEngineState,
} from '../../../domain/ports/infrastructure-engine.port.js';
import { ensurePrivateDirectory, getDataDir, hardenPrivateFile, PRIVATE_FILE_MODE } from '../../storage/paths.js';

/**
 * Durable, private on-disk layout for one engine state:
 *
 *   <dataDir>/engine/<provider>/<project>/<environment>/<partition>/
 *     terraform.tfstate      encrypted by OpenTofu (state.enforced)
 *     plans/<id>.tfplan      encrypted saved plans (plan.enforced)
 *     plans/<id>.config.json generated configuration reviewed with the plan
 *     passphrase.enc         state/plan passphrase, encrypted by Hypervibe's secret key
 *
 * Working directories are disposable and private; nothing here is written to
 * the user's repository.
 */
export interface EngineSecretCipher {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

export interface EngineStatePaths {
  root: string;
  statePath: string;
  plans: string;
  passphraseFile: string;
}

/** Locate the project's saved files without reading state, keys or plans. */
export function privateEngineProjectPath(provider: string, projectId: string): string | undefined {
  const root = path.join(getDataDir(), 'engine', provider, projectId);
  return fs.statSync(root, { throwIfNoEntry: false }) ? root : undefined;
}

export function savedEngineProjectPaths(projectId: string): string[] {
  const engineRoot = path.join(getDataDir(), 'engine');
  if (!fs.statSync(engineRoot, { throwIfNoEntry: false })) return [];
  return fs.readdirSync(engineRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => privateEngineProjectPath(entry.name, projectId))
    .filter(projectPath => projectPath !== undefined)
    .sort();
}

export function engineStatePaths(identity: EngineStateIdentity, dataDir = getDataDir()): EngineStatePaths {
  const root = path.join(dataDir, 'engine', ...engineStateKey(identity).split('/'));
  return {
    root,
    statePath: path.join(root, 'terraform.tfstate'),
    plans: path.join(root, 'plans'),
    passphraseFile: path.join(root, 'passphrase.enc'),
  };
}

export function ensureEngineStateDirectories(paths: EngineStatePaths): void {
  for (const directory of [paths.root, paths.plans]) ensurePrivateDirectory(directory);
}

/**
 * Returns the stable passphrase for one state. A passphrase is created only
 * when no state exists yet: an existing state without its key is a recovery
 * problem, and minting a new key would make that state unreadable and invite
 * resource recreation.
 */
export function loadOrCreateStatePassphrase(paths: EngineStatePaths, cipher: EngineSecretCipher): string {
  if (hardenPrivateFile(paths.passphraseFile)) {
    return cipher.decrypt(fs.readFileSync(paths.passphraseFile, 'utf8').trim());
  }
  if (fs.existsSync(paths.statePath)) {
    throw new Error(
      'Engine state exists but its encryption key is missing. Supply the original passphrase.enc for this state before continuing.'
    );
  }
  const passphrase = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(paths.passphraseFile, cipher.encrypt(passphrase), { mode: PRIVATE_FILE_MODE, flag: 'wx' });
  return passphrase;
}

/**
 * OpenTofu encryption configuration, supplied through TF_ENCRYPTION so the
 * passphrase never lands in a configuration file. Both state and saved plans
 * are enforced: OpenTofu refuses to write either unencrypted.
 */
export function encryptionEnvironment(passphrase: string, name = 'hypervibe'): Record<string, string> {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(passphrase)) throw new Error('Engine state passphrase has an unexpected format.');
  // Production uses OpenTofu's default 600,000 PBKDF2-SHA512 iterations. Tests set
  // HYPERVIBE_TEST_FAST_PBKDF2=1 to use OpenTofu's minimum 200,000 PBKDF2-SHA256
  // iterations (hardware-accelerated) across hundreds of synthetic engine runs.
  const pbkdf2Lines = process.env.HYPERVIBE_TEST_FAST_PBKDF2 === '1'
    ? [
        `key_provider "pbkdf2" "${name}" {`,
        `  passphrase = "${passphrase}"`,
        '  iterations = 200000',
        '  hash_function = "sha256"',
        '}',
      ]
    : [`key_provider "pbkdf2" "${name}" { passphrase = "${passphrase}" }`];
  const config = [
    ...pbkdf2Lines,
    `method "aes_gcm" "${name}" { keys = key_provider.pbkdf2.${name} }`,
    'state {', `  method = method.aes_gcm.${name}`, '  enforced = true', '}',
    'plan {', `  method = method.aes_gcm.${name}`, '  enforced = true', '}',
  ].join('\n');
  return { TF_ENCRYPTION: config };
}

/** Dependency lock file pinned to exact versions and recorded package hashes. */
export function renderLockFile(requirements: Record<string, EngineProviderRequirement>): string {
  return Object.values(requirements)
    .sort((a, b) => a.source.localeCompare(b.source))
    .map((requirement) => {
      if (!requirement.lockHashes.length) throw new Error(`Provider ${requirement.source} has no pinned lock hashes.`);
      const hashes = [...requirement.lockHashes].sort().map((hash) => `    "${hash}",`).join('\n');
      return [
        `provider "registry.opentofu.org/${requirement.source}" {`,
        `  version     = "${requirement.version}"`,
        `  constraints = "${requirement.version}"`,
        '  hashes = [',
        hashes,
        '  ]',
        '}',
      ].join('\n');
    })
    .join('\n\n') + '\n';
}

/** Stable digest of generated configuration, recorded with every saved plan. */
export function configurationDigest(configuration: EngineConfiguration): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
    }
    return value;
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical(configuration.files))).digest('hex');
}

export function fileDigest(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * Materializes generated configuration into a fresh private working directory
 * with the local backend pointed at the durable state path.
 */
export function materializeWorkingDirectory(params: {
  parent: string;
  configuration: EngineConfiguration;
  requirements: Record<string, EngineProviderRequirement>;
  statePath?: string;
  projectBackend?: ProjectEngineState['backend'];
}): string {
  ensurePrivateDirectory(params.parent);
  const directory = fs.mkdtempSync(path.join(params.parent, 'run-'));
  fs.chmodSync(directory, 0o700);
  const requiredProviders = Object.fromEntries(Object.entries(params.requirements)
    .map(([name, requirement]) => [name, { source: requirement.source, version: requirement.version }]));
  const terraform: Record<string, unknown> = { required_providers: requiredProviders };
  if (params.projectBackend) terraform.backend = params.projectBackend;
  else if (params.statePath) terraform.backend = { local: { path: params.statePath } };
  const write = (name: string, content: string) =>
    fs.writeFileSync(path.join(directory, name), content, { mode: PRIVATE_FILE_MODE });
  write('hypervibe.engine.tf.json', JSON.stringify({ terraform }, null, 2));
  for (const [name, document] of Object.entries(params.configuration.files)) {
    if (!/^[a-z0-9-]+\.tf\.json$/.test(name) || ['hypervibe.engine.tf.json', 'hypervibe.project.tf.json'].includes(name)) {
      throw new Error(`Refusing to write unexpected engine configuration file ${name}.`);
    }
    write(name, JSON.stringify(document, null, 2));
  }
  if (params.projectBackend) write('hypervibe.project.tf.json', JSON.stringify(projectDeclarationOutput(params.configuration)));
  write('.terraform.lock.hcl', renderLockFile(params.requirements));
  return directory;
}
