import childProcess from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gql, type GraphQLClient } from 'graphql-request';
import { z } from 'zod';
import { MigrationInspectionError, migrationSourceInventorySchema, type MigrationSourceInventory, type MigrationVersionSource } from '../../../domain/plan/migration-version.contract.js';
import { versionProgram } from './railway-version-program.js';

const POSTGRES_AUTHENTICATION_PROGRAM_SOURCE = String.raw`
async function authenticatePostgresUrls(values, authentication) {
  if (Object.keys(process.env).some(key => /^PG/.test(key))
    || ['NODE_OPTIONS','NODE_PATH','NODE_EXTRA_CA_CERTS','NODE_TLS_REJECT_UNAUTHORIZED'].some(key => Object.hasOwn(process.env,key))) return 'unknown';
  let outcome = 'authenticated';
  const {Client} = require('pg');
  for (const connectionString of new Set(Object.values(values))) {
    let client;
    try {
      const url = new URL(connectionString);
      if (!['postgres:','postgresql:'].includes(url.protocol) || !url.hostname || !url.password || url.hash
        || decodeURIComponent(url.username)!==authentication.username || decodeURIComponent(url.pathname.slice(1))!==authentication.database
        || [...url.searchParams.keys()].some(key=>!['sslmode','application_name'].includes(key))
        || [...new Set(url.searchParams.keys())].some(key=>url.searchParams.getAll(key).length!==1)
        || (url.searchParams.has('sslmode')&&!['disable','require','verify-full','no-verify'].includes(url.searchParams.get('sslmode')))) return 'unknown';
      client = new Client({ssl:false,connectionString,connectionTimeoutMillis:5000,statement_timeout:5000,query_timeout:5000,idle_in_transaction_session_timeout:5000});
      client.on('error',()=>{});
      let passwordChallenge = false;
      client.connection.once('authenticationCleartextPassword',()=>{passwordChallenge=true;});
      client.connection.once('authenticationMD5Password',()=>{passwordChallenge=true;});
      client.connection.once('authenticationSASL',message=>{
        passwordChallenge=message.mechanisms?.some(value=>value==='SCRAM-SHA-256'||value==='SCRAM-SHA-256-PLUS')===true;
      });
      await client.connect();
      if (!passwordChallenge) return 'unknown';
      await client.query('BEGIN READ ONLY');
      const result = await client.query('SELECT session_user AS username, current_user AS active_user, current_database() AS database');
      await client.query('ROLLBACK');
      if (result.rows.length!==1 || result.rows[0].username!==authentication.username || result.rows[0].active_user!==authentication.username || result.rows[0].database!==authentication.database) return 'unknown';
    } catch(error) {
      if (error && error.code==='28P01') outcome='rejected';
      else return 'unknown';
    } finally { if(client) await client.end().catch(()=>{}); }
  }
  return outcome;
}
`;

export type RailwayRuntimeTarget = { projectId: string; environmentId: string; serviceId: string; deploymentId: string };
export type RailwayRuntimeRequest = { keys: string[]; expectedHashes?: Record<string, string>;
  connectionConfigurationHashes?: Record<string, string>; authentication?: { username: string; database: string } };
export type RailwayRuntimeEvidence = { state: 'verified' | 'unknown'; envVarHashes?: Record<string, string>; instanceIds?: string[];
  authentication: 'authenticated' | 'rejected' | 'unknown' | 'unchecked' };
export interface RailwayRuntimeReader { read(target: RailwayRuntimeTarget, request: RailwayRuntimeRequest): Promise<RailwayRuntimeEvidence> }
type RailwaySshFiles = { sshIdentityFile: string; sshKnownHostsFile: string };
export type RailwayRuntimeCredentials = Partial<RailwaySshFiles> & { sshProjectId?: string };
const identity = z.string().regex(/^[A-Za-z0-9-]{1,128}$/), hash = z.string().regex(/^[a-f0-9]{64}$/);
const unknown = (): RailwayRuntimeEvidence => ({ state: 'unknown', authentication: 'unknown' });
const responseSchema = z.object({ version: z.literal(1), nonce: z.string(), state: z.literal('verified'),
  replicaHash: hash,
  envVarHashes: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), hash),
  authentication: z.enum(['authenticated', 'rejected', 'unknown', 'unchecked']) }).strict();
