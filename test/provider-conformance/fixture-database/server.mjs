import http from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// One file, five roles. `node server.mjs` serves HTTP; `worker` writes a heartbeat for as long as it runs;
// `scheduled` writes one heartbeat and exits; `ondemand` finishes SQL-polled queued jobs; `queueworker`
// exposes POST /_hypervibe/drain for queue-triggered on-demand workers. All use the DATABASE_URL
// Hypervibe injects, so a passing check proves each workload ran and reached the database.
const role = ['worker', 'scheduled', 'ondemand', 'queueworker'].includes(process.argv[2]) ? process.argv[2] : 'web';

function pool() {
  // Google Cloud hands the app a socket inside the container (`?host=/cloudsql/...`), which has no TLS of its own.
  if (/[?&]host=%2F|[?&]host=\//.test(process.env.DATABASE_URL)) return new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 10_000 });
  const url = new URL(process.env.DATABASE_URL);
  // Encrypted, but the certificate is not verified: this throwaway app carries no provider CA bundle.
  url.search = '';
  return new pg.Pool({ connectionString: url.toString(), ssl: { rejectUnauthorized: false }, max: 2, connectionTimeoutMillis: 10_000 });
}

const database = process.env.DATABASE_URL ? pool() : undefined;
const releaseId = process.env.CONFORMANCE_RELEASE_ID;
const failedCandidate = process.env.CONFORMANCE_FAIL_READINESS === '1';

async function beat(who) {
  await database.query('CREATE TABLE IF NOT EXISTS conformance_heartbeat (role text PRIMARY KEY, at timestamptz NOT NULL)');
  await database.query('INSERT INTO conformance_heartbeat (role, at) VALUES ($1, now()) ON CONFLICT (role) DO UPDATE SET at = now()', [who]);
}

async function recent(who, minutes) {
  const fresh = await database.query('SELECT 1 FROM conformance_heartbeat WHERE role = $1 AND at > now() - make_interval(mins => $2)', [who, minutes]);
  return fresh.rowCount === 1;
}

const jobsTable = "CREATE TABLE IF NOT EXISTS conformance_jobs (id bigserial PRIMARY KEY, status text NOT NULL, run_at timestamptz NOT NULL DEFAULT now(), done_at timestamptz)";
const queueJobsTable = "CREATE TABLE IF NOT EXISTS conformance_queue_jobs (id bigserial PRIMARY KEY, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), done_at timestamptz)";

/** Queues one job unless one is waiting or was finished in the last two minutes; true when one finished in the last five. */
async function onDemandWork() {
  await database.query(jobsTable);
  const done = await database.query("SELECT (max(done_at) > now() - interval '2 minutes') AS just, (max(done_at) > now() - interval '5 minutes') AS lately FROM conformance_jobs WHERE status = 'done'");
  const queued = await database.query("SELECT 1 FROM conformance_jobs WHERE status = 'queued' LIMIT 1");
  if (!queued.rowCount && done.rows[0].just !== true) await database.query("INSERT INTO conformance_jobs (status) VALUES ('queued')");
  return done.rows[0].lately === true;
}

/** Best-effort wake doorbell for queue-triggered on-demand workers across GCP, AWS, and Azure. */
async function wakeQueueWorker(target = process.env.WORKER_WAKE_URL_QUEUEWORKER || process.env.WORKER_WAKE_URL) {
  if (!target) return;
  try {
    if (target.startsWith('arn:aws:states:')) {
      const { SFNClient, StartExecutionCommand } = await import('@aws-sdk/client-sfn');
      const sfn = new SFNClient({});
      try {
        await sfn.send(new StartExecutionCommand({ stateMachineArn: target, input: '{}' }));
      } finally {
        sfn.destroy();
      }
      return;
    }
    const headers = { 'content-type': 'application/json' };
    if (target.startsWith('https://cloudtasks.googleapis.com/')) {
      const token = (await (await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3_000) })).json()).access_token;
      headers.authorization = `Bearer ${token}`;
    }
    await fetch(target, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(5_000) });
  } catch { /* Best-effort doorbell: the 5-minute fallback schedule covers missed wakes. */ }
}

/** Queues one job for the queue-triggered on-demand worker and rings WORKER_WAKE_URL; true when one finished in the last five minutes. */
async function queueOnDemandWork() {
  await database.query(queueJobsTable);
  const done = await database.query("SELECT (max(done_at) > now() - interval '2 minutes') AS just, (max(done_at) > now() - interval '5 minutes') AS lately FROM conformance_queue_jobs WHERE status = 'done'");
  const queued = await database.query("SELECT 1 FROM conformance_queue_jobs WHERE status = 'queued' LIMIT 1");
  if (!queued.rowCount && done.rows[0].just !== true) {
    await database.query("INSERT INTO conformance_queue_jobs (status) VALUES ('queued')");
    await wakeQueueWorker();
  } else if (queued.rowCount && done.rows[0].lately !== true) {
    await wakeQueueWorker();
  }
  return done.rows[0].lately === true;
}

