import { chmodSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import type { ProjectSpec } from './spec.schema.js';
import { githubActionsCanonicalEnvironment } from './devops-selection.js';
import { environmentVariableCoverage } from '../services/environment-variable-coverage.service.js';

export interface LocalEnvRequirement {
  key: string;
  /** One concise sentence without the leading comment marker. */
  comment: string;
  /** Value-free guidance for the tracked .env.example template. */
  templateComment?: string;
  /** A commented, value-free reference, not an input to the dotenv loader. */
  documentationOnly?: boolean;
}

export interface RepoEnvFileWrite {
  path: string;
  addedKeys: string[];
  commentedKeys: string[];
  activatedKeys?: string[];
  /** True when an existing private file had group/world access removed. */
  permissionsUpdated?: boolean;
  /** Present for the local secret-bearing .env, never for the value-free template. */
  gitignorePath?: string;
  gitignoreUpdated?: boolean;
}

const ENV_ASSIGNMENT = /^\s*(#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function isolatedGitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Repository-local ignore state is the deploy safety boundary. Do not let
    // an unreadable or owner-specific global config make these probes flaky,
    // and do not rely on a global excludes file to protect project secrets.
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function assignment(line: string): { key: string; commented: boolean; empty: boolean } | undefined {
  const match = line.match(ENV_ASSIGNMENT);
  if (!match) return undefined;
  const rawValue = (match[3] ?? '').trim();
  return {
    key: match[2],
    commented: Boolean(match[1]),
    empty: rawValue === '' || rawValue === '""' || rawValue === "''",
  };
}

function hasImmediateComment(lines: string[], index: number): boolean {
  return index > 0 && /^\s*#\s*Hypervibe:\s*\S/.test(lines[index - 1] ?? '');
}

function normalizedRequirements(requirements: LocalEnvRequirement[]): LocalEnvRequirement[] {
  const byKey = new Map<string, LocalEnvRequirement>();
  for (const requirement of requirements) {
    const key = requirement.key.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || byKey.has(key)) continue;
    const comment = requirement.comment.replace(/[\r\n]+/g, ' ').trim();
    if (!comment) continue;
    byKey.set(key, { key, comment, documentationOnly: requirement.documentationOnly });
  }
  return [...byKey.values()].sort((left, right) => left.key.localeCompare(right.key));
}

function regularFileExists(filePath: string): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return false;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw new Error(
      `Refusing to prepare ${filePath} because Hypervibe could not verify that it is a regular file${code ? ` (${code})` : ''}.`
    );
  }
  if (!stat.isFile()) {
    throw new Error(
      `Refusing to prepare ${filePath} because it is not a regular file. Remove the symlink or other special file and retry Hypervibe.`
    );
  }
  return true;
}

function restrictExistingFileMode(filePath: string, maximumMode: number | undefined): boolean {
  if (maximumMode === undefined || process.platform === 'win32') return false;
  const stat = lstatSync(filePath);
  const currentMode = stat.mode & 0o777;
  const restrictedMode = currentMode & maximumMode;
  if (restrictedMode === currentMode) return false;
  chmodSync(filePath, restrictedMode);
  return true;
}

/**
 * Non-destructively make local configuration requirements fill-in-place.
 * Existing assignments, values, comments, and ordering are retained. Only a
 * missing or stale per-key comment or a missing empty assignment is changed.
 */
