import { cloudBucketBackupNames } from './aws-azure-bucket-backups.js';
import { awsProjectStateBucket } from './aws-project-operator.js';
import { awsEngineBackend } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import { awsProjectStoreConfiguration, awsProjectStoreFromState, awsProjectManagementRoleArn, awsProjectManagementRoleName } from '../adapters/providers/aws/tofu/aws-project-state.js';
import { inspectAwsMissingStoreResources } from '../adapters/providers/aws/tofu/aws-project-store-availability.js';
import { resolveAwsEngineContext } from './infrastructure-engine-aws.js';
import { signInToAws } from './aws-sign-in.js';
import type { PrepareProjectState } from './project-management-state.js';

export const prepareAwsProjectState: PrepareProjectState = async (ctx, params, repository) => {
  const context = await resolveAwsEngineContext(ctx, params.project, params.environmentName, params.spec);
  if ('blocked' in context) return context;
  const { accountId: account, region } = context.connection;
  const bucket = awsProjectStateBucket(repository, params.project.name, account, region);
  return { retirementScope: { provider: 'aws', accountId: account, region, prefix: context.prefix }, environment: context.environment, backend: awsEngineBackend, auth: { ...context.auth, projectState: undefined },
    partitions: [context.state, context.buildState, context.shared.state,
      ...Object.entries(params.spec.environments[params.environmentName]?.storage ?? {}).filter(([, storage]) => storage.automatedBackups)
        .map(([name]) => cloudBucketBackupNames(context.state, name, context.prefix).state)], configuration: awsProjectStoreConfiguration(account, region, bucket),
    label: `S3 bucket ${bucket} and its AWS KMS key in account ${account}, ${region}`,
    setupConsequences: `Creates IAM role ${awsProjectManagementRoleArn(account, bucket)} with Hypervibe’s existing account-wide app deployment permissions and access to this state bucket and key. Operators need permission to assume the role through their own IAM user or IAM Identity Center sign-in. The bucket and key policies deny access to GitHub deployment and application roles.`,
    available: (admin, missing) => inspectAwsMissingStoreResources(account, region, bucket, awsProjectManagementRoleName(bucket), { accessKeyId: admin.env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: admin.env.AWS_SECRET_ACCESS_KEY!, sessionToken: admin.env.AWS_SESSION_TOKEN }, missing),
    administrator: async () => {
      const login = await signInToAws({ region, context: { project: params.project.name, repository,
        purpose: 'create the shared project state store in this AWS account' } });
      if (login.status !== 'signed_in') {
        const blocked = login.status === 'waiting'
          ? (login.message.includes(login.url) ? `Finish AWS administrator sign-in: ${login.message}` : `Finish AWS administrator sign-in at ${login.url}`)
          : login.message;
        return { blocked };
      }
      if (login.session.accountId !== account) return { blocked: 'The AWS administrator signed in to a different account.' };
      const { accessKeyId, secretAccessKey, sessionToken } = login.session;
      return { env: { AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey, AWS_SESSION_TOKEN: sessionToken, AWS_REGION: region },
        redact: [accessKeyId, secretAccessKey, sessionToken] };
    },
    storeFromState: raw => awsProjectStoreFromState(account, region, bucket, raw),
    accepts: s => s.provider === 'aws' && s.account === account && s.region === region && s.bucket === bucket && s.key.startsWith(`arn:aws:kms:${region}:${account}:key/`) };
};
