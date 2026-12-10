import crypto from 'crypto';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';

/**
 * Cloud SQL Admin, Memorystore and Cloud Storage calls the engine makes beside
 * OpenTofu. Each function is one API operation and returns the raw response;
 * ownership checks and receipts stay in the application layer.
 */
export async function sqlAdmin(token: string, gcpProjectId: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetchWithRetry(`https://sqladmin.googleapis.com/v1/projects/${gcpProjectId}/${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}

/** The PostgreSQL major versions Cloud SQL accepts now, previews included. Undefined when Google did not say. */
export async function cloudSqlListedPostgresVersions(token: string): Promise<number[] | undefined> {
  try {
    const response = await fetchWithRetry('https://sqladmin.googleapis.com/v1/flags', { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) return undefined;
    const body = await response.json() as { items?: Array<{ appliesTo?: string[] }> };
    const majors = new Set((body.items ?? []).flatMap((flag) => flag.appliesTo ?? []).flatMap((version) => /^POSTGRES_([1-9][0-9])$/.exec(version)?.[1] ?? []).map(Number));
    return majors.size ? [...majors] : undefined;
  } catch { return undefined; }
}

export async function waitForSqlOperation(token: string, gcpProjectId: string, operation: { name?: string; status?: string; error?: unknown }): Promise<'done' | 'failed' | 'unknown'> {
  if (operation.status === 'DONE') return operation.error ? 'failed' : 'done';
  if (!operation.name) return 'unknown';
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const response = await sqlAdmin(token, gcpProjectId, `operations/${operation.name}`);
    if (!response.ok) continue;
    const body = await response.json() as { status?: string; error?: unknown };
    if (body.status === 'DONE') return body.error ? 'failed' : 'done';
  }
  return 'unknown';
}

const redisInstance = (gcpProjectId: string, region: string, instanceName: string) => `https://redis.googleapis.com/v1/projects/${gcpProjectId}/locations/${region}/instances/${instanceName}`;

export function readRedisInstance(token: string, gcpProjectId: string, region: string, instanceName: string): Promise<Response> {
  return fetchWithRetry(redisInstance(gcpProjectId, region, instanceName), { headers: { Authorization: `Bearer ${token}` } });
}

/** Reads the instance's Google-generated AUTH string. The caller must not log or return it. */
export function readRedisAuthString(token: string, gcpProjectId: string, region: string, instanceName: string): Promise<Response> {
  return fetchWithRetry(`${redisInstance(gcpProjectId, region, instanceName)}/authString`, { headers: { Authorization: `Bearer ${token}` } });
}

/** Creates an S3-compatible HMAC key for a service account. Attempted once: a thrown error means the outcome is unknown. */
export function createStorageHmacKey(token: string, gcpProjectId: string, serviceAccountEmail: string): Promise<Response> {
  return fetch(`https://storage.googleapis.com/storage/v1/projects/${gcpProjectId}/hmacKeys?serviceAccountEmail=${encodeURIComponent(serviceAccountEmail)}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
}

export function readPubsubTopic(token: string, gcpProjectId: string, topicId: string): Promise<Response> {
  return fetchWithRetry(`https://pubsub.googleapis.com/v1/projects/${gcpProjectId}/topics/${topicId}`, { headers: { Authorization: `Bearer ${token}` } });
}

const teardownCollections = {
  jobs: { type: 'google_cloud_scheduler_job', api: 'cloudscheduler', version: 'v1' },
  workflows: { type: 'google_workflows_workflow', api: 'workflows', version: 'v1' },
  subscriptions: { type: 'google_pubsub_subscription', api: 'pubsub', version: 'v1' },
  queues: { type: 'google_cloud_tasks_queue', api: 'cloudtasks', version: 'v2' },
} as const;

function teardownEndpoint(id: string, project: string, region: string) {
  const [collection, name] = id.split('/').slice(-2);
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._~%+-]*$/.test(name)) return;
  if (collection !== 'jobs' && collection !== 'workflows' && collection !== 'subscriptions' && collection !== 'queues') return;
  const parent = collection === 'subscriptions' ? `projects/${project}` : `projects/${project}/locations/${region}`;
  if (id !== `${parent}/${collection}/${name}`) return;
  const { type, api, version } = teardownCollections[collection];
  return { type, url: `https://${api}.googleapis.com/${version}/${parent}/${collection}/${encodeURIComponent(name)}` };
}

/** Keep only provider IDs of these managed resources from the approved destroy, before OpenTofu drops them from state. */
export function teardownResourceIds(shown: unknown, project: string, region: string): string[] {
  const rows = (shown as { resource_changes?: Array<{ type: string; mode: string; change: { actions: string[]; before?: { id?: string } } }> }).resource_changes ?? [];
  const ids: string[] = [];
  for (const row of rows) {
    if (row.mode !== 'managed' || !row.change.actions.includes('delete') || !Object.values(teardownCollections).some(entry => entry.type === row.type)) continue;
    const id = row.change.before?.id;
    if (!id || teardownEndpoint(id, project, region)?.type !== row.type) throw new Error('Cannot identify the resource in the reviewed Google project and region.');
    ids.push(id);
  }
  return ids;
}

export function readTeardownResource(token: string, project: string, region: string, id: string): Promise<Response> {
  const target = teardownEndpoint(id, project, region);
  if (!target) throw new Error('The recorded teardown resource does not match this Google project and region.');
  return fetchWithRetry(target.url, { headers: { Authorization: `Bearer ${token}` } });
}

export function readBucket(token: string, bucket: string): Promise<Response> {
  return fetchWithRetry(`https://storage.googleapis.com/storage/v1/b/${bucket}`, { headers: { Authorization: `Bearer ${token}` } });
}

/** One page of a bucket's objects, every stored version included. */
export function listBucketObjects(token: string, bucket: string, pageToken?: string, prefix?: string): Promise<Response> {
  const url = new URL(`https://storage.googleapis.com/storage/v1/b/${bucket}/o`);
  url.searchParams.set('versions', 'true');
  if (prefix) url.searchParams.set('prefix', prefix);
  url.searchParams.set('fields', 'items(name,generation),nextPageToken');
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  return fetchWithRetry(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
}

/** Deletes one exact stored version of an object. */
export function deleteBucketObject(token: string, bucket: string, name: string, generation: string): Promise<Response> {
  return fetchWithRetry(`https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}?generation=${encodeURIComponent(generation)}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
}

/** Reads a project by id; its `name` carries the project number. */
export function readGcpProject(token: string, gcpProjectId: string): Promise<Response> {
  return fetchWithRetry(`https://cloudresourcemanager.googleapis.com/v3/projects/${gcpProjectId}`, { headers: { Authorization: `Bearer ${token}` } });
}

export async function readGcpProjectNumber(token: string, gcpProjectId: string): Promise<string | undefined> {
  const response = await readGcpProject(token, gcpProjectId);
  if (!response.ok) return undefined;
  const body = await response.json() as { name?: string; projectId?: string; state?: string };
  return /^projects\/[1-9][0-9]*$/.test(body.name ?? '') && body.projectId === gcpProjectId && body.state === 'ACTIVE'
    ? body.name!.slice('projects/'.length) : undefined;
}

/** Lists Cloud Logging entries matching a filter. */
export function listLogEntries(token: string, body: Record<string, unknown>, quotaProject?: string): Promise<Response> {
  return fetchWithRetry('https://logging.googleapis.com/v2/entries:list', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(quotaProject ? { 'X-Goog-User-Project': quotaProject } : {}) }, body: JSON.stringify(body),
  });
}

interface SignedObjectUrlInput {
  clientEmail: string;
  bucket: string;
  object: string;
  method: 'PUT' | 'GET';
  expiresSeconds: number;
  generation?: string;
  now?: Date;
}

function signedObjectUrlPayload(params: SignedObjectUrlInput): { path: string; query: string; toSign: string } {
  const now = params.now ?? new Date();
  const datetime = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const date = datetime.slice(0, 8);
  const scope = `${date}/auto/storage/goog4_request`;
  const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const path = `/${params.bucket}/${params.object.split('/').map(encode).join('/')}`;
  if (params.generation !== undefined && !/^[1-9]\d*$/.test(params.generation)) throw new Error('Invalid object generation.');
  const query = Object.entries({
    ...(params.generation ? { generation: params.generation } : {}),
    'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
    'X-Goog-Credential': `${params.clientEmail}/${scope}`,
    'X-Goog-Date': datetime,
    'X-Goog-Expires': String(params.expiresSeconds),
    'X-Goog-SignedHeaders': 'host',
  }).map(([key, value]) => `${encode(key)}=${encode(value)}`).sort().join('&');
  const canonical = [params.method, path, query, 'host:storage.googleapis.com', '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['GOOG4-RSA-SHA256', datetime, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
  return { path, query, toSign };
}

/**
 * V4 signed URL for one Cloud Storage object, signed locally with the
 * deployment identity's key. It grants exactly one method on one object and
 * expires; it carries no reusable credential.
 */
export function signedObjectUrl(params: SignedObjectUrlInput & { privateKey: string }): string {
  const { path, query, toSign } = signedObjectUrlPayload(params);
  const signature = crypto.createSign('RSA-SHA256').update(toSign).sign(params.privateKey, 'hex');
  return `https://storage.googleapis.com${path}?${query}&X-Goog-Signature=${signature}`;
}

/**
 * V4 signed URL for one Cloud Storage object, signed keyless via Google's IAM
 * Credentials API (:signBlob) so no static private key is needed.
 */
export async function signedObjectUrlWithIam(
  params: SignedObjectUrlInput & { token: string; fetchImpl?: typeof fetch }
): Promise<string> {
  const { path, query, toSign } = signedObjectUrlPayload(params);
  const read = params.fetchImpl ?? fetchWithRetry;
  const response = await read(
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(params.clientEmail)}:signBlob`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${params.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: Buffer.from(toSign, 'utf8').toString('base64') }),
    }
  );
  if (!response.ok) {
    throw new Error(`Google IAM signBlob failed with HTTP ${response.status} for ${params.clientEmail}. Ensure iamcredentials.googleapis.com is enabled and the deployment identity has Service Account Token Creator on itself.`);
  }
  const body = await response.json().catch(() => null) as { signedBlob?: unknown } | null;
  if (!body || typeof body.signedBlob !== 'string' || body.signedBlob.length === 0) {
    throw new Error('Google IAM signBlob did not return a signature.');
  }
  const signature = Buffer.from(body.signedBlob, 'base64').toString('hex');
  if (!signature) throw new Error('Google IAM signBlob returned an empty signature.');
  return `https://storage.googleapis.com${path}?${query}&X-Goog-Signature=${signature}`;
}

/** Native identities retained until the temporary transfer job and its credentials are confirmed gone. */
export interface TransferResources {
  gcpProjectId: string;
  region: string;
  jobId: string;
  secretIds: string[];
  ownershipToken?: string;
  jobUid?: string;
  /** When this record was last written (ms since 1970): at the start of a copy job, and again just before its run is requested. */
  recordedAt?: number;
  /** Written before jobs.create and advanced durably before the first :run request. */
  probe?: { stage: 'before-run' | 'run-may-be-submitted'; serviceAccount: string; etag?: string };
}
