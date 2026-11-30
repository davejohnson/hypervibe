import { randomUUID } from 'node:crypto';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isAbsolute } from 'node:path';
import pg from 'pg';
import { startPostgres } from './pause-fixtures.js';

type Proof = { status: number; release: string; record: string | null };

/** Run the conformance record on an isolated PostgreSQL socket. Route the bound hostname to this local web app. */
export async function withRollbackSchemaFixture(hostname: string, servingRelease: () => 'A' | 'B',
  verify: (fixture: { record: string; migrate: () => Promise<void>; read: () => Promise<Proof> }) => Promise<void>) {
  const socket = process.env.HYPERVIBE_TEST_POSTGRES_SOCKET;
  if (socket && !isAbsolute(socket)) throw new Error('The test database requires a local Unix socket directory.');
  const postgres = socket ? undefined : await startPostgres('hv-rollback-schema');
  const db = postgres?.boot ?? new pg.Client({ host: socket, database: 'postgres' });
  const server = createServer(async (request, response) => {
    if (request.headers.host !== hostname || request.url !== '/release-proof') { response.writeHead(404).end(); return; }
    const release = servingRelease();
    try {
      const query = release === 'A' ? 'SELECT marker AS record FROM conformance_release_record WHERE id = 1'
        : 'SELECT record FROM conformance_release_record WHERE id = 1';
      const { rows } = await db.query(query);
      response.writeHead(200).end(JSON.stringify({ release, record: rows[0].record }));
    } catch (error) {
      response.writeHead((error as { code?: string }).code === '42703' ? 503 : 500).end(JSON.stringify({ release, record: null }));
    }
  });
  try {
    if (!postgres) await db.connect();
    const record = randomUUID();
    await db.query('CREATE TEMP TABLE conformance_release_record (id integer PRIMARY KEY, marker uuid NOT NULL, record uuid NOT NULL)');
    await db.query('INSERT INTO conformance_release_record VALUES (1, $1, $1)', [record]);
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const read = () => new Promise<Proof>((resolve, reject) => {
      const port = (server.address() as AddressInfo).port;
      get({ host: '127.0.0.1', port, path: '/release-proof', headers: { host: hostname } }, response => {
        let body = '';
        response.setEncoding('utf8').on('data', chunk => { body += chunk; });
        response.on('error', reject).on('end', () => {
          try { resolve({ ...JSON.parse(body), status: response.statusCode }); } catch (error) { reject(error); }
        });
      }).on('error', reject);
    });
    await verify({ record, read, migrate: async () => { await db.query('ALTER TABLE conformance_release_record DROP COLUMN marker'); } });
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    if (!postgres) await db.end();
    else if (!await postgres.stop()) throw new Error('The disposable PostgreSQL instance did not stop.');
  }
}