const requestSchema = z.object({ keys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).min(1).max(256),
  expectedHashes: z.record(z.string(), hash).optional(), connectionConfigurationHashes: z.record(z.string(), hash).optional(),
  authentication: z.object({ username: z.string().min(1), database: z.string().min(1) }).strict().optional() }).strict();

/** Fixed read-only program. Request contains IDs and private comparison hashes,
 * never connection URLs or passwords. Actual values remain in the workload.
 * It uses the installed application pg driver and the exact runtime URL. */
export const RAILWAY_RUNTIME_PROGRAM = String.raw`
'use strict';
const {createHash} = require('node:crypto');
const digest = value => createHash('sha256').update(value).digest('hex');
${POSTGRES_AUTHENTICATION_PROGRAM_SOURCE}
async function main(request) {
  const unknown = () => process.stdout.write(JSON.stringify({version:1,nonce:request.nonce,state:'unknown'})+'\n');
  try {
    const names = {projectId:'RAILWAY_PROJECT_ID',environmentId:'RAILWAY_ENVIRONMENT_ID',serviceId:'RAILWAY_SERVICE_ID',deploymentId:'RAILWAY_DEPLOYMENT_ID'};
    if (Object.entries(names).some(([key, env]) => !request.target[key] || process.env[env] !== request.target[key])) return unknown();
    if (!process.env.RAILWAY_REPLICA_ID) return unknown();
    const values = {}, hashes = {};
    for (const key of request.keys) {
      const value = process.env[key];
      if (typeof value !== 'string' || value.includes('$'+'{{')) return unknown();
      values[key] = value; hashes[key] = digest(value);
    }
    if (request.expectedHashes && Object.entries(request.expectedHashes).some(([key,value])=>hashes[key]!==value)) return unknown();
    if (request.connectionConfigurationHashes) {
      for (const [key, expected] of Object.entries(request.connectionConfigurationHashes)) {
        const value = values[key];
        const parts = value && value.match(/^((?:postgres|postgresql):\/\/[^@/:]+:)[^@]*(@.+)$/);
        if (!parts || digest(parts[1]+'hypervibe-credential-placeholder'+parts[2]) !== expected) return unknown();
      }
    }
    let authentication = 'unchecked';
    if (request.authentication) {
      authentication = await authenticatePostgresUrls(values, request.authentication);
      if (authentication === 'unknown') return unknown();
    }
    process.stdout.write(JSON.stringify({version:1,nonce:request.nonce,state:'verified',replicaHash:digest(process.env.RAILWAY_REPLICA_ID),envVarHashes:hashes,authentication})+'\n');
  } catch { unknown(); }
}
`;

