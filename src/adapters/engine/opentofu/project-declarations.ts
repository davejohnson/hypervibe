import fs from 'node:fs';
import path from 'node:path';
import { configurationDigest } from './workspace.js';
import type { AppliedDeclarations } from './environment-retirement.js';
import { z } from 'zod';
import type { AppliedEngineDeclaration, EngineConfiguration, EngineResourceMapping, EngineRetirementScope, EngineStateIdentity } from '../../../domain/ports/infrastructure-engine.port.js';
import { eligible, matchesNative } from './environment-retirement.js';

export const declarationOutputName = 'hypervibe_managed_resources_v1';
const fields = ['name', 'service_name', 'family', 'role_name', 'role', 'bucket', 'cluster_name', 'scope', 'rule', 'vpc_id',
  'log_group_name', 'role_definition_id', 'principal_id', 'user_assigned_identity_id', 'target_id', 'alarm_name', 'dashboard_name',
  'group_name', 'event_bus_name', 'tags'];
const mappingSchema = z.object({ actionId: z.string().min(1), name: z.string().min(1), kind: z.literal('service'),
  billable: z.boolean().optional(), dataBearing: z.boolean().optional(), requiresConfirm: z.boolean().optional(), costAttributes: z.array(z.string()).optional() }).strict();

type Block = Record<string, unknown>;
type Blocks = Record<string, Record<string, Block>>;

/** Persist only the service ownership, native ID and identity fields used by the
 * existing retirement checks. Storage and other data-bearing resources remain
 * subject to each provider's separately reviewed retirement workflow. */
function declarations(config: EngineConfiguration) {
  const managed: Record<string, { mapping: EngineResourceMapping; id: string }> = {};
  const definitions: Record<string, unknown> = {};
  for (const [fileName, file] of Object.entries(config.files)) {
    const pieces: Record<string, Blocks> = {};
    for (const kind of ['resource', 'data'] as const) {
      const types = (file as Record<string, Blocks>)[kind];
      if (!types) continue;
      const selected: Blocks = {};
      for (const [type, rows] of Object.entries(types)) {
        selected[type] = {};
        for (const [name, block] of Object.entries(rows)) {
          const address = type + '.' + name;
          const mapping = config.resources[address];
          if (kind === 'resource' && mapping?.kind === 'service') managed[address] = { mapping, id: '${try(jsondecode(jsonencode(' + address + ')).id, null)}' };
          selected[type]![name] = Object.fromEntries(Object.entries(block).filter(([key]) => fields.includes(key)));
        }
      }
      pieces[kind] = selected;
    }
    if (fileName === 'provider.tf.json' || Object.keys(pieces).length) definitions[fileName] = pieces;
  }
  return { managed, definitions: JSON.stringify(definitions) };
}

export function projectDeclarationOutput(config: EngineConfiguration): Record<string, unknown> {
  const record = declarations(config);
  record.definitions = record.definitions.replaceAll('${', () => '$${').replaceAll('%{', '%%{');
  return { output: { [declarationOutputName]: { value: record, sensitive: true } } };
}

type HistoricRow = {address: string; mode: string; type: string; values: Block};
export function legacyProjectDeclarations(raw: unknown, state: EngineStateIdentity, scope: EngineRetirementScope,
  plans: string, applied: AppliedDeclarations) {
  const rows = (raw as {values?: { root_module?: {resources?: HistoricRow[]} } }).values?.root_module?.resources ?? [];
  const native = new Map(rows.map(row => [row.address, row]));
  const values = new Map(rows.map(row => [row.address, row.values]));
  const managed: Record<string, {id: string; mapping: EngineResourceMapping; configuration: string}> = {};
  const definitions: Record<string, string> = {};
  const providerFiles: Record<string, unknown> = {};
  for (const proof of applied(state, scope, [...native.keys()])) {
    const row = native.get(proof.address);
    if (!row || row.mode !== 'managed' || typeof row.values.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(proof.planId)) continue;
    if (row.type !== 'terraform_data' && !eligible(proof, scope)) continue;
    let config: EngineConfiguration;
    try { config = JSON.parse(fs.readFileSync(path.join(plans, proof.planId + '.config.json'), 'utf8')); } catch { continue; }
    if (configurationDigest(config) !== proof.configurationDigest) continue;
    const mapping = mappingSchema.safeParse(config.resources[proof.address]);
    if (!mapping.success || proof.actionId !== mapping.data.actionId || proof.name !== mapping.data.name || proof.kind !== mapping.data.kind) continue;
    const name = row.address.slice(row.type.length + 1);
    const block = Object.values(config.files).map(file => (file as {resource?: Blocks}).resource?.[row.type]?.[name]).find(Boolean);
    if (!block || !matchesNative(proof.address, config, block, row.values, state, scope, values)) continue;
    managed[row.address] = { id: row.values.id, mapping: mapping.data, configuration: proof.configurationDigest };
    definitions[proof.configurationDigest] ??= declarations(config).definitions;
    for (const [name, file] of Object.entries(config.files)) {
      const provider = (file as {provider?: unknown}).provider;
      if (provider) providerFiles[name] = { provider };
    }
  }
  return Object.keys(managed).length ? { value: { managed, definitions: '{}', historical: definitions }, providerFiles } : undefined;
}

export function previousProjectMappings(shown: string, state: EngineStateIdentity, scope?: EngineRetirementScope): Record<string, EngineResourceMapping> {
  if (state.partition !== 'environment') return {};
  const document = JSON.parse(shown);
  const prior = document.output_changes?.[declarationOutputName]?.before;
  if (!prior?.managed || typeof prior.definitions !== 'string') return {};
  const values = new Map<string, Block>();
  for (const row of document.prior_state?.values?.root_module?.resources ?? []) values.set(row.address, row.values);
  for (const row of document.resource_changes ?? []) if (row.change.before) values.set(row.address, row.change.before);
  const result: Record<string, EngineResourceMapping> = {};
  for (const row of document.resource_changes ?? []) {
    const { address, mode, type, change } = row;
    const previous = prior.managed[address];
    if (mode !== 'managed' || !address.startsWith(type + '.') || change.actions.length !== 1 || change.actions[0] !== 'delete' ||
      !previous?.id || previous.id !== change.before?.id) continue;
    const parsed = mappingSchema.safeParse(previous.mapping);
    if (!parsed.success) continue;
    if (type !== 'terraform_data') {
      const proof: AppliedEngineDeclaration = { ...parsed.data, address, configurationDigest: '', planId: '' };
      if (!scope || scope.provider !== state.provider || !eligible(proof, scope)) continue;
      const definitions = typeof previous.configuration === 'string' ? prior.historical?.[previous.configuration] : prior.definitions;
      if (typeof definitions !== 'string') continue;
      const historic: EngineConfiguration = { files: JSON.parse(definitions), resources: {} };
      const name = address.slice(type.length + 1);
      const block = Object.values(historic.files).map(file => (file as {resource?: Blocks}).resource?.[type]?.[name]).find(Boolean);
      if (!block || !matchesNative(address, historic, block, change.before, state, scope, values)) continue;
    }
    result[address] = { ...parsed.data, requiresConfirm: true,
      ...(/^(aws_cloudwatch_log_group|aws_secretsmanager_secret)\./.test(address) && { dataBearing: true }) };
  }
  return result;
}
