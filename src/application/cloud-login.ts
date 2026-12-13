import { z } from 'zod';
import type { LocalCloudLogin } from '../adapters/providers/local-cloud-login.js';

// Interfaces reach the machine's logins through the application layer, never a provider adapter.
export { readLocalCloudAccounts, readLocalCloudLogin } from '../adapters/providers/local-cloud-login.js';
import type { ReportCloudTarget } from '../domain/plan/plan-report.js';
import type { CommandEnvelope } from './results.js';

export type CloudLoginReader = (target: ReportCloudTarget) => Promise<LocalCloudLogin>;

const cloudTarget: z.ZodType<ReportCloudTarget> = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('gcp'), projectId: z.string() }),
  z.object({ provider: z.literal('aws'), accountId: z.string(), region: z.string().optional(), partition: z.string().optional() }),
  z.object({ provider: z.literal('azure'), subscriptionId: z.string(), resourceGroup: z.string().optional(), tenantId: z.string().optional() }),
]);

/** Adds who is signed in on this machine to any result that names the cloud account it changes. */
export async function withCloudLogin(envelope: CommandEnvelope, read: CloudLoginReader): Promise<CommandEnvelope> {
  const data = z.object({ cloudTarget }).loose().safeParse(envelope.data);
  if (!envelope.ok || !data.success) return envelope;
  return { ...envelope, data: { ...data.data, cloudLogin: await read(data.data.cloudTarget) } };
}