const runtimeCommand = 'test -z "$NODE_OPTIONS" && test -z "$NODE_EXTRA_CA_CERTS" && node -';
export async function trustedRailwaySshCredentials(credentials?: RailwayRuntimeCredentials | null): Promise<RailwaySshFiles | undefined> {
  if (!credentials?.sshIdentityFile || !credentials.sshKnownHostsFile) return;
  const files = [credentials.sshIdentityFile, credentials.sshKnownHostsFile];
  if (files.some(path => !isAbsolute(path) || /[%\x00-\x1f\x7f]|\$\{/.test(path))) return;
  const [key, hosts] = await Promise.all(files.map(path => lstat(path)));
  const uid = process.getuid?.();
  if (!key.isFile() || !hosts.isFile() || (key.mode & 0o077) !== 0 || (hosts.mode & 0o022) !== 0
    || uid === undefined || [key, hosts].some(file => file.uid !== uid && file.uid !== 0)) return;
  return { sshIdentityFile: files[0]!, sshKnownHostsFile: files[1]! };
}

export function railwaySshProjectAllowed(credentials: RailwayRuntimeCredentials | null | undefined, projectId: string): boolean {
  return credentials?.sshProjectId === undefined || (projectId === credentials.sshProjectId && identity.safeParse(projectId).success);
}

export async function railwaySshCredentialsForProject(credentials: RailwayRuntimeCredentials | null | undefined, projectId: string): Promise<RailwaySshFiles | undefined> {
  if (railwaySshProjectAllowed(credentials, projectId)) return trustedRailwaySshCredentials(credentials);
}

// These lines can include remote output. They only select fixed advice after
// a failed session and never establish trust, successful access or a receipt.
function sshFailure(instanceId: string, diagnostic: string | undefined, output: string): MigrationInspectionError['reason'] {
  if (diagnostic === undefined) return 'ssh';
  const lines = diagnostic.split(/\r?\n/);
  if (lines.includes('Host key verification failed.')) return 'hostKey';
  if (lines.some(line => line.startsWith('sign_and_send_pubkey: signing failed') && line.endsWith('agent refused operation'))) return 'agent';
  if (lines.includes(`${instanceId}@ssh.railway.com: Permission denied (publickey).`)) return 'authentication';
  const missingTarget = `No target found for '${instanceId}'`;
  if (lines.includes(missingTarget) || output.trim() === missingTarget) return 'target';
  if (lines.some(line => line.startsWith('ssh: connect to host ssh.railway.com port 22: ')
    || line.startsWith('ssh: Could not resolve hostname ssh.railway.com: ')
    || line === 'Connection timed out during banner exchange')) return 'network';
  return 'ssh';
}

async function executeRailwayEvidence(instanceId: string, credentials: RailwaySshFiles, input: string,
  interpreter: 'runtime-node' | 'database-sh' = 'runtime-node'): Promise<unknown> {
  // No user ssh config, forwarding, prompts, host-key writes or implicit key
  // discovery. CLI source documents exact deployment-instance SSH usernames.
  const quotedHosts = `"${credentials.sshKnownHostsFile.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const args = ['-F', '/dev/null', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no', '-o', 'IdentitiesOnly=yes', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
    '-o', 'RequestTTY=no', '-o', 'PermitLocalCommand=no', '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1',
    '-o', 'LogLevel=ERROR', '-o', `UserKnownHostsFile=${quotedHosts}`, '-o', 'GlobalKnownHostsFile=/dev/null',
    '-i', credentials.sshIdentityFile, `${instanceId}@ssh.railway.com`,
    interpreter === 'runtime-node' ? runtimeCommand : '/bin/sh -s'];
  return new Promise((resolve, reject) => {
    let output = '';
    let failure: MigrationInspectionError['reason'] | undefined;
    const child = interpreter === 'database-sh'
      ? childProcess.spawn('/usr/bin/ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false })
      : childProcess.spawn('/usr/bin/ssh', args, { stdio: ['pipe', 'pipe', 'ignore'], shell: false });
    // Keep draining the pipe, but discard incomplete or oversized diagnostics.
    let diagnostic: string | undefined = '';
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (diagnostic !== undefined) diagnostic = diagnostic.length + chunk.length <= 8192 ? diagnostic + chunk : undefined;
    }).on('error', () => { diagnostic = undefined; });
    const abort = (reason: MigrationInspectionError['reason']) => {
      if (failure) return;
      failure = reason;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => abort('timeout'), 60_000);
    child.on('error', () => { failure ??= 'ssh'; });
    child.stdin.on('error', () => abort('interrupted'));
    child.stdout.on('data', (data: Buffer) => {
      if (failure) return;
      output += data.toString('utf8');
      if (Buffer.byteLength(output) > 65_536) abort('reply');
    });
    // Node emits close after exit or spawn error and after the stdio streams close.
    child.once('close', code => {
      clearTimeout(timer);
      // OpenSSH reserves 255 for session errors. Other exit codes are the
      // remote command's status, even if it wrote a plausible reply first.
      if (interpreter === 'database-sh') {
        if (failure) return reject(new MigrationInspectionError(failure));
        if (code === null) return reject(new MigrationInspectionError('interrupted'));
        if (code !== 0) return reject(new MigrationInspectionError(code === 255 ? sshFailure(instanceId, diagnostic, output) : 'command'));
      }
      try { resolve(!failure && code === 0 ? JSON.parse(output) : null); } catch { resolve(null); }
    });
    child.stdin.end(input);
  });
}

export async function readRailwayServerVersion(source: MigrationVersionSource, credentials?: RailwayRuntimeCredentials | null): Promise<MigrationSourceInventory> {
  const trusted = await railwaySshCredentialsForProject(credentials, source.projectId);
  if (!trusted) throw new MigrationInspectionError('access');
  const nonce = randomBytes(16).toString('hex');
  const value = await executeRailwayEvidence(source.replicaId, trusted, versionProgram(source, nonce), 'database-sh');
  const receipt = z.object({ nonce: z.literal(nonce), inventory: migrationSourceInventorySchema }).strict().safeParse(value);
  if (!receipt.success) throw new MigrationInspectionError('reply');
  return receipt.data.inventory;
}

/** Existing-key-only workload evidence; no provider mutation or access setup. */
export function createRailwayRuntimeEvidence(clientFor: () => GraphQLClient | null | undefined,
  credentialsFor: () => RailwayRuntimeCredentials | null | undefined): RailwayRuntimeReader {
  async function inventory(target: RailwayRuntimeTarget) {
    const client = clientFor(); if (!client) throw new Error();
    const result = z.object({ serviceInstance: z.object({ id: identity, serviceId: identity, environmentId: identity, deletedAt: z.null(),
      activeDeployments: z.array(z.object({ id: identity })).length(1), latestDeployment: z.object({ id: identity, status: z.literal('SUCCESS') }) }),
      deployment: z.object({ id: identity, projectId: identity, environmentId: identity, serviceId: identity,
        status: z.literal('SUCCESS'), deploymentStopped: z.literal(false),
        instances: z.array(z.object({ id: identity, status: z.literal('RUNNING') })).min(1).max(16) }) }).parse(await client.request(gql`
          query DatabaseRuntimeInstances($projectId: String!, $environmentId: String!, $serviceId: String!, $deploymentId: String!) {
            project(id: $projectId) { id }
            serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { id serviceId environmentId deletedAt activeDeployments { id } latestDeployment { id status } }
            deployment(id: $deploymentId) { id projectId environmentId serviceId status deploymentStopped instances { id status } }
          }
        `, target));
    const instance = result.serviceInstance, deployment = result.deployment;
    if (instance.serviceId !== target.serviceId || instance.environmentId !== target.environmentId
      || instance.activeDeployments[0].id !== target.deploymentId || instance.latestDeployment.id !== target.deploymentId
      || Object.entries(target).some(([key, value]) => deployment[key === 'deploymentId' ? 'id' : key as keyof typeof deployment] !== value)) throw new Error();
    const ids = deployment.instances.map(item => item.id).sort();
    if (new Set(ids).size !== ids.length) throw new Error();
    return { serviceInstanceId: instance.id, ids };
  }
  return { async read(target, request) {
    try {
      Object.values(target).forEach(value => identity.parse(value));
      request = requestSchema.parse(request);
      if (new Set(request.keys).size !== request.keys.length
        || [request.expectedHashes, request.connectionConfigurationHashes].some(hashes => hashes && (Object.keys(hashes).length !== request.keys.length || request.keys.some(key => !hashes[key])))) return unknown();
      const credentials = await railwaySshCredentialsForProject(credentialsFor(), target.projectId);
      if (!credentials) return unknown();
      const before = await inventory(target);
      const results = await Promise.all(before.ids.map(async instanceId => {
        const nonce = randomBytes(16).toString('hex');
        const input = { ...request, target: { ...target, instanceId }, nonce };
        const result = responseSchema.parse(await executeRailwayEvidence(instanceId, credentials, `${RAILWAY_RUNTIME_PROGRAM}\nmain(${JSON.stringify(input)});\n`));
        if (result.nonce !== nonce || !isDeepStrictEqual(Object.keys(result.envVarHashes).sort(), [...request.keys].sort())
          || request.expectedHashes && !isDeepStrictEqual(result.envVarHashes, request.expectedHashes)) throw new Error();
        return result;
      }));
      if (!isDeepStrictEqual(await inventory(target), before) || new Set(results.map(result => result.replicaHash)).size !== before.ids.length
        || results.some(result => !isDeepStrictEqual(result.envVarHashes, results[0].envVarHashes))) return unknown();
      const authentication = request.authentication ? results.every(result => result.authentication === 'authenticated') ? 'authenticated'
        : results.every(result => ['authenticated', 'rejected'].includes(result.authentication)) ? 'rejected' : 'unknown' : 'unchecked';
      return { state: 'verified', envVarHashes: results[0].envVarHashes, instanceIds: before.ids, authentication };
    } catch { return unknown(); }
  } };
}
