import { startCreateAttempt } from './create-attempt.js';
import { recordMigrationOwnership } from './migration-ownership.js';
import { declarationOutputName, legacyProjectDeclarations, previousProjectMappings } from './project-declarations.js';
import { recordStateWrite } from './state-write.js';
import { environmentRetirementMappings, type AppliedDeclarations } from './environment-retirement.js';
import fs from 'fs';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import path from 'path';
import type {
  EngineActionSegment,
  EngineAuthentication,
  EngineConfiguration,
  EngineRetirementScope,
  EngineSegmentResult,
  EngineStateIdentity,
  InfrastructureEngineBackend,
} from '../../../domain/ports/infrastructure-engine.port.js';
import {
  boundDiagnosticSummary,
  classifyHttpFailure,
  failureDiagnostic,
  isValidFailureAddress,
  type FailureAddressEntry,
  type FailureCategory,
  type FailureDiagnostic,
} from '../../../domain/errors/failure-diagnostic.js';
import type { PlanAction } from '../../../domain/plan/plan.types.js';
import { getDataDir, hardenPrivateFile, PRIVATE_FILE_MODE } from '../../storage/paths.js';
import { interpretApplyEvents, parseEnginePlan, translateEnginePlan } from './plan-mapping.js';
import { redactEngineOutput, runTofu, projectStateLineage, stateContentsDigest, transferDestination, transferPrivateState, verifyEngineVersion, type TofuCommand, type TofuRunResult } from './runner.js';
import { classifyCloudOrgPolicyDiagnostics, enrichCloudOrgPolicyDiagnostics } from './gcp-org-diagnostics.js';
import { OPENTOFU_VERSION } from './versions.js';
import {
  configurationDigest,
  encryptionEnvironment,
  engineStatePaths,
  ensureEngineStateDirectories,
  fileDigest,
  loadOrCreateStatePassphrase,
  materializeWorkingDirectory,
  type EngineSecretCipher,
} from './workspace.js';

export interface OpenTofuEngineOptions {
  binary: string;
  cipher: EngineSecretCipher;
  dataDir?: string;
  appliedDeclarations?: AppliedDeclarations;
  projectOwnsSharedPartition?: (state: EngineStateIdentity) => boolean;
  /** Shared provider download cache; contains only checksum-verified public plugins. */
  pluginCacheDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type EngineStepFailure = {
  ok: false;
  stage: string;
  error: string;
  diagnostic?: FailureDiagnostic;
};
type PreparedWorkspace = { directory: string; env: Record<string, string>; redact: string[] };

export interface EnginePlanResult {
  ok: true;
  segmentId: string;
  actions: PlanAction[];
  blockers: string[];
  /** State addresses OpenTofu would delete that no declared resource maps. */
  unmanagedDeletes: string[];
  planFile: string;
  segment: Omit<EngineActionSegment, 'addresses'>;
}

interface ParsedTofuDiagnosticEvent {
  address?: string;
  summary: string;
  detail?: string;
}

const MAX_DIAGNOSTICS_PER_ADDRESS = 10;
const MAX_DIAGNOSTIC_ADDRESS_BUCKETS = 50;

/**
 * Only allow resource addresses that match strict syntax AND contain neither
 * exact supplied secret values nor secret-shaped patterns (OWASP A09).
 */
function safeDiagnosticAddress(address: unknown, redact: string[]): string | undefined {
  if (typeof address !== 'string' || !isValidFailureAddress(address)) return undefined;
  return redactEngineOutput(address, redact) === address ? address : undefined;
}

function parseTofuErrorEvents(stdout: string, redact: string[]): ParsedTofuDiagnosticEvent[] {
  const events: ParsedTofuDiagnosticEvent[] = [];
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as {
        type?: string;
        diagnostic?: { severity?: string; summary?: string; detail?: string; address?: string };
      };
      if (event.type === 'diagnostic' && event.diagnostic?.severity === 'error') {
        const summary = redactEngineOutput(event.diagnostic.summary ?? '', redact);
        const detail = event.diagnostic.detail ? redactEngineOutput(event.diagnostic.detail, redact) : undefined;
        const address = safeDiagnosticAddress(event.diagnostic.address, redact);
        events.push({ ...(address ? { address } : {}), summary, ...(detail ? { detail } : {}) });
      }
    } catch { /* not a JSON diagnostic event */ }
  }
  return events;
}

function extractHttpStatusFromText(text: string): number | undefined {
  const match = /\b(?:googleapi:\s*Error|HTTP(?:\/\d(?:\.\d)?)?|status(?:\s+code)?|StatusCode|Error\s+Code)\s*[:=]?\s*(401|403|404|408|409|429|500|502|503|504)\b/i.exec(text);
  return match ? Number(match[1]) : undefined;
}

function classifyTofuErrorText(
  text: string,
  run: Pick<TofuRunResult, 'interrupted'>,
  operation: string
): { category: FailureCategory; httpStatus?: number; providerCode?: string } {
  if (run.interrupted === 'timeout') return { category: 'timeout' };
  if (run.interrupted === 'cancelled') return { category: 'cancelled' };
  const policy = text ? classifyCloudOrgPolicyDiagnostics([text], operation)[0] : undefined;
  if (policy) {
    return {
      category: 'policy',
      ...(policy.httpStatus !== undefined ? { httpStatus: policy.httpStatus } : {}),
      ...(policy.providerCode ? { providerCode: policy.providerCode } : {}),
    };
  }
  const httpStatus = extractHttpStatusFromText(text);
  if (httpStatus === 429 || /\brate.?limit|TooManyRequests|RESOURCE_EXHAUSTED|Throttling\b/i.test(text)) {
    return { category: 'rate_limit', ...(httpStatus !== undefined ? { httpStatus } : {}) };
  }
  if (httpStatus === 401 || httpStatus === 403 || /\bPERMISSION_DENIED|AccessDenied|Unauthorized|AuthorizationFailed\b/i.test(text)) {
    return { category: 'authorization', ...(httpStatus !== undefined ? { httpStatus } : {}) };
  }
  if (NETWORK_ERROR.test(text)) {
    return { category: 'network', ...(httpStatus !== undefined ? { httpStatus } : {}) };
  }
  if (httpStatus !== undefined) {
    return { category: classifyHttpFailure(httpStatus), httpStatus };
  }
  if (/\bNotFound|NoSuchEntity|does not exist\b/i.test(text)) {
    return { category: 'not_found' };
  }
  return { category: 'execution' };
}

function normalizeStageName(stage: string): string {
  const normalized = stage.trim().toLowerCase().replace(/[^a-z0-9_ -]+/g, ' ').trim();
  return /^[a-z][a-z0-9_ -]{0,63}$/.test(normalized) ? normalized : 'execution';
}

