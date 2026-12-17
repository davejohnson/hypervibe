import { z } from 'zod';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';

// A saved digest locates the build. Only Google's immutable source generation and
// the actual build steps can establish what went into that image.
const build = z.object({
  projectId: z.string(), id: z.string().min(1), status: z.literal('SUCCESS'), createTime: z.string(), finishTime: z.string(),
  images: z.tuple([z.string()]),
  results: z.object({ images: z.array(z.object({ name: z.string(), digest: z.string() })) }),
  steps: z.tuple([z.object({
    name: z.literal('gcr.io/cloud-builders/docker'), entrypoint: z.literal('bash'),
    args: z.tuple([z.literal('-lc'), z.string()]), dir: z.string().optional(),
    env: z.array(z.string()).max(0).optional(), secretEnv: z.array(z.string()).max(0).optional(),
    script: z.literal('').optional(),
  })]),
  options: z.object({
    env: z.array(z.string()).max(0).optional(), secretEnv: z.array(z.string()).max(0).optional(),
  }).optional(),
  sourceProvenance: z.object({ resolvedStorageSource: z.object({
    bucket: z.string(), object: z.string(), generation: z.string().regex(/^[1-9]\d*$/),
  }) }),
});
const page = z.object({ builds: z.array(z.unknown()).optional(), nextPageToken: z.string().optional() });

export async function verifyCloudBuildSource(token: string, input: {
  projectId: string; repository: string; image: string; bucket: string; objectPrefix: string;
  archive: Buffer; commitSha: string; directory?: string; script: (tag: string) => string;
  startedAt: number; beforeCommand: number;
}): Promise<void> {
  const { projectId, repository, image, bucket, objectPrefix, archive, commitSha } = input;
  const digest = image.split('@')[1];
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest) || image !== repository + '@' + digest) {
    throw new Error('The pending image does not belong to the selected service.');
  }
  const read = async (url: string) => {
    const response = await fetchWithRetry(url, {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error('Could not verify the original build source (HTTP ' + response.status + ').');
    return response;
  };
  const query = new URLSearchParams({ filter: 'status="SUCCESS" AND results.images.digest="' + digest + '"', pageSize: '20' });
  const tagPrefix = repository + ':' + commitSha.slice(0, 12) + '-';
  for (let index = 0; index < 10; index++) {
    const response = await read('https://cloudbuild.googleapis.com/v1/projects/' + projectId + '/builds?' + query);
    const result = page.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new Error('Google returned unreadable build history.');
    for (const item of result.data.builds ?? []) {
      const parsed = build.safeParse(item);
      if (!parsed.success) continue;
      const b = parsed.data;
      const tag = b.images[0];
      const step = b.steps[0];
      const source = b.sourceProvenance.resolvedStorageSource;
      const output = b.results.images.filter(i => i.name === tag);
      if (b.projectId !== projectId || !tag.startsWith(tagPrefix) || !/^\d{14}$/.test(tag.slice(tagPrefix.length))
        || output.length !== 1 || output[0].digest !== digest
        || (step.dir ?? '') !== (input.directory ?? '') || step.args[1] !== input.script(tag)
        || source.bucket !== bucket || !source.object.startsWith(objectPrefix)
        || !/^\d+\.tar\.gz$/.test(source.object.slice(objectPrefix.length))) continue;
      // The object and tag are stamped on the deployer's clock. Allow a bounded
      // clock difference only for Google's build timestamps.
      const uploaded = Number(source.object.slice(objectPrefix.length, -'.tar.gz'.length));
      const tagTime = (millis: number) => new Date(millis).toISOString().replace(/\D/g, '').slice(0, 14);
      const created = Date.parse(b.createTime);
      const finished = Date.parse(b.finishTime);
      const skew = 120_000;
      if (!(input.startedAt <= uploaded && uploaded <= input.beforeCommand
        && tagTime(uploaded) <= tag.slice(tagPrefix.length) && tag.slice(tagPrefix.length) <= tagTime(input.beforeCommand)
        && uploaded - skew <= created && created <= finished && finished <= input.beforeCommand + skew)) continue;
      const object = await read('https://storage.googleapis.com/storage/v1/b/' + encodeURIComponent(bucket)
        + '/o/' + encodeURIComponent(source.object) + '?alt=media&generation=' + source.generation);
      if (!object.body) throw new Error('Google returned an empty source archive.');
      let offset = 0;
      for await (const chunk of object.body) {
        if (!archive.subarray(offset, offset + chunk.length).equals(chunk)) throw new Error('The build source differs from the selected commit.');
        offset += chunk.length;
      }
      if (offset !== archive.length) throw new Error('The original build archive is incomplete.');
      return;
    }
    if (!result.data.nextPageToken) break;
    query.set('pageToken', result.data.nextPageToken);
  }
  throw new Error('No verified Google build matched the service, commit and image. No build or release command was started.');
}