export function ensureCommentedEnvFile(
  filePath: string,
  requirements: LocalEnvRequirement[],
  options: { activateEmptyCommentedAssignments?: boolean; createMode?: number } = {}
): RepoEnvFileWrite {
  const normalized = normalizedRequirements(requirements);
  const existed = regularFileExists(filePath);
  const permissionsUpdated = existed
    ? restrictExistingFileMode(filePath, options.createMode)
    : false;
  const existing = existed ? readFileSync(filePath, 'utf8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const lines = existing.length > 0 ? existing.split(/\r?\n/) : [];
  const hadTrailingNewline = existing.endsWith('\n');
  if (hadTrailingNewline) lines.pop();

  const addedKeys: string[] = [];
  const commentedKeys: string[] = [];
  const activatedKeys: string[] = [];

  for (const requirement of normalized) {
    const activateEmpty = options.activateEmptyCommentedAssignments && !requirement.documentationOnly;
    let index = lines.findIndex((line) => {
      const parsed = assignment(line);
      return parsed?.key === requirement.key && !parsed.commented;
    });
    const comment = `# Hypervibe: ${requirement.comment}`;
    if (index < 0 && activateEmpty) {
      index = lines.findIndex((line) => {
        const parsed = assignment(line);
        return parsed?.key === requirement.key && parsed.commented && parsed.empty;
      });
      if (index >= 0) {
        lines[index] = lines[index].replace(/^(\s*)#\s*/, '$1');
        activatedKeys.push(requirement.key);
      }
    }
    if (index < 0 && !activateEmpty) {
      index = lines.findIndex((line) => assignment(line)?.key === requirement.key);
    }
    if (index >= 0) {
      if (hasImmediateComment(lines, index)) {
        if (lines[index - 1] !== comment) {
          lines[index - 1] = comment;
          commentedKeys.push(requirement.key);
        }
      } else {
        lines.splice(index, 0, comment);
        commentedKeys.push(requirement.key);
      }
      continue;
    }

    if (lines.length > 0 && lines.at(-1)?.trim() !== '') {
      lines.push('');
    }
    lines.push(comment, `${requirement.documentationOnly ? '# ' : ''}${requirement.key}=`);
    addedKeys.push(requirement.key);
  }

  if (addedKeys.length > 0 || commentedKeys.length > 0 || activatedKeys.length > 0) {
    regularFileExists(filePath);
    writeFileSync(filePath, `${lines.join(eol)}${eol}`, {
      encoding: 'utf8',
      ...(options.createMode === undefined ? {} : { mode: options.createMode }),
    });
  }

  return {
    path: filePath,
    addedKeys,
    commentedKeys,
    ...(activatedKeys.length > 0 ? { activatedKeys } : {}),
    ...(permissionsUpdated ? { permissionsUpdated: true } : {}),
  };
}

export function assertRepoEnvFilesUntracked(
  root: string,
  fileNames: string[] = ['.env']
): void {
  const protectedNames = protectedRepoEnvFileNames(fileNames);
  assertGitRepositoryRoot(root);
  const tracked = spawnSync('git', ['ls-files', '--', ...protectedNames], {
    cwd: root,
    encoding: 'utf8',
    env: isolatedGitEnvironment(),
  });
  if (tracked.error || tracked.status !== 0) {
    throw new Error(
      'Refusing to prepare local env files because Hypervibe could not verify their git tracking state.'
    );
  }
  const trackedSecretFiles = tracked.stdout
    .split(/\r?\n/)
    .filter(Boolean);
  if (trackedSecretFiles.length > 0) {
    throw new Error(
      `Refusing to prepare local env files because git already tracks ${trackedSecretFiles.join(', ')}. Remove the file from the index without deleting its local value, then retry Hypervibe.`
    );
  }
}

function protectedRepoEnvFileNames(fileNames: string[]): string[] {
  const protectedNames = [...new Set(fileNames)];
  for (const file of protectedNames) {
    if (
      (file !== '.env' && !/^\.env\.[A-Za-z0-9_-]+$/.test(file))
      || file === '.env.example'
    ) {
      throw new Error(
        `Refusing to prepare local env file "${file}" because it is not an exact Hypervibe-generated secret path.`
      );
    }
  }
  return protectedNames;
}

function assertGitRepositoryRoot(root: string): void {
  const repository = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: root,
    encoding: 'utf8',
    env: isolatedGitEnvironment(),
  });
  if (repository.error || repository.status !== 0) {
    throw new Error(
      'Refusing to prepare local env files because Hypervibe could not verify the git repository.'
    );
  }

  const reportedRoot = repository.stdout.trim();
  try {
    if (!reportedRoot || realpathSync(reportedRoot) !== realpathSync(root)) {
      throw new Error('repository root mismatch');
    }
  } catch {
    throw new Error(
      'Refusing to prepare local env files because Hypervibe could not verify the git repository root.'
    );
  }
}