function normalizedInterrupted(value: TofuRunResult['interrupted']): 'timeout' | 'cancelled' | undefined {
  return value === 'timeout' || value === 'cancelled' ? value : undefined;
}

function failure(stage: string, run: TofuRunResult, redact: string[] = []): EngineStepFailure {
  const interrupted = normalizedInterrupted(run.interrupted);
  const reason = interrupted === 'timeout'
    ? 'timed out'
    : interrupted === 'cancelled'
      ? 'was cancelled'
      : `exited with ${run.exitCode}`;
  // Machine-readable runs (apply -json) report errors as diagnostics; progress lines are noise.
  const events = parseTofuErrorEvents(run.stdout, redact);
  const errors = events.map((event) =>
    `${event.address ? `${event.address}: ` : ''}${event.summary}${event.detail ? ` (${event.detail})` : ''}`
  );
  const detail = redactEngineOutput(
    errors.length ? errors.join('\n') : (run.stderr || run.stdout).trim().split('\n').slice(-20).join('\n'),
    redact
  );
  const safeStage = normalizeStageName(stage);
  const classified = classifyTofuErrorText(detail, { interrupted }, safeStage);
  const addresses: FailureAddressEntry[] = [];
  const seenAddresses = new Set<string>();
  for (const event of events) {
    if (!event.address || seenAddresses.has(event.address) || addresses.length >= 50) continue;
    seenAddresses.add(event.address);
    addresses.push({ address: event.address, reason: 'failed' });
  }
  const summary = boundDiagnosticSummary(
    events[0]?.summary || (detail ? detail.split('\n')[0] : `OpenTofu ${stage} ${reason}.`)
  );
  const diagnostic = failureDiagnostic({
    category: classified.category,
    provider: 'opentofu',
    operation: safeStage,
    stage: safeStage,
    ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
    ...(classified.providerCode ? { providerCode: classified.providerCode } : {}),
    ...(typeof run.exitCode === 'number' ? { exitCode: run.exitCode } : {}),
    ...(interrupted ? { interrupted } : {}),
    ...(run.truncated ? { truncated: true as const } : {}),
    ...(addresses.length > 0 ? { addresses } : {}),
    ...(summary ? { summary } : {}),
  });
  return { ok: false, stage, error: `OpenTofu ${stage} ${reason}.${detail ? `\n${detail}` : ''}`, diagnostic };
}

/**
 * Managed resource addresses recorded in `tofu show -json` state, with taint markers.
 * Undefined when the document cannot be parsed: unreadable state is no evidence, and
 * must never be read as "nothing exists".
 */
export function stateAddresses(json: string): Map<string, { tainted: boolean }> | undefined {
  const result = new Map<string, { tainted: boolean }>();
  const visit = (module: { resources?: Array<{ address?: string; mode?: string; tainted?: boolean }>; child_modules?: unknown[] } | undefined) => {
    for (const resource of module?.resources ?? []) {
      if (resource.address && resource.mode !== 'data') result.set(resource.address, { tainted: resource.tainted === true });
    }
    for (const child of module?.child_modules ?? []) visit(child as never);
  };
  try {
    visit((JSON.parse(json) as { values?: { root_module?: never } }).values?.root_module);
  } catch { return undefined; }
  return result;
}

/** Node 22 exposes the original token even when JSON.parse rounded the value. */
export function exactIntegerField(field: string) {
  return (key: string, value: unknown, context?: { source?: string }) => {
    if (key !== field || typeof value !== 'number') return value;
    if (!context?.source || !/^[0-9]+$/.test(context.source)) throw new Error('Expected an exact provider identifier.');
    return context.source;
  };
}

export class OpenTofuEngine {
  constructor(private readonly options: OpenTofuEngineOptions) {}

  private async prepare(params: {
    backend: InfrastructureEngineBackend;
    configuration: EngineConfiguration;
    auth: EngineAuthentication;
    state?: EngineStateIdentity;
  }, reviewedTransferSource = false): Promise<
    | ({ ok: true } & PreparedWorkspace)
    | EngineStepFailure
  > {
    const engineRoot = path.join(this.options.dataDir ?? getDataDir(), 'engine');
    const version = await verifyEngineVersion(this.options.binary, path.dirname(this.options.binary));
    if (!version.ok) return { ok: false, stage: 'version', error: version.error, diagnostic: version.diagnostic };

    let env = { ...params.auth.env };
    const redact = [...params.auth.redact];
    let statePath: string | undefined;
    const projectState = params.state && params.auth.projectState?.(params.state);
    if (!projectState && !reviewedTransferSource && params.state?.partition === 'project-shared' && this.options.projectOwnsSharedPartition?.(params.state)) {
      return { ok: false, stage: 'project state', error: 'Another environment uses project-managed state for this shared infrastructure. Set hosting.managementState to project for this environment and finish its reviewed plan and apply before changing shared resources.' };
    }
    const session = projectState && params.auth.projectSession?.(projectState.backend, params.configuration);
    if (session) Object.assign(env, session.env);
    if (params.state) {
      const paths = engineStatePaths(params.state, this.options.dataDir);
      ensureEngineStateDirectories(paths);
      if (projectState) {
        env.TF_ENCRYPTION = projectState.encryption;
      } else {
        const passphrase = loadOrCreateStatePassphrase(paths, this.options.cipher);
        redact.push(passphrase);
        env = { ...env, ...encryptionEnvironment(passphrase) };
        statePath = paths.statePath;
      }
      redact.push(env.TF_ENCRYPTION!);
    }
    if (this.options.pluginCacheDir) env.TF_PLUGIN_CACHE_DIR = this.options.pluginCacheDir;
    const directory = materializeWorkingDirectory({
      parent: path.join(engineRoot, 'work'),
      configuration: session?.configuration ?? params.configuration,
      requirements: params.backend.providerRequirements,
      statePath, projectBackend: projectState?.backend,
    });
    const init = await this.run({ kind: 'init' }, directory, env, redact);
    if (init.exitCode !== 0) {
      fs.rmSync(directory, { recursive: true, force: true });
      return failure('init', init, redact);
    }
    if (projectState?.lineage) {
      let observedLineage: string | null;
      try {
        observedLineage = await projectStateLineage(this.options.binary, { directory, env });
      } catch {
        fs.rmSync(directory, { recursive: true, force: true });
        return {
          ok: false,
          stage: 'project state',
          error: 'The cloud state is missing or its lineage differs from the committed project binding. Check the versioned project store before planning changes.',
          diagnostic: failureDiagnostic({
            category: 'execution',
            provider: 'opentofu',
            operation: 'project state',
            stage: 'project state',
            summary: 'Cloud state lineage could not be read from the project store.',
          }),
        };
      }
      if (observedLineage !== projectState.lineage) {
        fs.rmSync(directory, { recursive: true, force: true });
        return {
          ok: false,
          stage: 'project state',
          error: 'The cloud state is missing or its lineage differs from the committed project binding. Check the versioned project store before planning changes.',
          diagnostic: failureDiagnostic({
            category: 'drift',
            provider: 'opentofu',
            operation: 'project state',
            stage: 'project state',
            summary: 'Cloud state is missing or its lineage differs from the committed project binding.',
          }),
        };
      }
    }
    return { ok: true, directory, env, redact };
  }