/** Writes a file with the workload's own identity and reads it back. No keys are involved on any cloud. */
async function storageRoundTrip() {
  const text = `conformance ${Date.now()}`;
  if (process.env.OBJECT_STORAGE_PROVIDER === 's3') {
    const { S3Client, PutObjectCommand, GetObjectCommand } = await import('@aws-sdk/client-s3');
    const s3 = new S3Client({});
    const at = { Bucket: process.env.OBJECT_STORAGE_BUCKET, Key: 'conformance.txt' };
    await s3.send(new PutObjectCommand({ ...at, Body: text }));
    return await (await s3.send(new GetObjectCommand(at))).Body.transformToString() === text;
  }
  if (process.env.OBJECT_STORAGE_PROVIDER === 'azureblob') {
    const identity = new URL(process.env.IDENTITY_ENDPOINT);
    identity.searchParams.set('resource', 'https://storage.azure.com/');
    identity.searchParams.set('api-version', '2019-08-01');
    identity.searchParams.set('client_id', process.env.AZURE_CLIENT_ID);
    const token = (await (await fetch(identity, { headers: { 'X-IDENTITY-HEADER': process.env.IDENTITY_HEADER }, signal: AbortSignal.timeout(10_000) })).json()).access_token;
    const blob = `${process.env.AZURE_STORAGE_BLOB_ENDPOINT}${process.env.AZURE_STORAGE_CONTAINER_NAME}/conformance.txt`;
    const headers = { authorization: `Bearer ${token}`, 'x-ms-version': '2021-08-06' };
    const put = await fetch(blob, { method: 'PUT', headers: { ...headers, 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' }, body: text, signal: AbortSignal.timeout(10_000) });
    if (put.status !== 201) return false;
    const got = await fetch(blob, { headers, signal: AbortSignal.timeout(10_000) });
    return got.status === 200 && await got.text() === text;
  }
  if (process.env.OBJECT_STORAGE_PROVIDER === 'gcs') {
    const token = (await (await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(10_000) })).json()).access_token;
    const bucket = encodeURIComponent(process.env.OBJECT_STORAGE_BUCKET);
    const headers = { authorization: `Bearer ${token}` };
    const object = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/conformance.txt`;
    const put = await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=conformance.txt`,
      { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: text, signal: AbortSignal.timeout(10_000) });
    if (put.status !== 200) return false;
    const got = await fetch(`${object}?alt=media`, { headers, signal: AbortSignal.timeout(10_000) });
    // The file stays: teardown has to empty the bucket itself.
    return got.status === 200 && await got.text() === text;
  }
  return false;
}

if (role === 'worker') {
  const tick = () => beat('worker').catch(() => undefined);
  tick();
  setInterval(tick, 15_000);
} else if (role === 'scheduled') {
  // One run of the schedule: record it and stop, so the platform sees a finished job.
  beat('scheduled').then(() => process.exit(0), () => process.exit(1));
} else if (role === 'ondemand') {
  // Runs only while the platform sees queued work. Each job takes one pass.
  const work = () => database.query(jobsTable)
    .then(() => database.query("UPDATE conformance_jobs SET status = 'done', done_at = now() WHERE status = 'queued'")).catch(() => undefined);
  work();
  setInterval(work, 5_000);
} else if (role === 'queueworker') {
  const port = Number(process.env.PORT || 8080);
  const server = http.createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.url === '/health') {
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (request.method === 'POST' && request.url?.split('?')[0] === '/_hypervibe/drain') {
      try {
        await database.query(queueJobsTable);
        const updated = await database.query("UPDATE conformance_queue_jobs SET status = 'done', done_at = now() WHERE status = 'queued' RETURNING id");
        response.end(JSON.stringify({ drained: updated.rowCount ?? 0, hasMore: false }));
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ ok: false }));
      }
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ ok: false }));
  });
  process.once('SIGTERM', () => server.close(() => process.exit(0)));
  process.once('SIGINT', () => server.close(() => process.exit(0)));
  server.listen(port, '0.0.0.0');
} else {
  const port = Number(process.env.PORT || 8080);
  http.createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/health') {
      const fixtureLog = request.headers['x-hypervibe-fixture-log'];
      const marked = typeof fixtureLog === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(fixtureLog);
      if (marked) console.log(`Hypervibe fixture log ${fixtureLog}`);
      response.statusCode = failedCandidate ? 503 : 200;
      response.end(JSON.stringify({ ok: !failedCandidate, ...(marked && { fixtureLog }) }));
      return;
    }
    if (releaseId && request.url.split('?')[0] === '/release-proof') {
      response.setHeader('cache-control', 'no-store');
      try {
        // This route only reads. It cannot recreate a row lost during recovery.
        const { rows } = await database.query('SELECT marker FROM conformance_release_record WHERE id = 1');
        if (rows.length !== 1) throw new Error();
        response.end(JSON.stringify({ releaseId, record: rows[0].marker,
          entrypoint: process.env.CONFORMANCE_ENTRYPOINT === '1', startedWith: process.argv[2] ?? null }));
      } catch { response.statusCode = 503; response.end('{}'); }
      return;
    }
    const body = { service: 'hypervibe-provider-conformance', revision: process.env.CONFORMANCE_APP_REVISION || 'unknown',
      // How this process was started: through the image's own entrypoint or not, and with which first argument.
      entrypoint: process.env.CONFORMANCE_ENTRYPOINT === '1', startedWith: process.argv[2] ?? null,
      database: false, worker: false, scheduled: false, onDemand: false, queueWorker: false, storage: false };
    // Errors can carry connection details; the booleans are the whole answer.
    try {
      await beat('web');
      if (releaseId && !failedCandidate) {
        await database.query('CREATE TABLE IF NOT EXISTS conformance_release_record (id integer PRIMARY KEY, marker uuid NOT NULL)');
        await database.query('INSERT INTO conformance_release_record VALUES (1, $1) ON CONFLICT DO NOTHING', [randomUUID()]);
      }
      body.database = true;
      body.worker = await recent('worker', 2);
      body.scheduled = await recent('scheduled', 5);
      body.onDemand = await onDemandWork();
      body.queueWorker = await queueOnDemandWork();
    } catch { /* reported as false */ }
    try { body.storage = await storageRoundTrip(); } catch { /* reported as false */ }
    response.end(JSON.stringify(body));
  }).listen(port, '0.0.0.0');
}