function repoPathIsIgnored(root: string, file: string): boolean {
  const ignored = spawnSync(
    'git',
    ['check-ignore', '--no-index', '--quiet', '--', file],
    { cwd: root, stdio: 'ignore', env: isolatedGitEnvironment() }
  );
  if (ignored.error || (ignored.status !== 0 && ignored.status !== 1)) {
    throw new Error(
      `Refusing to prepare local env files because Hypervibe could not verify whether ${file} is ignored by git.`
    );
  }
  return ignored.status === 0;
}

function assertEnvExampleValueFree(root: string): void {
  const envExamplePath = path.join(root, '.env.example');
  if (!regularFileExists(envExamplePath)) return;
  const nonEmptyKeys = readFileSync(envExamplePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => assignment(line))
    .filter((entry): entry is Exclude<ReturnType<typeof assignment>, undefined> => (
      entry !== undefined && !entry.empty
    ))
    .map((entry) => entry.key);
  if (nonEmptyKeys.length === 0) return;

  throw new Error(
    `Refusing to make .env.example trackable because it contains non-empty assignment(s) for ${[...new Set(nonEmptyKeys)].sort().join(', ')}. Move every value into the gitignored .env, leave the matching .env.example assignments empty, and retry Hypervibe.`
  );
}

function repoEnvIgnoreChanges(
  root: string,
  protectedFileNames: string[] = ['.env']
) {
  const gitignorePath = path.join(root, '.gitignore');
  regularFileExists(gitignorePath);
  const protectedNames = protectedRepoEnvFileNames(protectedFileNames);
  for (const file of protectedNames) {
    regularFileExists(path.join(root, file));
  }
  assertRepoEnvFilesUntracked(root, protectedNames);

  const missingIgnoreRules = protectedNames.filter((file) => !repoPathIsIgnored(root, file));
  const envExampleIgnored = repoPathIsIgnored(root, '.env.example');
  if (envExampleIgnored) {
    assertEnvExampleValueFree(root);
  }

  return { gitignorePath, protectedNames, missingIgnoreRules, envExampleIgnored };
}

/** Validate the files and tracking state, and report paths missing a Git ignore rule. */
export function preflightRepoEnvFiles(root: string, protectedFileNames: string[]): string[] {
  return repoEnvIgnoreChanges(root, protectedFileNames).missingIgnoreRules;
}

