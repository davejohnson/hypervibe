import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { RepoSpecFile } from '../domain/spec/repo-spec-file.js';

interface WorkspaceContext {
  directories: readonly string[];
  selectedDirectory?: string;
  checkoutSpec?: RepoSpecFile;
}

const workspaceStorage = new AsyncLocalStorage<WorkspaceContext>();

export function currentWorkspaceDirectories(): readonly string[] | undefined {
  return workspaceStorage.getStore()?.directories;
}

export function primaryWorkspaceDirectory(): string {
  const workspace = workspaceStorage.getStore();
  return workspace?.selectedDirectory ?? workspace?.directories[0] ?? process.cwd();
}

export function selectWorkspaceDirectory(directory: string): void {
  const workspace = workspaceStorage.getStore();
  if (!workspace) return;
  const normalized = path.resolve(directory);
  if (workspace.directories.includes(normalized)) {
    workspace.selectedDirectory = normalized;
  }
}

export function runWithWorkspaceDirectories<T>(
  directories: readonly string[],
  operation: () => Promise<T>
): Promise<T> {
  const normalized = [...new Set(directories.map((directory) => path.resolve(directory)))];
  return workspaceStorage.run({ directories: normalized }, operation);
}

/** A teammate can edit the checked-out settings without opening a personal project record. */
export function withCheckoutSpec<T>(file: RepoSpecFile, operation: () => T): T {
  return workspaceStorage.run({ directories: [file.root], checkoutSpec: file }, operation);
}

export function currentCheckoutSpec(): RepoSpecFile | undefined {
  return workspaceStorage.getStore()?.checkoutSpec;
}

/** An enrolled project's inspection must not import checkout edits into its private records. */
const inspection = new AsyncLocalStorage<boolean>();
export function withReadOnlyWorkspace<T>(read: () => T): T { return inspection.run(true, read); }
export function isReadOnlyWorkspace(): boolean { return inspection.getStore() === true; }
