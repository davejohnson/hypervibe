import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initializeDatabase, SqliteAdapter } from '../../src/adapters/db/sqlite.adapter.js';
import { SecretStore } from '../../src/adapters/secrets/secret-store.js';
import { createCommandRegistry, type CommandRegistry } from '../../src/application/commands.js';
import { createCommandContext, type CommandContext } from '../../src/application/context.js';
import { runWithWorkspaceDirectories } from '../../src/lib/workspace-context.js';
import type { CommandEnvelope } from '../../src/application/results.js';

export interface CollaboratorOptions {
  /** Distinct 32-byte hex local key so collaborators cannot decrypt each other's local stores. */
  secretKey: string;
  /** Git author email. */
  email?: string;
  /** Clone an existing branch from origin instead of starting an empty repo. */
  clone?: boolean;
}

export interface Collaborator {
  readonly name: string;
  readonly repoDir: string;
  readonly dataDir: string;
  readonly secretKey: string;
  git(...args: string[]): string;
  commitAndPush(message: string, paths?: string[]): string;
  pull(): void;
  readSpec<T = Record<string, any>>(): T;
  readBindings<T = Record<string, any>>(): T;
  /** Run any callback with this collaborator's isolated SQLite DB, SecretStore, and workspace directory active. */
  withInstallation<T>(fn: (ctx: CommandContext, commands: CommandRegistry) => Promise<T> | T): Promise<T>;
  /** Execute a registered Hypervibe command as this collaborator in their own checkout and data directory. */
  run(command: string, args?: Record<string, unknown>): Promise<CommandEnvelope>;
}

/**
 * Models multiple independent Hypervibe installations collaborating through one shared Git remote.
 *
 * Uses Git's `core.sshCommand` with a `git@github.com:<owner>/<repo>.git` origin so every checkout
 * exposes a canonical GitHub remote URL (exercising real `hosting.managementState: "project"` and
 * repository-identity checks) while every push, pull, fetch, and `ls-remote` hits a local bare Git
 * repository with zero network I/O.
 */
export class CollaborationHarness {
  readonly root: string;
  readonly bareRemote: string;
  readonly remoteUrl: string;
  readonly repository: string;
  private readonly initialCwd: string;
  private readonly sshShim: string;
  private readonly collaborators = new Map<string, Collaborator>();

  constructor(options: { repository?: string } = {}) {
    this.initialCwd = process.cwd();
    this.root = mkdtempSync(path.join(tmpdir(), 'hv-collab-'));
    this.repository = options.repository ?? 'example/collab-app';
    this.remoteUrl = `git@github.com:${this.repository}.git`;
    this.bareRemote = path.join(this.root, 'origin.git');
    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', this.bareRemote], {
      cwd: this.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Route git SSH operations (push/pull/fetch/ls-remote) directly to the local bare repo
    // while keeping `git remote get-url origin` equal to `git@github.com:<owner>/<repo>.git`.
    this.sshShim = path.join(this.root, 'git-ssh-local.sh');
    const escapedBare = this.bareRemote.replace(/'/g, "'\\''");
    writeFileSync(
      this.sshShim,
      [
        '#!/bin/sh',
        'for last in "$@"; do :; done',
        'case "$last" in',
        `  git-upload-pack\\ *) exec git-upload-pack '${escapedBare}' ;;`,
        `  git-receive-pack\\ *) exec git-receive-pack '${escapedBare}' ;;`,
        '  *) echo "Unsupported git transport command: $last" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
  }

  addCollaborator(name: string, options: CollaboratorOptions): Collaborator {
    if (this.collaborators.has(name)) throw new Error(`Collaborator ${name} already exists.`);
    const userRoot = path.join(this.root, name);
    const repoDir = path.join(userRoot, 'repo');
    const dataDir = path.join(userRoot, 'data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const email = options.email ?? `${name}@example.invalid`;
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    };
    const runGit = (cwd: string, ...args: string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv }).trim();

    if (options.clone) {
      runGit(userRoot, 'clone', '--quiet', this.bareRemote, repoDir);
      runGit(repoDir, 'config', 'core.sshCommand', this.sshShim);
      runGit(repoDir, 'remote', 'set-url', 'origin', this.remoteUrl);
    } else {
      mkdirSync(repoDir, { recursive: true });
      runGit(repoDir, 'init', '--quiet', '-b', 'main');
      runGit(repoDir, 'config', 'core.sshCommand', this.sshShim);
      runGit(repoDir, 'remote', 'add', 'origin', this.remoteUrl);
    }

    const withInstallation = async <T>(
      fn: (ctx: CommandContext, commands: CommandRegistry) => Promise<T> | T
    ): Promise<T> => {
      const savedEnv = {
        HYPERVIBE_DATA_DIR: process.env.HYPERVIBE_DATA_DIR,
        HYPERVIBE_SECRET_KEY: process.env.HYPERVIBE_SECRET_KEY,
        HYPERVIBE_DISABLE_REPO_SPEC: process.env.HYPERVIBE_DISABLE_REPO_SPEC,
        CI: process.env.CI,
        GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      };
      const savedCwd = process.cwd();
      SqliteAdapter.resetInstance();
      SecretStore.resetInstance();
      process.env.HYPERVIBE_DATA_DIR = dataDir;
      process.env.HYPERVIBE_SECRET_KEY = options.secretKey;
      process.env.HYPERVIBE_DISABLE_REPO_SPEC = '0';
      process.env.CI = '';
      process.env.GITHUB_ACTIONS = '';
      try {
        initializeDatabase();
        const ctx = createCommandContext();
        const commands = createCommandRegistry(ctx);
        process.chdir(repoDir);
        return await runWithWorkspaceDirectories([repoDir], async () => fn(ctx, commands));
      } finally {
        process.chdir(savedCwd);
        SqliteAdapter.resetInstance();
        SecretStore.resetInstance();
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    };

    const collaborator: Collaborator = {
      name,
      repoDir,
      dataDir,
      secretKey: options.secretKey,
      git: (...args) => runGit(repoDir, ...args),
      commitAndPush(message, paths = ['.']) {
        runGit(repoDir, 'add', ...paths);
        runGit(repoDir, 'commit', '--quiet', '-m', message);
        runGit(repoDir, 'push', '--quiet', '-u', 'origin', 'HEAD');
        // Mirror what `git clone` records so `refs/remotes/origin/HEAD` matches for the initial creator too.
        runGit(repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
        return runGit(repoDir, 'rev-parse', 'HEAD');
      },
      pull() {
        runGit(repoDir, 'pull', '--quiet', '--ff-only');
      },
      readSpec<T = Record<string, any>>() {
        return JSON.parse(readFileSync(path.join(repoDir, '.hypervibe', 'spec.json'), 'utf8')) as T;
      },
      readBindings<T = Record<string, any>>() {
        return JSON.parse(readFileSync(path.join(repoDir, '.hypervibe', 'bindings.json'), 'utf8')) as T;
      },
      withInstallation,
      run(command, args = {}) {
        return withInstallation((_, commands) => commands.execute(command, args));
      },
    };
    this.collaborators.set(name, collaborator);
    return collaborator;
  }

  /** Write files inside a collaborator's checkout (creating parent directories as needed). */
  writeFiles(collaborator: Collaborator, files: Record<string, string>): void {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(collaborator.repoDir, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }

  cleanup(): void {
    try { process.chdir(this.initialCwd); } catch { /* ignore */ }
    SqliteAdapter.resetInstance();
    SecretStore.resetInstance();
    rmSync(this.root, { recursive: true, force: true });
  }
}