  private run(command: TofuCommand, directory: string, env: Record<string, string>, redact: string[]): Promise<TofuRunResult> {
    return runTofu(command, {
      binary: this.options.binary,
      workingDirectory: directory,
      env,
      redact,
      timeoutMs: this.options.timeoutMs,
      signal: this.options.signal,
    });
  }

  private async projectState<T>(prepared: PreparedWorkspace, project: (state: unknown) => T, integerKey?: string):
    Promise<{ ok: true; present: true; value: T } | EngineStepFailure> {
    const observed = await this.run({ kind: 'show-state' }, prepared.directory, prepared.env, prepared.redact);
    if (observed.exitCode !== 0) return failure('state inspection', observed, prepared.redact);
    try {
      if (observed.interrupted || observed.truncated) throw new Error();
      const state = JSON.parse(observed.stdout, integerKey ? exactIntegerField(integerKey) : undefined) as { format_version?: unknown };
      if (typeof state?.format_version !== 'string' || !state.format_version.startsWith('1.')) throw new Error();
      return { ok: true, present: true, value: project(state) };
    } catch {
      const category = observed.interrupted === 'timeout'
        ? 'timeout'
        : observed.interrupted === 'cancelled'
          ? 'cancelled'
          : 'invalid_response';
      return {
        ok: false,
        stage: 'state inspection',
        error: 'Engine state could not be projected safely. Preserve it and resolve the observation failure before continuing.',
        diagnostic: failureDiagnostic({
          category,
          provider: 'opentofu',
          operation: 'state inspection',
          stage: 'state inspection',
          ...(observed.interrupted ? { interrupted: observed.interrupted } : {}),
          ...(observed.truncated ? { truncated: true as const } : {}),
          summary: 'Engine state output was incomplete or invalid.',
        }),
      };
    }
  }

  /** Project private state without exporting the raw document or its secret values. */
  async inspectState<T>(params: {
    backend: InfrastructureEngineBackend; configuration: EngineConfiguration;
    auth: EngineAuthentication; state: EngineStateIdentity;
    project: (state: unknown) => T;
    /** A provider ID emitted as a JSON number can exceed JavaScript integer precision. */
    exactIntegerField?: string;
  }): Promise<{ ok: true; present: false } | { ok: true; present: true; value: T } | EngineStepFailure> {
    const paths = engineStatePaths(params.state, this.options.dataDir ?? getDataDir());
    // This describes local state availability, never provider resource absence.
    if (!params.auth.projectState?.(params.state) && !fs.existsSync(paths.statePath)) return { ok: true, present: false };
    const prepared = await this.prepare(params);
    if (!prepared.ok) return prepared;
    try {
      if (params.auth.projectState?.(params.state)) {
        const lineage = await projectStateLineage(this.options.binary, prepared).catch(() => undefined);
        if (lineage === undefined) return { ok: false, stage: 'state inspection', error: 'The project state could not be read.' };
        if (lineage === null) return { ok: true, present: false };
      }
      return await this.projectState(prepared, params.project, params.exactIntegerField);
    } finally {
      fs.rmSync(prepared.directory, { recursive: true, force: true });
    }
  }

  async reviewMigrationOwnership(params: { backend: InfrastructureEngineBackend; auth: EngineAuthentication; state: EngineStateIdentity; scope: EngineRetirementScope }):
    Promise<{ ok: true; digest?: string } | EngineStepFailure> {
    const paths = engineStatePaths(params.state, this.options.dataDir);
    const inspected = await this.inspectState({ ...params, auth: { ...params.auth, projectState: undefined }, configuration: {files:{},resources:{}},
      project: raw => this.options.appliedDeclarations && legacyProjectDeclarations(raw, params.state, params.scope, paths.plans, this.options.appliedDeclarations) });
    if (!inspected.ok) return inspected;
    return { ok: true, ...(inspected.present && inspected.value && { digest: canonicalJsonSha256(inspected.value) }) };
  }

  /** Transfer only this reviewed engine partition. OpenTofu reads the old encrypted
   * file locally and writes with the project's key. The original stays intact.
   * Native state push refuses conflicting lineage or serial; never force it. */
  async migrateProjectState(params: {
    backend: InfrastructureEngineBackend; auth: EngineAuthentication; state: EngineStateIdentity; sourceDigest: string; scope?: EngineRetirementScope; ownershipDigest?: string;
  }): Promise<{ ok: true; lineage: string } | EngineStepFailure> {
    const fail = (error: string): EngineStepFailure => ({ ok: false, stage: 'project state transfer', error });
    const remote = params.auth.projectState?.(params.state);
    if (!remote) return fail('The approved project state destination is unavailable.');
    const paths = engineStatePaths(params.state, this.options.dataDir);
    const unchanged = () => hardenPrivateFile(paths.statePath) && fileDigest(paths.statePath) === params.sourceDigest;
    if (!unchanged()) return fail('The local engine state changed. Preview its transfer again.');
    const configuration = { files: {}, resources: {} };
    const source = await this.prepare({ ...params, configuration, auth: { ...params.auth, projectState: undefined } }, true);
    if (!source.ok) return source;
    try {
      const original = await this.projectState(source, raw => raw as { values?: {outputs?: Record<string, {value: unknown; type: unknown; sensitive?: boolean}>} });
      if (!original.ok) return original;
      const evidence = params.scope && this.options.appliedDeclarations && legacyProjectDeclarations(original.value, params.state, params.scope, paths.plans, this.options.appliedDeclarations);
      if ((evidence && canonicalJsonSha256(evidence)) !== params.ownershipDigest) return fail('The previously applied workload declarations changed. Preview the transfer again.');
      const snapshot = evidence ? await recordMigrationOwnership({ binary: this.options.binary, source, statePath: paths.statePath,
        evidence, backend: params.backend }) : source;
      if (!snapshot) return fail('The original workload evidence could not be recorded without changing existing resources or outputs. Review this environment on the original installation.');
      if (evidence && await stateContentsDigest(this.options.binary, snapshot, declarationOutputName) !== await stateContentsDigest(this.options.binary, source, declarationOutputName)) {
        return fail('The ownership review would change existing private state. The original was preserved.');
      }
      const desired = await stateContentsDigest(this.options.binary, snapshot);
      const lineage = await projectStateLineage(this.options.binary, snapshot);
      if (!lineage) return fail('The reviewed source state could not be verified.');
      const destination = await this.prepare({ ...params, configuration });
      if (!destination.ok) return destination;
      try {
        const read = () => transferDestination(this.options.binary, destination).catch(() => undefined);
        const before = await read();
        if (!before) return fail('The destination state could not be read. Check access before retrying the transfer.');
        if (before.digest === desired && unchanged()) return { ok: true, lineage };
        if (!before.empty) return fail('The destination already contains different infrastructure state. Its contents were preserved.');
        const pushed = await transferPrivateState(this.options.binary, snapshot, destination, unchanged);
        if (pushed === lineage && (await read())?.digest === desired && unchanged()) return { ok: true, lineage };
        return fail('The project state could not be verified against the reviewed source. Check its cloud access and version history. The local state has been preserved.');
      } finally { fs.rmSync(destination.directory, { recursive: true, force: true }); }
    } catch {
      return fail('The reviewed infrastructure state could not be verified. Preserve the original and check its state history before retrying.');
    } finally { fs.rmSync(source.directory, { recursive: true, force: true }); }
  }

