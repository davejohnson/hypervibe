import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const proofSchema = z.object({
  releaseId: z.string(), record: z.uuid(), entrypoint: z.boolean(), startedWith: z.string().nullable(),
});
type ReleaseProof = z.infer<typeof proofSchema>;

export const failingReadinessInstruction = '\nENV CONFORMANCE_RELEASE_ID=unhealthy-candidate CONFORMANCE_FAIL_READINESS=1\n';

export function readinessConfigurationChange(baselineDockerfile: string, candidateDockerfile: string, committedAt: string) {
  if (baselineDockerfile.includes('CONFORMANCE_FAIL_READINESS') || candidateDockerfile !== baselineDockerfile + failingReadinessInstruction) {
    throw new Error('The committed images do not show the expected readiness change.');
  }
  return { setting: 'CONFORMANCE_FAIL_READINESS', before: 'unset', after: 'force-readiness-failure', committedAt: new Date(committedAt).toISOString() };
}

/** Read the same bound HTTPS hostname on both sides of the deliberate failed release. */
export async function readReleaseProof(origin: string, expected: string, before?: ReleaseProof, request = fetch): Promise<ReleaseProof> {
  const url = new URL('/release-proof', origin);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Recovery proof needs a public HTTPS hostname.');
  url.searchParams.set('sample', randomUUID());
  const response = await request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error('The public hostname did not return the release proof.');
  const proof = proofSchema.safeParse(await response.json());
  if (!proof.success || proof.data.releaseId !== expected) throw new Error('The public hostname did not identify the expected release and database record.');
  if (before && (proof.data.record !== before.record || proof.data.entrypoint !== before.entrypoint || proof.data.startedWith !== before.startedWith)) {
    throw new Error('The public hostname did not retain the previous database record and startup command.');
  }
  return proof.data;
}

export function assertFailedWebRelease(value: unknown, environment: string, provider?: string): void {
  const failure = z.object({ ok: z.literal(false), error: z.object({ code: z.literal('PROVIDER_ERROR'), details: z.object({
    environment: z.literal(environment), results: z.tuple([z.object({ service: z.literal('web'), status: z.literal('failed'),
      imageUri: z.string().min(1), message: z.string(), health: z.object({ status: z.number() }).optional(),
      observedServing: z.object({ image: z.string().min(1) }).optional() })]),
  }) }) }).safeParse(value);
  if (failure.success) {
    const web = failure.data.error.details.results[0];
    if (web.health?.status === 503 || /did not become healthy|revision [\w-]+ unhealthy/i.test(web.message)) return;
    if (provider === 'azure' && web.message.startsWith('The candidate did not complete rollout.') && web.health?.status === 200
      && web.observedServing && web.observedServing.image !== web.imageUri) return;
  }
  throw new Error('The release did not provide a terminal health-related failure for the selected web image.');
}
