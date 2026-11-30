import fs from 'node:fs';
import path from 'node:path';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import type { EngineConfiguration, InfrastructureEngineBackend } from '../../../domain/ports/infrastructure-engine.port.js';
import { declarationOutputName, type legacyProjectDeclarations } from './project-declarations.js';
import { materializeWorkingDirectory } from './workspace.js';
import { privateStateOutputs, runTofu, type TofuCommand } from './runner.js';

const literal = (value: unknown) => 'jsondecode(base64decode("' + Buffer.from(JSON.stringify(value)).toString('base64') + '"))';

function typedLiteral(value: unknown, type: unknown): string {
  if (value === null || !Array.isArray(type)) return literal(value);
  const [kind, element] = type;
  if (['list', 'set', 'tuple'].includes(kind) && Array.isArray(value)) {
    const elements = value.map((v, i) => typedLiteral(v, kind === 'tuple' ? element[i] : element)).join(', ');
    return kind === 'tuple' ? '[' + elements + ']' : 'to' + kind + '([' + elements + '])';
  }
  if (kind === 'map' || kind === 'object') {
    const pairs = Object.entries(value as Record<string, unknown>).map(([k,v]) => '(' + literal(k) + ') = ' + typedLiteral(v, kind === 'object' ? element[k] : element));
    return kind === 'map' ? 'tomap({' + pairs.join(', ') + '})' : '{' + pairs.join(', ') + '}';
  }
  return literal(value);
}

/** Add the reviewed declaration output to a private copy with OpenTofu's
 * refresh-only plan. That mode cannot operate on cloud resources. The old
 * installation's original backend is never selected for this operation. */
export async function recordMigrationOwnership(params: {
  binary: string; source: {directory: string; env: Record<string,string>; redact: string[]}; statePath: string;
  evidence: NonNullable<ReturnType<typeof legacyProjectDeclarations>>; backend: InfrastructureEngineBackend;
}) {
  const { source, evidence } = params;
  const temporaryState = path.join(source.directory, 'reviewed-copy.tfstate');
  fs.copyFileSync(params.statePath, temporaryState, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(temporaryState, 0o600);
  const output = Object.fromEntries(Object.entries(await privateStateOutputs(params.binary, source)).map(([name, old]) =>
    [name, { value: '${' + typedLiteral(old.value, old.type) + '}', sensitive: old.sensitive === true }]));
  output[declarationOutputName] = { value: '${' + literal(evidence.value) + '}', sensitive: true };
  const configuration: EngineConfiguration = { files: { ...evidence.providerFiles, 'reviewed-ownership.tf.json': { output } }, resources: {} };
  const directory = materializeWorkingDirectory({ parent: source.directory, statePath: temporaryState, configuration, requirements: params.backend.providerRequirements });
  const work = { ...source, directory };
  const run = (command: TofuCommand) => runTofu(command, { binary: params.binary, workingDirectory: directory, env: source.env, redact: source.redact });
  if ((await run({kind:'init'})).exitCode !== 0) return;
  const planned = await run({kind:'plan', refreshOnly: true, out:'ownership.tfplan'});
  if (planned.exitCode !== 2 || planned.interrupted) return;
  const shown = await run({kind:'show-plan', planFile:'ownership.tfplan'});
  if (shown.exitCode !== 0 || shown.truncated || shown.interrupted) return;
  const plan = JSON.parse(shown.stdout);
  if (plan.resource_drift?.length || plan.resource_changes?.some((row: {change: {actions: string[]}}) => row.change.actions.join(',') !== 'no-op')) return;
  const changes = Object.entries(plan.output_changes ?? {}).filter(([,value]) => (value as {actions:string[]}).actions.join(',') !== 'no-op');
  if (changes.length !== 1 || changes[0]![0] !== declarationOutputName) return;
  const change = changes[0]![1] as {actions: string[]; after: unknown; after_unknown?: unknown};
  if (change.actions.join(',') !== 'create' || canonicalJsonSha256(change.after) !== canonicalJsonSha256(evidence.value)) return;
  const applied = await run({kind:'apply', planFile:'ownership.tfplan'});
  return applied.exitCode === 0 && !applied.interrupted ? work : undefined;
}
