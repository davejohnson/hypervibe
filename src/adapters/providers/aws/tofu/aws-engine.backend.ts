import { RejectedCloudCredential } from '../../../../domain/errors/rejected-cloud-credential.js';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { EngineAuthentication, InfrastructureEngineBackend } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { AwsEngineCredentials } from '../aws-engine.adapter.js';
import type { AwsSignInSession } from '../aws-signin.client.js';
import { awsProjectManagementRoleArn, awsProjectManagementRoleName } from './aws-project-state.js';
import { buildAwsConfiguration, type AwsEngineInput } from './aws-engine.config.js';

/** Pinned hashicorp/aws provider (at least two weeks old when pinned) and its lock hashes. */
export const AWS_PROVIDER_VERSION = '6.70.0';
const AWS_PROVIDER_LOCK_HASHES = [
  'h1:0ppSZxnkr2mXy+OT2fE6FDY8B84U5l77bpAIDyIzxq0=',
  'h1:8B3+vezC72MHmr3u5F5UWjCG4OrpjfKMLnPDyxjvrSo=',
  'h1:GMjGoPo8GZ5iafPgiBK2TVZ6uiwaDrPdIb8hrNGceus=',
  'h1:GOgheaNYt+Q3RnZEl0aIQjp/fYLEZHlWkXvmLk+12EU=',
  'h1:JtwMUJT134sVjOaDFY9FJh1Mpdd5rgTEfeP3+PvezxA=',
  'h1:K2u8xN6vPcBA24fwoyh4glebpIXprMzf9Q+omP0ditA=',
  'h1:Oua4xmevWH4nSpBpLNo3SYHFSMorAZtYYI0cndQPHDA=',
  'h1:RCdEQN76x2oY6wsOWxMuD1/aL++bSEWnVbHAB+vAZa4=',
  'h1:WPSxowy+7ffZgsKexf9VNGXL/SfoAEiB8oSfQ/BWr+s=',
  'h1:YwOjwe/o7JFnVz9H/xyAEEgHMVCYFtuX0/97iYAZmsc=',
  'h1:e3kiK7jos0/EN/Dc6U+vbKBU53knKU6ILErBv0zdGec=',
  'h1:f/fWBs1fWquPmk03fimTUDc4d871DeMA29TTa8dyjXA=',
  'h1:iSpEapMJUOzrewKXUa0FJICuC2cKmy6H1PNSHH4L1Hc=',
  'h1:kMw0FvF0bvj1L7fCSPlg6BApfzkBbTITDBtplJ1Vtek=',
  'h1:lPMlFm5WfsjVFaDOzMYxnfwcDqfRuHeesiIXUca9oJQ=',
];

export function isRejectedAwsKey(error: unknown): boolean {
  const response = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return response?.name === 'InvalidClientTokenId' && response.$metadata?.httpStatusCode === 403;
}

/**
 * OpenTofu runs as the project's deploy role: Hypervibe's stored key assumes
 * it for one hour and passes only those short-lived credentials to the engine.
 */
export async function awsEngineAuthentication(connection: AwsEngineCredentials, sessionPolicy?: Record<string, unknown>, signal?: AbortSignal, onCredentialRejected?: () => boolean): Promise<EngineAuthentication> {
  const sts = new STSClient({ region: connection.region, credentials: { accessKeyId: connection.accessKeyId, secretAccessKey: connection.secretAccessKey } });
  const assumed = await sts.send(new AssumeRoleCommand({ RoleArn: connection.roleArn, RoleSessionName: sessionPolicy ? 'hypervibe-database' : 'hypervibe-engine', DurationSeconds: sessionPolicy ? 900 : 3600, ...(sessionPolicy ? { Policy: JSON.stringify(sessionPolicy) } : {}) }), { abortSignal: signal }).catch(error => {
    if (isRejectedAwsKey(error) && onCredentialRejected?.()) throw new RejectedCloudCredential('AWS');
    throw error;
  });
  const credentials = assumed.Credentials;
  if (!credentials?.AccessKeyId || !credentials.SecretAccessKey || !credentials.SessionToken) throw new Error('AWS did not return deploy role credentials.');
  return {
    env: { AWS_ACCESS_KEY_ID: credentials.AccessKeyId, AWS_SECRET_ACCESS_KEY: credentials.SecretAccessKey, AWS_SESSION_TOKEN: credentials.SessionToken, AWS_REGION: connection.region },
    redact: [credentials.SecretAccessKey, credentials.SessionToken, connection.secretAccessKey],
  };
}

/** Only a verified, in-scope STS session reaches the infrastructure engine. */
export async function assumeAwsProjectRole(account: string, region: string, bucket: string, session: AwsSignInSession,
  signal?: AbortSignal): Promise<EngineAuthentication | { blocked: string }> {
  const { accessKeyId, secretAccessKey, sessionToken } = session;
  const sts = new STSClient({ region, credentials: { accessKeyId, secretAccessKey, sessionToken }, maxAttempts: 1 });
  const name = 'hypervibe-project-management';
  const roleArn = awsProjectManagementRoleArn(account, bucket);
  try {
    const assumed = await sts.send(new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: name, DurationSeconds: 3600 }), { abortSignal: signal });
    const creds = assumed.Credentials;
    if (assumed.AssumedRoleUser?.Arn !== `arn:aws:sts::${account}:assumed-role/${awsProjectManagementRoleName(bucket)}/${name}` ||
      !creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken || !creds.Expiration || creds.Expiration.getTime() <= Date.now()) {
      return { blocked: 'AWS did not verify a current session for the project management role.' };
    }
    return { env: { AWS_ACCESS_KEY_ID: creds.AccessKeyId, AWS_SECRET_ACCESS_KEY: creds.SecretAccessKey, AWS_SESSION_TOKEN: creds.SessionToken, AWS_REGION: region },
      redact: [creds.AccessKeyId, creds.SecretAccessKey, creds.SessionToken, accessKeyId, secretAccessKey, sessionToken] };
  } catch {
    return { blocked: `AWS did not authorize your sign-in to assume ${roleArn}. Check your IAM permission to assume this project role and sign in again.` };
  } finally { sts.destroy(); }
}

export const awsEngineBackend: InfrastructureEngineBackend<AwsEngineInput> = {
  provider: 'aws',
  engine: 'opentofu',
  capabilities: ['hosting'],
  providerRequirements: {
    aws: { source: 'hashicorp/aws', version: AWS_PROVIDER_VERSION, lockHashes: AWS_PROVIDER_LOCK_HASHES },
  },
  buildConfiguration: buildAwsConfiguration,
  // projectId is the AWS account; the probe proves the identity and the account it can reach.
  buildAuthenticationProbe: ({ projectId }) => ({
    files: {
      'provider.tf.json': { provider: { aws: [{ allowed_account_ids: [projectId] }] } },
      'probe.tf.json': {
        data: { aws_caller_identity: { current: {} }, aws_region: { current: {} } },
        output: {
          identity: { value: '${data.aws_caller_identity.current.arn}' },
          project_id: { value: '${data.aws_caller_identity.current.account_id}' },
          region: { value: '${data.aws_region.current.region}' },
        },
      },
    },
    resources: {},
  }),
};