export function ensureRepoEnvFilesIgnored(
  root: string,
  protectedFileNames: string[] = ['.env']
): { path: string; updated: boolean } {
  const { gitignorePath, protectedNames, missingIgnoreRules, envExampleIgnored } = repoEnvIgnoreChanges(root, protectedFileNames);
  if (missingIgnoreRules.length === 0 && !envExampleIgnored) return { path: gitignorePath, updated: false };
  const existing = regularFileExists(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  let next = existing;
  if (next && !next.endsWith('\n')) next += '\n';
  if (next.trim() && !next.endsWith('\n\n')) next += '\n';
  next += [
    '# Hypervibe local secrets',
    ...missingIgnoreRules.map((file) => `/${file}`),
    ...(envExampleIgnored ? ['!/.env.example'] : []),
    '',
  ].join('\n');
  if (envExampleIgnored) {
    assertEnvExampleValueFree(root);
  }
  regularFileExists(gitignorePath);
  writeFileSync(gitignorePath, next, 'utf8');

  if (
    protectedNames.some((file) => !repoPathIsIgnored(root, file))
    || repoPathIsIgnored(root, '.env.example')
  ) {
    throw new Error(
      'Refusing to prepare local env files because Hypervibe could not establish a safe git ignore policy.'
    );
  }
  return { path: gitignorePath, updated: true };
}

function joinDestinations(values: string[]): string {
  return [...new Set(values)].sort().join(', ');
}

/**
 * Document spec-declared runtime keys without copying their values. Comments
 * distinguish delegated inputs from generated secrets and spec-owned values.
 * Infrastructure/provider outputs are not inferred or turned into inputs.
 */
export function specLocalEnvRequirements(
  spec: ProjectSpec,
  selectedEnvironmentName?: string
): LocalEnvRequirement[] {
  const requirements: LocalEnvRequirement[] = [];
  const canonicalActionsEnvironment = selectedEnvironmentName
    ? githubActionsCanonicalEnvironment(spec)
    : undefined;

  for (const [key, secret] of Object.entries(spec.secrets)) {
    if (secret.ownership === 'hypervibe') {
      if (selectedEnvironmentName && !secret.environments.includes(selectedEnvironmentName)) continue;
      const destinations = joinDestinations(selectedEnvironmentName ? [selectedEnvironmentName] : secret.environments);
      const comment = `Runtime secret generated by Hypervibe for ${destinations}; keep this entry empty. Local values are not deployment inputs for this key.`;
      requirements.push({ key, comment, templateComment: comment, documentationOnly: true });
      continue;
    }
    const hasGitHubActionsDestination = Boolean(
      secret.githubActions?.repository || secret.githubActions?.environments?.length
    );
    const actionsApplyToSelectedEnvironment = Boolean(
      selectedEnvironmentName
      && canonicalActionsEnvironment === selectedEnvironmentName
      && hasGitHubActionsDestination
    );
    if (
      selectedEnvironmentName
      && !secret.environments.includes(selectedEnvironmentName)
      && !actionsApplyToSelectedEnvironment
    ) continue;
    const runtimeDestinations = secret.environments
      .filter((environment) => !selectedEnvironmentName || environment === selectedEnvironmentName)
      .map((environment) => `${environment} runtime`);
    const actionsDestinations = !selectedEnvironmentName || actionsApplyToSelectedEnvironment
      ? [
        ...(secret.githubActions?.repository ? ['repository GitHub Actions'] : []),
        ...(secret.githubActions?.environments ?? []).map((environment) => `${environment} GitHub Actions`),
      ]
      : [];
    const destinations = joinDestinations([...runtimeDestinations, ...actionsDestinations]);
    requirements.push({
      key,
      comment: `${secret.required ? 'Required' : 'Optional'} delegated secret for ${destinations}; add the value locally, then pass this key to hv_plan through secretRefs.`,
      templateComment: `${secret.required ? 'Required' : 'Optional'} delegated secret for ${destinations}; keep this template empty and place the value only in the gitignored .env before passing this key to hv_plan through secretRefs.`,
    });
  }

  const ordinaryDestinations = new Map<string, string[]>();
  for (const [name, environment] of Object.entries(spec.environments)) {
    if (selectedEnvironmentName && name !== selectedEnvironmentName) continue;
    for (const key of Object.keys(environment.envVars)) {
      ordinaryDestinations.set(key, [...(ordinaryDestinations.get(key) ?? []), name]);
    }
  }
  for (const [key, destinations] of ordinaryDestinations) {
    const comment = `Runtime value declared in the spec for ${joinDestinations(destinations)}; keep this entry empty to use the reviewed spec value.`;
    requirements.push({ key, comment, templateComment: comment, documentationOnly: true });
  }
  if (selectedEnvironmentName) {
    for (const issue of environmentVariableCoverage(spec).issues) {
      if (issue.reason !== 'missing_environment' || issue.environment !== selectedEnvironmentName) continue;
      const comment = `Runtime key declared for related services in ${joinDestinations(issue.declaredIn)}; not managed here. Keep empty; existing live values and ownership are preserved.`;
      requirements.push({ key: issue.key, comment, templateComment: comment, documentationOnly: true });
    }
  }

  // Environment files document scoped runtime keys. Explicit
  // deploy inputs stay in the base file until the deploy loader copies a
  // selected non-empty value, so a generated blank cannot mask it.
  if (selectedEnvironmentName) return requirements;

  const envFileDestinations = new Map<string, string[]>();
  for (const [environmentName, environment] of Object.entries(spec.environments)) {
    if (!environment.envFile || environment.envFile.mode === 'off') continue;
    for (const key of environment.envFile.include) {
      if (environment.envFile.exclude.includes(key)) continue;
      const destinations = envFileDestinations.get(key) ?? [];
      destinations.push(environmentName);
      envFileDestinations.set(key, destinations);
    }
  }
  for (const [key, destinations] of envFileDestinations) {
    const environments = joinDestinations(destinations);
    requirements.push({
      key,
      comment: `Explicit deploy input for ${environments}; add the local value here or override it in .env.${destinations.sort()[0]}.`,
      templateComment: `Explicit deploy input for ${environments}; keep this template empty and place the value only in the gitignored .env or its private .env.${destinations.sort()[0]} override.`,
    });
  }

  return requirements;
}

export function ensureRepoLocalEnv(
  root: string,
  requirements: LocalEnvRequirement[]
): RepoEnvFileWrite {
  // Establish the repository safety boundary before creating or changing the
  // fill-in credential file, so a partial write cannot leave secrets trackable.
  const gitignore = ensureRepoEnvFilesIgnored(root);
  return {
    ...ensureCommentedEnvFile(path.join(root, '.env'), requirements, {
      activateEmptyCommentedAssignments: true,
      createMode: 0o600,
    }),
    gitignorePath: gitignore.path,
    gitignoreUpdated: gitignore.updated,
  };
}

export function ensureRepoEnvironmentLocalEnv(
  root: string,
  environmentName: string,
  requirements: LocalEnvRequirement[]
): RepoEnvFileWrite {
  const fileName = `.env.${environmentName}`;
  const gitignore = ensureRepoEnvFilesIgnored(root, ['.env', fileName]);
  const filePath = path.join(root, fileName);
  const write = ensureCommentedEnvFile(filePath, requirements, {
    activateEmptyCommentedAssignments: true,
    createMode: 0o600,
  });
  if (!regularFileExists(filePath)) {
    writeFileSync(filePath, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  }
  return {
    ...write,
    gitignorePath: gitignore.path,
    gitignoreUpdated: gitignore.updated,
  };
}

export function ensureRepoEnvTemplate(
  root: string,
  requirements: LocalEnvRequirement[]
): RepoEnvFileWrite {
  const templateRequirements = requirements.map((requirement) => ({
    key: requirement.key,
    documentationOnly: requirement.documentationOnly,
    comment: requirement.templateComment
      ?? 'Required by Hypervibe; keep this template empty and place the value only in the gitignored .env.',
  }));
  return ensureCommentedEnvFile(path.join(root, '.env.example'), templateRequirements);
}

export interface RepoEnvFileRemoval {
  path: string;
  removed: boolean;
  /** Keys that still hold a value; present when the file was left in place because of them. */
  keptValues?: string[];
}

/**
 * An environment that has left the spec no longer needs its private `.env.<name>` file. A file with
 * only empty slots is deleted. One that still holds values is deleted only when the caller says the
 * environment itself was destroyed; otherwise it is left and the keys are named, because those values
 * may exist nowhere else. Returns undefined when there is no such file.
 */
export function removeRepoEnvironmentLocalEnv(
  root: string,
  environmentName: string,
  options?: { evenWithValues?: boolean }
): RepoEnvFileRemoval | undefined {
  // The name becomes part of a path; anything that could step outside the repository is not looked for.
  if (!/^[A-Za-z0-9_-]+$/.test(environmentName)) return undefined;
  const filePath = path.join(root, `.env.${environmentName}`);
  if (!regularFileExists(filePath)) return undefined;
  const keptValues = readFileSync(filePath, 'utf8').split(/\r?\n/)
    .map(assignment)
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry && !entry.commented && !entry.empty))
    .map((entry) => entry.key);
  if (keptValues.length > 0 && !options?.evenWithValues) return { path: filePath, removed: false, keptValues };
  rmSync(filePath);
  return { path: filePath, removed: true };
}
