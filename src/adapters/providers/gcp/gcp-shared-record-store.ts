export type SharedRecordRead = { status: 'present'; value: unknown; generation: string } | { status: 'absent' } | { status: 'unknown'; reason: string };
export interface SharedRecordStore {
  read(): Promise<SharedRecordRead>;
  /** Replaces exactly the copy with this generation. "0" means there must be none yet. */
  write(value: unknown, generation: string): Promise<{ ok: true; generation: string } | { ok: false; reason: string }>;
}

/** One small JSON object in a project's state bucket, read and written with the operator's own sign-in. */
export function googleRecordStore(bucket: string, object: string, token: () => Promise<string>): SharedRecordStore {
  const name = encodeURIComponent(object);
  const headers = async () => ({ Authorization: `Bearer ${await token()}` });
  const failed = (action: string, detail: string) => `Google Cloud Storage ${action} (${detail}).`;
  return {
    async read() {
      try {
        const response = await fetch(`https://storage.googleapis.com/storage/v1/b/${bucket}/o/${name}?alt=media`,
          { headers: await headers(), signal: AbortSignal.timeout(20_000) });
        if (response.status === 404) { await response.body?.cancel(); return { status: 'absent' }; }
        const generation = response.headers.get('x-goog-generation');
        if (!response.ok || !generation || !/^\d+$/.test(generation)) { await response.body?.cancel(); return { status: 'unknown', reason: failed('did not return it', `status ${response.status}`) }; }
        return { status: 'present', value: await response.json(), generation };
      } catch { return { status: 'unknown', reason: 'Google Cloud Storage could not be reached or this computer is not signed in to the project.' }; }
    },
    async write(value, generation) {
      try {
        const response = await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${name}&ifGenerationMatch=${generation}`,
          { method: 'POST', headers: { ...await headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal: AbortSignal.timeout(20_000) });
        const saved = response.ok ? await response.json() as { generation?: unknown } : (await response.body?.cancel(), undefined);
        if (response.status === 412) return { ok: false, reason: 'someone else changed the shared copy first' };
        return typeof saved?.generation === 'string' && /^\d+$/.test(saved.generation) ? { ok: true, generation: saved.generation }
          : { ok: false, reason: failed('did not save it', `status ${response.status}`) };
      } catch { return { ok: false, reason: 'Google Cloud Storage could not be reached or this computer is not signed in to the project.' }; }
    },
  };
}
