import { z } from 'zod';
import type { LocalCloudLogin } from '../adapters/providers/local-cloud-login.js';

// Interfaces reach the machine's logins through the application layer, never a provider adapter.
export { readLocalCloudAccounts } from '../adapters/providers/local-cloud-login.js';
import { readLocalCloudLogin as observeLogin, machineLogins } from '../adapters/providers/local-cloud-login.js';
import { operatorLogin } from '../lib/operator-login.js';
import { awsSignIns } from './aws-sign-in.js';
import { azureSignIns } from './azure-sign-in.js';
import type { ReportCloudTarget } from '../domain/plan/plan-report.js';
import type { CommandEnvelope } from './results.js';

export type CloudLoginReader = (target: ReportCloudTarget) => Promise<LocalCloudLogin>;

// Plan decoration must never prompt for credentials or substitute a different machine login.
export const readLocalCloudLogin: CloudLoginReader = async target => {
  let login, stored;
  try {
    login = operatorLogin(target.provider === 'gcp' ? 'cloudrun' : target.provider);
    stored = login?.readAccess?.();
  }
  catch { return { status: 'unknown', reason: 'Could not read the local account choice. Choose your account for this project again.' }; }
  if (!login) return observeLogin(target);
  if (target.provider === 'gcp') {
    const google = stored?.provider === 'cloudrun' ? stored : undefined;
    if (google) return observeLogin(target, { ...machineLogins, googleLogin: async () => google });
  } else if (target.provider === 'aws') {
    const aws = stored?.provider === 'aws' ? stored : awsSignIns.current(login);
    if (aws) return observeLogin(target, { ...machineLogins, awsCaller: async () => ({ Arn: aws.identityArn, Account: aws.accountId }) });
  } else {
    const azure = stored?.provider === 'azure' ? stored : azureSignIns.current(login);
    if (azure) return observeLogin(target, { ...machineLogins, azureToken: async () => azure.accessToken });
  }
  return login.identity ? { status: 'not_signed_in' } : observeLogin(target);
};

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