  /** Clear a failed-create marker on one reviewed root resource. The caller holds the setup lock
   * and supplies its provider-specific identity check for both state reads. No cloud apply runs. */
  async recoverTaintedResource(params: {
    backend: InfrastructureEngineBackend; configuration: EngineConfiguration;
    auth: EngineAuthentication; state: EngineStateIdentity;
    address: string; stateDigest: string; verifyResource: (state: unknown, expectedTainted: boolean) => boolean;
  }): Promise<{ ok: true } | EngineStepFailure> {
    const fail = (error: string): EngineStepFailure => ({ ok: false, stage: 'state recovery', error });
    if (!/^[A-Za-z_][\w-]*\.[A-Za-z_][\w-]*$/.test(params.address) || !Object.hasOwn(params.configuration.resources, params.address)) {
      return fail('The approved recovery address must be a declared root resource.');
    }
    const paths = engineStatePaths(params.state, this.options.dataDir);
    const matchesReview = () => hardenPrivateFile(paths.statePath) && fileDigest(paths.statePath) === params.stateDigest;
    const changed = 'The local state no longer matches the recovery preview. Preview the current state again.';
    const resourceId = (state: unknown, expectedTainted: boolean): string | undefined => {
      type Resource = { address: string; mode?: string; tainted?: boolean; deposed_key?: string; values?: { id?: unknown } };
      const root = (state as { values?: { root_module?: { resources?: Resource[] } } }).values?.root_module;
      const matches = root?.resources?.filter(row => row.address === params.address);
      const row = matches?.length === 1 ? matches[0] : undefined;
      const id = row?.values?.id;
      if (row?.mode === 'managed' && row.deposed_key === undefined && (row.tainted ?? false) === expectedTainted
          && typeof id === 'string' && id && params.verifyResource(state, expectedTainted)) return id;
      return undefined;
    };
    try {
      if (!matchesReview()) return fail(changed);
      const prepared = await this.prepare(params);
      if (!prepared.ok) return prepared;
      try {
        const before = await this.projectState(prepared, state => resourceId(state, true));
        if (!before.ok || !before.value) return fail('The approved resource and its failed-create marker could not be verified.');
        if (!matchesReview()) return fail(changed);
        recordStateWrite(paths);
        if (!matchesReview()) return fail(changed);
        // A lost response can follow a successful state write. Settle from the durable state.
        const cleared = await this.run({ kind: 'untaint', address: params.address }, prepared.directory, prepared.env, prepared.redact).catch(() => undefined);
        if (!hardenPrivateFile(paths.statePath)) return fail('OpenTofu could not find the state after the repair. Check the resource in the cloud before retrying.');
        const after = await this.projectState(prepared, state => resourceId(state, false));
        if (!after.ok || after.value !== before.value) {
          const reason = cleared && cleared.exitCode !== 0 ? failure('state recovery', cleared).error + ' ' : '';
          return fail(reason + 'The recovered resource could not be verified. Preview its current state before retrying.');
        }
        return { ok: true };
      } finally {
        fs.rmSync(prepared.directory, { recursive: true, force: true });
      }
    } catch {
      return fail('The private state recovery could not be verified. Preview its current state before retrying.');
    }
  }

  /** Validates generated configuration without credentials or state. */
  async validate(backend: InfrastructureEngineBackend, configuration: EngineConfiguration): Promise<{ ok: true } | EngineStepFailure> {
    const prepared = await this.prepare({ backend, configuration, auth: { env: {}, redact: [] } });
    if (!prepared.ok) return prepared;
    try {
      const result = await this.run({ kind: 'validate' }, prepared.directory, prepared.env, prepared.redact);
      return result.exitCode === 0 ? { ok: true } : failure('validate', result, prepared.redact);
    } finally {
      fs.rmSync(prepared.directory, { recursive: true, force: true });
    }
  }

  /**
   * Read-only authentication check: plans a configuration containing only
   * data sources and reads its outputs from the saved plan. No state is
   * written and no resource can be created.
   */
  async probeAuthentication(params: {
    backend: InfrastructureEngineBackend;
    projectId: string;
    auth: EngineAuthentication;
  }): Promise<{ ok: true; outputs: Record<string, unknown> } | EngineStepFailure> {
    const configuration = params.backend.buildAuthenticationProbe({ projectId: params.projectId });
    if (Object.keys(configuration.resources).length > 0) {
      return { ok: false, stage: 'probe', error: 'Authentication probe must not declare managed resources.' };
    }
    const prepared = await this.prepare({ backend: params.backend, configuration, auth: params.auth });
    if (!prepared.ok) return prepared;
    try {
      const plan = await this.run({ kind: 'plan', out: 'probe.tfplan' }, prepared.directory, prepared.env, prepared.redact);
      // -detailed-exitcode: 0 = no changes, 2 = changes (outputs count as changes).
      if (plan.exitCode !== 0 && plan.exitCode !== 2) return failure('authentication check', plan, prepared.redact);
      const shown = await this.run({ kind: 'show-plan', planFile: 'probe.tfplan' }, prepared.directory, prepared.env, prepared.redact);
      if (shown.exitCode !== 0) return failure('authentication check', shown, prepared.redact);
      const document = JSON.parse(shown.stdout) as { planned_values?: { outputs?: Record<string, { value?: unknown }> }; resource_changes?: unknown[] };
      const mutating = (document.resource_changes ?? []).filter((change) =>
        (change as { mode?: string }).mode !== 'data');
      if (mutating.length) return { ok: false, stage: 'probe', error: 'Authentication probe unexpectedly proposed resource changes.' };
      const outputs = Object.fromEntries(Object.entries(document.planned_values?.outputs ?? {})
        .map(([key, value]) => [key, value.value]));
      return { ok: true, outputs };
    } finally {
      fs.rmSync(prepared.directory, { recursive: true, force: true });
    }
  }

