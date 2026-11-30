import { expect, vi } from 'vitest';

export const config = { version: 1, provider: 'gcs', projectId: 'example-project', projectNumber: '7654321',
  sourceBucket: 'workload-files', sourceTimeCreated: '2026-01-01T00:00:00Z', archiveBucket: 'workload-archive',
  archiveTimeCreated: '2026-02-01T00:00:00.120Z', serviceAccountEmail: 'backup@example-project.iam.gserviceaccount.com' };
export const userKey = '2026/customer file.pdf';
export const original = Buffer.from('unchanged original document');
type ObjectMeta = {
  name: string; size: string; generation: string; metageneration: string; contentType: string; metadata?: Record<string, string>;
};

/** Google Cloud Run metadata and Cloud Storage JSON API. No control-plane
 * credentials, source writes, or unconditioned overwrites are accepted. */
export function google() {
  const objects = new Map<string, { bytes: Buffer; meta: ObjectMeta }>();
  objects.set(config.sourceBucket + '/' + userKey, { bytes: original, meta: { name: userKey, size: String(original.length),
    generation: '42', metageneration: '1', contentType: 'application/pdf', metadata: { label: 'original' } } });
  const bucketMetadata = new Map([[config.sourceBucket, { name: config.sourceBucket, projectNumber: config.projectNumber, timeCreated: '2026-01-01T00:00:00.000Z' }],
    [config.archiveBucket, { name: config.archiveBucket, projectNumber: config.projectNumber, timeCreated: '2026-02-01T00:00:00.12Z' }]]);
  let generation = 100;
  const instance = new Map([['project/project-id', config.projectId], ['project/numeric-project-id', config.projectNumber],
    ['instance/service-accounts/default/email', config.serviceAccountEmail], ['instance/service-accounts/default/token',
      JSON.stringify({ token_type: 'Bearer', access_token: 'synthetic-workload-token', expires_in: 3500 })]]);
  const request = vi.fn<typeof fetch>(async (input, init = {}) => {
    const url = new URL(String(input)), headers = new Headers(init.headers), method = init.method ?? 'GET';
    if (url.hostname === 'metadata.google.internal') {
      expect(headers.get('Metadata-Flavor')).toBe('Google'); expect(init.redirect).toBe('error');
      const value = instance.get(url.pathname.slice('/computeMetadata/v1/'.length));
      return new Response(value, { status: value ? 200 : 404, headers: { 'Metadata-Flavor': 'Google' } });
    }
    expect(headers.get('Authorization')).toMatch(/^Bearer synthetic-(?:workload|observer)-token$/);
    expect(url.origin).toBe('https://storage.googleapis.com');
    const match = url.pathname.match(/^\/(upload\/)?storage\/v1\/b\/([^/]+)(?:\/(o)(?:\/(.+))?)?$/)!;
    const bucket = match[2], name = decodeURIComponent(match[4] ?? url.searchParams.get('name') ?? '');
    if (!match[3]) return Response.json(bucketMetadata.get(bucket));
    const key = bucket + '/' + name;
    if (method !== 'GET') expect(bucket).toBe(config.archiveBucket);
    if (method === 'POST' && match[1]) {
      expect(url.searchParams.get('ifGenerationMatch')).toBe('0');
      if (objects.has(key)) return new Response(null, { status: 412 });
      const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
      const meta = { name, size: String(bytes.length), contentType: headers.get('content-type') ?? 'application/octet-stream',
        generation: String(++generation), metageneration: '1' };
      objects.set(key, { bytes, meta }); return Response.json(meta);
    }
    if (!name && method === 'GET') return Response.json({ items: [...objects.entries()]
      .filter(([key, object]) => key.startsWith(bucket + '/') && object.meta.name.startsWith(url.searchParams.get('prefix') ?? ''))
      .map(([, object]) => object.meta) });
    const stored = objects.get(key);
    if (!stored) return new Response(null, { status: 404 });
    for (const [query, actual] of [['ifGenerationMatch', stored.meta.generation], ['ifMetagenerationMatch', stored.meta.metageneration]]) {
      if (url.searchParams.has(query) && url.searchParams.get(query) !== actual) return new Response(null, { status: 412 });
    }
    if (method === 'PATCH') {
      expect(url.searchParams.get('ifGenerationMatch')).toBe(stored.meta.generation);
      Object.assign(stored.meta, JSON.parse(String(init.body))); stored.meta.metageneration = String(Number(stored.meta.metageneration) + 1);
      return Response.json(stored.meta);
    }
    expect(method).toBe('GET');
    if (url.searchParams.get('alt') !== 'media') return Response.json(stored.meta);
    expect(url.searchParams.get('ifGenerationMatch')).toBe(stored.meta.generation);
    expect(url.searchParams.get('ifMetagenerationMatch')).toBe(stored.meta.metageneration);
    return new Response(new Uint8Array(stored.bytes), { headers: { 'content-length': stored.meta.size,
      'x-goog-generation': stored.meta.generation, 'x-goog-metageneration': stored.meta.metageneration } });
  });
  return { request, objects, instance, bucketMetadata };
}
