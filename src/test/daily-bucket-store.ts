import { Readable } from 'node:stream';
import { vi } from 'vitest';
import type { StorageObjectClient, StorageObjectPayload, StorageObjectRevision } from '../domain/ports/storage.port.js';

type Stored = { bytes: Buffer; revision: { etag: string; lastModified?: string; versionId?: string }; props?: Pick<StorageObjectPayload, 'contentType' | 'metadata'> };
export function store(initial: Record<string, string> = {}) {
  let version = 0;
  const records = new Map<string, Stored>();
  const insert = (key: string, bytes: Buffer, props?: Stored['props']) => records.set(key, { bytes, revision: { etag: String(++version) }, props });
  for (const [key, value] of Object.entries(initial)) insert(key, Buffer.from(value), { contentType: 'text/plain', metadata: { label: 'original' } });
  const list = vi.fn(async (options?: { prefix?: string; maxObjects?: number }) => [...records].filter(([key]) => key.startsWith(options?.prefix ?? ''))
    .map(([key, object]) => ({ key, size: object.bytes.length, revision: object.revision })));
  const get = vi.fn(async (key: string, revision?: StorageObjectRevision) => {
    const object = records.get(key);
    if (!object || (revision && revision.etag !== object.revision.etag)) throw new Error('Missing or changed object.');
    return { ...object.props, size: object.bytes.length, body: Readable.from([object.bytes]), revision: object.revision };
  });
  const put = vi.fn(async (key: string, object: StorageObjectPayload, condition?: { ifAbsent?: boolean }) => {
    const chunks = [];
    for await (const chunk of object.body as Readable) chunks.push(Buffer.from(chunk));
    if (!condition?.ifAbsent || records.has(key)) throw new Error('Create-only write failed.');
    insert(key, Buffer.concat(chunks), { contentType: object.contentType, metadata: object.metadata });
  });
  const remove = vi.fn(async (key: string, revision?: StorageObjectRevision) => {
    if (!revision?.etag || records.get(key)?.revision.etag !== revision.etag) throw new Error('Conditional delete failed.');
    records.delete(key);
  });
  return { records, insert, get, put, remove, list, client: { list, get, put, remove, destroy() {} } satisfies StorageObjectClient };
}