  /**
   * Creates an encrypted saved plan for one environment state and translates
   * it into Hypervibe actions. The saved plan and its configuration are
   * persisted under the state directory so hv_apply executes exactly what was
   * reviewed.
   */
  async plan(params: {
    backend: InfrastructureEngineBackend;
    configuration: EngineConfiguration;
    auth: EngineAuthentication;
    state: EngineStateIdentity;
    planId: string;
    destroy?: boolean;
    retirementScope?: EngineRetirementScope;
    /** Inspect the complete private plan in memory before any review artifact is saved. */
    verifyPlannedChanges?: (shownPlan: unknown) => boolean;
  }): Promise<EnginePlanResult | EngineStepFailure> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(params.planId)) {
      return { ok: false, stage: 'plan', error: 'Engine plan id contains unsupported characters.' };
    }
    const prepared = await this.prepare(params);
    if (!prepared.ok) return prepared;
    try {
      const plan = await this.run({ kind: 'plan', out: 'saved.tfplan', destroy: params.destroy }, prepared.directory, prepared.env, prepared.redact);
      if (plan.exitCode !== 0 && plan.exitCode !== 2) return failure('plan', plan, prepared.redact);
      const shown = await this.run({ kind: 'show-plan', planFile: 'saved.tfplan' }, prepared.directory, prepared.env, prepared.redact);
      if (shown.exitCode !== 0) return failure('plan inspection', shown, prepared.redact);
      if (shown.truncated || shown.interrupted) {
        const category = shown.interrupted === 'timeout'
          ? 'timeout'
          : shown.interrupted === 'cancelled'
            ? 'cancelled'
            : 'invalid_response';
        return {
          ok: false,
          stage: 'plan inspection',
          error: 'OpenTofu did not return a complete plan for review.',
          diagnostic: failureDiagnostic({
            category,
            provider: 'opentofu',
            operation: 'plan',
            stage: 'plan inspection',
            ...(shown.interrupted ? { interrupted: shown.interrupted } : {}),
            ...(shown.truncated ? { truncated: true as const } : {}),
            summary: 'OpenTofu plan inspection output was incomplete.',
          }),
        };
      }
      let planDocument: { format_version?: unknown };
      let parsed: ReturnType<typeof parseEnginePlan>;
      try {
        // Output from the runner has the supplied secrets redacted. Neither values nor
        // errors from a private review may cross the engine result boundary.
        const decoded = JSON.parse(shown.stdout) as { format_version?: unknown };
        if (
          !decoded
          || typeof decoded !== 'object'
          || (decoded.format_version !== undefined
            && (typeof decoded.format_version !== 'string' || !decoded.format_version.startsWith('1.')))
        ) {
          throw new Error('invalid plan shape');
        }
        planDocument = decoded;
        parsed = parseEnginePlan(shown.stdout);
      } catch {
        return {
          ok: false,
          stage: 'plan inspection',
          error: 'OpenTofu did not return a valid machine-readable plan for review.',
          diagnostic: failureDiagnostic({
            category: 'invalid_response',
            provider: 'opentofu',
            operation: 'plan',
            stage: 'plan inspection',
            summary: 'OpenTofu plan inspection output was not valid JSON.',
          }),
        };
      }
      if (params.verifyPlannedChanges) {
        let verified = false;
        try {
          if (typeof planDocument.format_version === 'string' && planDocument.format_version.startsWith('1.')) {
            verified = params.verifyPlannedChanges(planDocument) === true;
          }
        } catch {
          verified = false;
        }
        if (!verified) {
          return {
            ok: false,
            stage: 'plan review',
            error: 'The saved engine plan does not match the reviewed change.',
            diagnostic: failureDiagnostic({
              category: 'drift',
              provider: 'opentofu',
              operation: 'plan',
              stage: 'plan review',
              summary: 'The saved engine plan does not match the reviewed change.',
            }),
          };
        }
      }

      const paths = engineStatePaths(params.state, this.options.dataDir);
      const recovered = params.retirementScope && this.options.appliedDeclarations && !params.destroy
        ? environmentRetirementMappings({ configuration: params.configuration, state: params.state, scope: params.retirementScope,
          plans: paths.plans, shown: shown.stdout, applied: this.options.appliedDeclarations })
        : {};
      const previous = params.auth.projectState?.(params.state) ? previousProjectMappings(shown.stdout, params.state, params.retirementScope) : {};
      const configuration = { ...params.configuration, resources: { ...previous, ...recovered, ...params.configuration.resources } };
      const planFile = path.join(paths.plans, `${params.planId}.tfplan`);
      fs.copyFileSync(path.join(prepared.directory, 'saved.tfplan'), planFile);
      fs.chmodSync(planFile, PRIVATE_FILE_MODE);
      fs.writeFileSync(path.join(paths.plans, `${params.planId}.config.json`),
        JSON.stringify(configuration), { mode: PRIVATE_FILE_MODE });

      const projectState = params.auth.projectState?.(params.state);
      const segment = {
        ...(projectState ? { projectStateDigest: canonicalJsonSha256(projectState) } : {}),
        id: `opentofu:${params.planId}`,
        engine: 'opentofu' as const,
        planDigest: fileDigest(planFile),
        configurationDigest: configurationDigest(params.configuration),
        engineVersion: OPENTOFU_VERSION,
        providerVersions: Object.fromEntries(Object.values(params.backend.providerRequirements)
          .map((requirement) => [requirement.source, requirement.version])),
      };
      const translation = translateEnginePlan({
        environmentState: params.state.partition === 'environment',
        provider: params.backend.provider,
        parsed,
        configuration,
        segment,
      });
      return { ok: true, segmentId: segment.id, planFile, segment, ...translation };
    } finally {
      fs.rmSync(prepared.directory, { recursive: true, force: true });
    }
  }

  /** Project only the needed fields from an earlier reviewed plan, including after its state was removed. */
  async inspectReviewedPlan<T>(params: {
    backend: InfrastructureEngineBackend; auth: EngineAuthentication; state: EngineStateIdentity;
    planId: string; segment: EngineActionSegment; project: (shown: unknown) => T;
  }): Promise<{ ok: true; value: T } | EngineStepFailure> {
    const unavailable = { ok: false, stage: 'plan inspection', error: 'The original reviewed plan could not be read.' } as const;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(params.planId) || params.segment.id !== 'opentofu:' + params.planId) return unavailable;
    const file = path.join(engineStatePaths(params.state, this.options.dataDir).plans, params.planId + '.tfplan');
    if (!fs.existsSync(file)) return unavailable;
    const prepared = await this.prepare({ ...params, configuration: { files: {}, resources: {} } });
    if (!prepared.ok) return prepared;
    try {
      const copy = path.join(prepared.directory, 'reviewed.tfplan');
      fs.copyFileSync(file, copy);
      if (fileDigest(copy) !== params.segment.planDigest) return unavailable;
      const shown = await this.run({ kind: 'show-plan', planFile: 'reviewed.tfplan' }, prepared.directory, prepared.env, prepared.redact);
      if (shown.exitCode !== 0 || shown.truncated || shown.interrupted) return unavailable;
      return { ok: true, value: params.project(JSON.parse(shown.stdout)) };
    } catch { return unavailable; }
    finally { fs.rmSync(prepared.directory, { recursive: true, force: true }); }
  }

  /**
   * Applies exactly the saved plan named by an approved segment. The plan
   * file, configuration, engine and provider versions must all match what was
   * reviewed. OpenTofu additionally rejects a saved plan whose state lineage
   * or serial has moved since planning.
   */
  async apply(params: {
    backend: InfrastructureEngineBackend;
    auth: EngineAuthentication;
    state: EngineStateIdentity;
    planId: string;
    segment: EngineActionSegment;
    /** Retain the prior state digest for read-only verification of an interrupted apply. */
    recordPriorStateDigest?: boolean;
    /** Guard a provider-allocated resource ID against a second uncertain create. */
    guardCreateAddress?: string;
    /** Every address the approved actions authorize. */
    approvedAddresses: string[];
    /** Inspect the saved plan itself, as read back at this moment, before anything is applied. Anything but `true` applies nothing. */
    verifySavedPlan?: (shownPlan: unknown) => boolean;
  }): Promise<EngineSegmentResult> {
    const paths = engineStatePaths(params.state, this.options.dataDir);
    const planFile = path.join(paths.plans, `${params.planId}.tfplan`);
    const configFile = path.join(paths.plans, `${params.planId}.config.json`);
    const notStarted = (diagnosticText: string, structured?: FailureDiagnostic): EngineSegmentResult => ({
      outcomes: Object.fromEntries(params.approvedAddresses.map((address) => [address, 'not_started'])),
      diagnostics: [diagnosticText],
      ...(structured ? { structuredDiagnostics: [structured] } : {}),
    });
    const driftDiagnostic = (stage: string, summary: string, addresses?: FailureAddressEntry[]): FailureDiagnostic =>
      failureDiagnostic({
        category: 'drift',
        provider: 'opentofu',
        operation: 'apply',
        stage,
        ...(addresses && addresses.length > 0 ? { addresses: addresses.slice(0, 50) } : {}),
        summary: boundDiagnosticSummary(summary),
      });
    const projectState = params.auth.projectState?.(params.state);
    if ((projectState && canonicalJsonSha256(projectState)) !== params.segment.projectStateDigest) {
      const msg = 'The project state location or encryption key changed after review. Run hv_plan again.';
      return notStarted(msg, driftDiagnostic('plan verification', msg));
    }
    if (!fs.existsSync(planFile) || !fs.existsSync(configFile)) {
      const msg = 'The reviewed engine plan is no longer available. Re-run hv_plan.';
      return notStarted(msg, driftDiagnostic('plan verification', msg));
    }
    if (fileDigest(planFile) !== params.segment.planDigest) {
      const msg = 'The saved engine plan changed after review. Re-run hv_plan.';
      return notStarted(msg, driftDiagnostic('plan verification', msg));
    }
    if (params.segment.engineVersion !== OPENTOFU_VERSION) {
      const msg = 'The engine version changed since this plan. Re-run hv_plan.';
      return notStarted(msg, driftDiagnostic('plan verification', msg));
    }
    const configuration = JSON.parse(fs.readFileSync(configFile, 'utf8')) as EngineConfiguration;
    if (configurationDigest(configuration) !== params.segment.configurationDigest) {
      const msg = 'The reviewed engine configuration changed. Re-run hv_plan.';
      return notStarted(msg, driftDiagnostic('plan verification', msg));
    }
    for (const requirement of Object.values(params.backend.providerRequirements)) {
      if (params.segment.providerVersions[requirement.source] !== requirement.version) {
        const msg = 'A pinned provider version changed since this plan. Re-run hv_plan.';
        return notStarted(msg, driftDiagnostic('plan verification', msg));
      }
    }
    // Approval must cover every mutation the saved plan contains, not just a subset.
    const declared = new Set(params.segment.addresses);
    const approved = new Set(params.approvedAddresses);
    const unapprovedDeclared = [...declared].filter((address) => !approved.has(address));
    if (unapprovedDeclared.length > 0) {
      const msg = 'Not every change in the saved engine plan was approved; partial engine applies are not supported. Re-run hv_plan.';
      const addressEntries: FailureAddressEntry[] = unapprovedDeclared
        .map((address) => safeDiagnosticAddress(address, params.auth.redact))
        .filter((address): address is string => Boolean(address))
        .slice(0, 50)
        .map((address) => ({ address, reason: 'unapproved' }));
      return notStarted(msg, driftDiagnostic('plan verification', msg, addressEntries));
    }

    const prepared = await this.prepare({ backend: params.backend, configuration, auth: params.auth, state: params.state });
    if (!prepared.ok) return notStarted(prepared.error, prepared.diagnostic);
    try {
      fs.copyFileSync(planFile, path.join(prepared.directory, 'saved.tfplan'));
      // Approval must equal the saved plan's actual mutations, read back from the plan itself.
      const shown = await this.run({ kind: 'show-plan', planFile: 'saved.tfplan' }, prepared.directory, prepared.env, prepared.redact);
      if (shown.exitCode !== 0) {
        const inspected = failure('plan inspection', shown, prepared.redact);
        return notStarted(inspected.error, inspected.diagnostic);
      }
      let parsed: ReturnType<typeof parseEnginePlan>;
      try {
        parsed = parseEnginePlan(shown.stdout);
      } catch {
        const msg = 'OpenTofu did not return a valid machine-readable plan for review.';
        return notStarted(msg, failureDiagnostic({
          category: 'invalid_response',
          provider: 'opentofu',
          operation: 'apply',
          stage: 'plan inspection',
          summary: msg,
        }));
      }
      const mutatingChanges = parsed.changes.filter((change) => change.action !== 'noop');
      const mutations = mutatingChanges.map((change) => change.address);
      const mutationSet = new Set(mutations);
      const unsupportedSet = new Set(parsed.unsupported);
      if (parsed.unsupported.length || mutations.length !== approved.size || mutations.some((address) => !approved.has(address))) {
        const diffAddresses: FailureAddressEntry[] = [];
        const addDiff = (entry: FailureAddressEntry) => {
          const safeAddr = safeDiagnosticAddress(entry.address, prepared.redact);
          if (diffAddresses.length < 50 && safeAddr) diffAddresses.push({ ...entry, address: safeAddr });
        };
        for (const unsupported of parsed.unsupported) {
          addDiff({ address: unsupported, reason: 'unsupported' });
        }
        for (const change of mutatingChanges) {
          if (!approved.has(change.address)) {
            addDiff({ address: change.address, operation: change.action, reason: 'unapproved' });
          }
        }
        for (const address of approved) {
          if (!mutationSet.has(address) && !unsupportedSet.has(address)) {
            addDiff({ address, reason: 'missing' });
          }
        }
        const msg = 'The saved engine plan does not match the approved changes. Re-run hv_plan.';
        return notStarted(msg, driftDiagnostic('plan inspection', msg, diffAddresses));
      }
      if (params.verifySavedPlan) {
        // Addresses say where a plan acts, not what it does there. The caller checks the operations and identities it approved.
        let matches = false;
        try { matches = params.verifySavedPlan(JSON.parse(shown.stdout)) === true; } catch { /* a failed review is a mismatch; its error may quote private values */ }
        if (!matches) {
          const msg = 'The saved engine plan does not do what was reviewed. Nothing was applied. Re-run hv_plan.';
          return notStarted(msg, driftDiagnostic('plan review', msg));
        }
      }
      const before = await this.run({ kind: 'show-state' }, prepared.directory, prepared.env, prepared.redact);
      const inStateBefore = before.exitCode === 0 && !before.truncated ? stateAddresses(before.stdout) : undefined;
      recordStateWrite(paths, params.recordPriorStateDigest ? params.planId : undefined);
      let settleAttempt: ReturnType<typeof startCreateAttempt> | undefined;
      const guarded = params.guardCreateAddress;
      if (guarded && parsed.changes.some(change => change.address === guarded && change.action === 'create')) {
        try { settleAttempt = startCreateAttempt(paths.root, guarded, params.planId); }
        catch {
          const msg = 'An earlier create may have allocated this resource. Verify its cloud identity and recover the saved setup before another create.';
          const safeGuarded = safeDiagnosticAddress(guarded, prepared.redact);
          return notStarted(msg, driftDiagnostic('create guard', msg, safeGuarded ? [{ address: safeGuarded, reason: 'failed' }] : undefined));
        }
      }
      const applied = await this.run({ kind: 'apply', planFile: 'saved.tfplan' }, prepared.directory, prepared.env, prepared.redact);
      const outcomes = interpretApplyEvents(applied.stdout, params.approvedAddresses);
      if (guarded) settleAttempt?.(applied, outcomes[guarded]);
      const diagnostics: string[] = [];
      const structuredDiagnostics: FailureDiagnostic[] = [];
      const addressDiagnostics: Record<string, FailureDiagnostic[]> = {};
      const addressDiagnosticKeys = new Map<string, Set<string>>();
      const recordAddressDiagnostic = (rawAddress: string, diagnostic: FailureDiagnostic) => {
        const address = safeDiagnosticAddress(rawAddress, prepared.redact);
        if (!address) return;
        let list = addressDiagnostics[address];
        if (!list) {
          if (Object.keys(addressDiagnostics).length >= MAX_DIAGNOSTIC_ADDRESS_BUCKETS) return;
          list = [];
          addressDiagnostics[address] = list;
        }
        const dedupeKey = `${diagnostic.category}|${diagnostic.httpStatus ?? ''}|${diagnostic.providerCode ?? ''}|${diagnostic.summary ?? ''}`;
        let seen = addressDiagnosticKeys.get(address);
        if (!seen) {
          seen = new Set<string>();
          addressDiagnosticKeys.set(address, seen);
        }
        if (seen.has(dedupeKey)) return;
        if (list.length >= MAX_DIAGNOSTICS_PER_ADDRESS) {
          const last = list[list.length - 1]!;
          if (!last.truncated) {
            list[list.length - 1] = failureDiagnostic({ ...last, truncated: true });
          }
          return;
        }
        seen.add(dedupeKey);
        list.push(diagnostic);
      };
      const succeeded = applied.exitCode === 0 && !applied.interrupted;
      const unsaved = path.join(prepared.directory, 'errored.tfstate');
      if (projectState && fs.existsSync(unsaved)) {
        const retained = path.join(paths.root, params.planId + '.errored.tfstate');
        fs.copyFileSync(unsaved, retained);
        fs.chmodSync(retained, PRIVATE_FILE_MODE);
        diagnostics.push('OpenTofu could not save the cloud state. Its recovery state has been retained privately at ' + retained + '.');
        structuredDiagnostics.push(failureDiagnostic({
          category: 'execution',
          provider: 'opentofu',
          operation: 'apply',
          stage: 'state write',
          summary: 'OpenTofu could not save the cloud state; recovery state retained privately.',
        }));
      }
      const applyErrorEvents = parseTofuErrorEvents(applied.stdout, prepared.redact);
      const interruptedNetworkAddresses = networkInterruptedAddresses(applied.stdout);
      if (!succeeded) {
        const applyFailure = failure('apply', applied, prepared.redact);
        diagnostics.push(applyFailure.error);
        const namedAddresses = new Set<string>();
        const applyInterrupted = normalizedInterrupted(applied.interrupted);
        for (const event of applyErrorEvents) {
          if (!event.address) continue;
          namedAddresses.add(event.address);
          const combined = `${event.summary}${event.detail ? ` (${event.detail})` : ''}`;
          // Classify each explicit provider error on its own evidence rather than
          // overwriting it with a process-wide timeout or another event's network error.
          const eventIsNetwork = NETWORK_ERROR.test(event.summary);
          const classified = eventIsNetwork
            ? { category: 'network' as const }
            : classifyTofuErrorText(combined, { interrupted: undefined }, 'apply');
          recordAddressDiagnostic(event.address, failureDiagnostic({
            category: classified.category,
            provider: 'opentofu',
            operation: 'apply',
            stage: 'apply',
            ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
            ...(classified.providerCode ? { providerCode: classified.providerCode } : {}),
            ...(typeof applied.exitCode === 'number' ? { exitCode: applied.exitCode } : {}),
            ...(applied.truncated ? { truncated: true as const } : {}),
            addresses: [{ address: event.address, reason: eventIsNetwork ? 'network_interrupted' : 'failed' }],
            ...(boundDiagnosticSummary(event.summary) ? { summary: boundDiagnosticSummary(event.summary) } : {}),
          }));
        }
        for (const rawAddress of interruptedNetworkAddresses) {
          const safeAddress = safeDiagnosticAddress(rawAddress, prepared.redact);
          if (!safeAddress || namedAddresses.has(safeAddress)) continue;
          recordAddressDiagnostic(safeAddress, failureDiagnostic({
            category: 'network',
            provider: 'opentofu',
            operation: 'apply',
            stage: 'apply',
            ...(typeof applied.exitCode === 'number' ? { exitCode: applied.exitCode } : {}),
            ...(applyInterrupted ? { interrupted: applyInterrupted } : {}),
            addresses: [{ address: safeAddress, reason: 'network_interrupted' }],
            summary: 'The network connection dropped during the apply.',
          }));
        }
        if (applyFailure.diagnostic) {
          structuredDiagnostics.push(applyFailure.diagnostic);
        }
      }
      // State is the engine's own record of what exists. Use it to settle addresses the event
      // stream left open (imports emit no completion event; interruptions lose events).
      const settled = await this.run({ kind: 'show-state' }, prepared.directory, prepared.env, prepared.redact);
      const inState = settled.exitCode === 0 && !settled.truncated ? stateAddresses(settled.stdout) : undefined;
      if (inState) {
        const planned = new Map(parsed.changes.map(change => [change.address, change]));
        for (const address of params.approvedAddresses) {
          if (outcomes[address] === 'succeeded' || outcomes[address] === 'failed') continue;
          const change = planned.get(address);
          const action = change?.action;
          const after = inState.get(address);
          const existedBefore = inStateBefore?.has(address);
          if (after?.tainted && !inStateBefore?.get(address)?.tainted) {
            outcomes[address] = 'failed';
          } else if ((action === 'create' || action === 'import') && existedBefore === false && after) {
            // Appeared in state during this apply: the engine created or adopted it.
            outcomes[address] = change?.updateOnImport && !succeeded ? 'unknown' : 'succeeded';
          } else if (action === 'delete' && existedBefore === true && !after) {
            outcomes[address] = 'succeeded';
          } else if (succeeded && action === 'update' && after) {
            outcomes[address] = 'succeeded';
          }
        }
      } else {
        const settledInterrupted = normalizedInterrupted(settled.interrupted);
        diagnostics.push('The engine state could not be read completely after apply; outcomes without explicit evidence remain unknown.');
        structuredDiagnostics.push(failureDiagnostic({
          category: settledInterrupted === 'timeout'
            ? 'timeout'
            : settledInterrupted === 'cancelled'
              ? 'cancelled'
              : 'invalid_response',
          provider: 'opentofu',
          operation: 'apply',
          stage: 'state inspection',
          ...(typeof settled.exitCode === 'number' ? { exitCode: settled.exitCode } : {}),
          ...(settledInterrupted ? { interrupted: settledInterrupted } : {}),
          ...(settled.truncated ? { truncated: true as const } : {}),
          summary: 'Engine state could not be read completely after apply.',
        }));
      }
      // A dropped connection while the provider waits on Google says nothing about the
      // resource itself; Google usually finishes. Report it as unknown so the next plan
      // observes (and if needed adopts) instead of calling it a failure.
      for (const address of interruptedNetworkAddresses) {
        if (outcomes[address] === 'failed') outcomes[address] = 'unknown';
      }
      if (Object.values(outcomes).includes('unknown') && interruptedNetworkAddresses.size) {
        diagnostics.unshift('The network connection dropped during the apply, for example because the computer went to sleep. Nothing was duplicated; run the same command again once the connection is stable.');
      }
      if (projectState && params.auth.afterProjectStateWrite) {
        try {
          const lineage = await projectStateLineage(this.options.binary, prepared);
          if (lineage) params.auth.afterProjectStateWrite(params.state, lineage);
          else throw new Error();
        } catch {
          for (const address of params.approvedAddresses) if (outcomes[address] === 'succeeded') outcomes[address] = 'unknown';
          diagnostics.push('Project state could not be verified after apply. Check the versioned state and repository bindings.');
          structuredDiagnostics.push(failureDiagnostic({
            category: 'invalid_response',
            provider: 'opentofu',
            operation: 'apply',
            stage: 'state inspection',
            summary: 'Project state lineage could not be verified after apply.',
          }));
        }
      }
      const redactedDiagnostics = diagnostics.map((entry) => redactEngineOutput(entry, prepared.redact));
      const orgPolicyDiagnostics = classifyCloudOrgPolicyDiagnostics(redactedDiagnostics, 'apply');
      for (const policyDiag of orgPolicyDiagnostics) {
        if (!structuredDiagnostics.some((existing) => existing.category === 'policy' && existing.providerCode === policyDiag.providerCode)) {
          structuredDiagnostics.push(policyDiag);
        }
      }
      const hasAddressDiagnostics = Object.keys(addressDiagnostics).length > 0;
      return {
        outcomes,
        diagnostics: enrichCloudOrgPolicyDiagnostics(redactedDiagnostics),
        ...(structuredDiagnostics.length > 0 ? { structuredDiagnostics } : {}),
        ...(hasAddressDiagnostics ? { addressDiagnostics } : {}),
      };
    } finally {
      fs.rmSync(prepared.directory, { recursive: true, force: true });
    }
  }
}

const NETWORK_ERROR = /error while retrieving operation|no such host|can't assign requested address|connection reset|connection refused|i\/o timeout|TLS handshake timeout|network is unreachable|EOF$|broken pipe|context deadline exceeded|client connection lost/i;
/** A delete that times out is often a provider waiting on something that still depends on the resource, not a dropped connection. */
const DELETE_TIMEOUT = /context deadline exceeded/i;

/**
 * Addresses whose apply error is a local network failure rather than a provider decision.
 * OpenTofu names no resource in the error for one that has left the configuration, which is
 * every delete in a teardown. Those errors belong to the deletes that failed, and count as a
 * network failure only when every one of them is, so a refusal is never reported as a dropped connection.
 */
export function networkInterruptedAddresses(stdout: string): Set<string> {
  const result = new Set<string>();
  const failedDeletes: string[] = [];
  const unnamed: boolean[] = [];
  const named = new Set<string>();
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { type?: string; hook?: { action?: string; resource?: { addr?: string } };
        diagnostic?: { severity?: string; summary?: string; address?: string } };
      if (event.type === 'apply_errored' && event.hook?.action === 'delete' && event.hook.resource?.addr) failedDeletes.push(event.hook.resource.addr);
      if (event.type !== 'diagnostic' || event.diagnostic?.severity !== 'error') continue;
      const summary = event.diagnostic.summary ?? '';
      const network = NETWORK_ERROR.test(summary);
      if (!event.diagnostic.address) unnamed.push(network && !DELETE_TIMEOUT.test(summary));
      else { named.add(event.diagnostic.address); if (network) result.add(event.diagnostic.address); }
    } catch { /* not an event line */ }
  }
  // A failed delete with an error of its own keeps that error's verdict.
  if (unnamed.length && unnamed.every(Boolean)) for (const address of failedDeletes) if (!named.has(address)) result.add(address);
  return result;
}
