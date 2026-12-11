import { isRejectedAwsKey } from './tofu/aws-engine.backend.js';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { isDeepStrictEqual } from 'node:util';
import {
  AttachRolePolicyCommand, CreateAccessKeyCommand, DeleteRoleCommand, DeleteRolePolicyCommand, DetachRolePolicyCommand, ListAttachedRolePoliciesCommand, ListRolePoliciesCommand, ListRolesCommand, CreateOpenIDConnectProviderCommand, CreatePolicyCommand, CreatePolicyVersionCommand,
  CreateRoleCommand, CreateUserCommand, DeletePolicyVersionCommand, GetPolicyCommand, GetPolicyVersionCommand, GetRoleCommand, GetUserCommand, IAMClient,
  ListAccessKeysCommand, ListOpenIDConnectProvidersCommand, ListPolicyVersionsCommand, NoSuchEntityException, waitUntilRoleExists, PutUserPolicyCommand, UpdateAssumeRolePolicyCommand,
} from '@aws-sdk/client-iam';
import type { AwsSignInSession } from './aws-signin.client.js';
import { readRolePolicies, sameDocument, tagged } from './aws-setup-iam-reads.js';
import { AWS_WEB_INFRASTRUCTURE_ROLE, awsWebInfrastructureRoleArn } from './tofu/aws-engine.config.js';

/**
 * One-time AWS setup, mirroring GCP: the person signs in once (any admin,
 * including root), approves this exact list, and Hypervibe creates its own
 * limited access. Afterwards the sign-in is not used again.
 *
 * - hypervibe-local (IAM user): this computer's credential; it can only
 *   assume Hypervibe deploy roles. Stored encrypted locally; the key has no expiry.
 * - hypervibe-deploy-<project> (role): what OpenTofu deploys with, from this
 *   computer and from the repository's GitHub Actions (keyless OIDC).
 * - hypervibe-app-boundary (policy): the most any role Hypervibe creates for
 *   the app can do. The deploy role can create app roles only under
 *   /hypervibe/app/ and only with this boundary, so it cannot escalate.
 * - hypervibe-web-infrastructure (role): only Amazon ECS can use it, to manage
 *   the load balancer, certificate and scaling of web services (AWS's own policy).
 */
export const AWS_SETUP_VERSION = 'aws-v1';
export const AWS_PATH = '/hypervibe/';
export const AWS_APP_ROLE_PATH = '/hypervibe/app/';
export const LOCAL_USER = 'hypervibe-local';
export const LOCAL_USER_POLICY = 'assume-hypervibe-deploy-roles';
export const BOUNDARY = 'hypervibe-app-boundary';
export const DEPLOY_POLICY = 'hypervibe-deploy';
export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
/** AWS's managed policy for the role ECS Express Mode manages web service infrastructure with. */
export const WEB_INFRASTRUCTURE_POLICY = 'arn:aws:iam::aws:policy/service-role/AmazonECSInfrastructureRoleforExpressGatewayServices';
export const WEB_INFRASTRUCTURE_TRUST = { Version: '2012-10-17', Statement: [{ Sid: 'AllowAccessInfrastructureForECSExpressServices', Effect: 'Allow', Principal: { Service: 'ecs.amazonaws.com' }, Action: 'sts:AssumeRole' }] };

/** Earlier versions created one deploy role per project; setup retires them in favor of the account role. */
export const deployRoleName = (project: string) => `hypervibe-deploy-${project.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40)}`;
/** One deploy role per account, so a new project needs no new sign-in. */
export const ACCOUNT_DEPLOY_ROLE = 'hypervibe-deploy';

/** GitHub owners whose repositories' Actions may use the deploy role, read from its current trust. */
export function trustedGitHubOwners(trust: string | undefined): string[] {
  if (!trust) return [];
  try {
    const document = JSON.parse(decodeURIComponent(trust)) as { Statement?: Array<{ Condition?: { StringLike?: Record<string, string | string[]> } }> };
    const subjects = (document.Statement ?? []).flatMap((statement) => [statement.Condition?.StringLike?.[`${GITHUB_OIDC_HOST}:sub`] ?? []].flat());
    return [...new Set(subjects.map((subject) => /^repo:([^/]+)\/\*$/.exec(subject)?.[1]).filter((owner): owner is string => Boolean(owner)))].sort();
  } catch {
    return [];
  }
}

/** Services the app's own runtime roles may use (the permissions boundary). */
export function appBoundaryDocument(runtimeObservation = false, outboundWebIdentity = true): Record<string, unknown> {
  return {
    Version: '2012-10-17',
    Statement: [
      { Sid: 'AppServices', Effect: 'Allow', Resource: '*', Action: [
        's3:*', 'rds-data:*', 'rds-db:connect', 'logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'sqs:*', 'sns:Publish',
        'ses:SendEmail', 'ses:SendRawEmail', 'xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'lambda:InvokeFunction',
        'ecr:GetAuthorizationToken', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchCheckLayerAvailability',
        // Image builds (CodeBuild's role) push to the environment's registry.
        'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage',
        // The on-demand worker waker reads pending work and sets the worker's task count.
        'ecs:DescribeServices', 'ecs:UpdateService', 'ecs:RunTask', 'scheduler:*', 'events:PutEvents', 'states:StartExecution', 'states:StartSyncExecution',
        // ...and checks whether the database is paused before counting, so counting never wakes it.
        'cloudwatch:GetMetricData',
      ] },
      // A separate, environment-scoped CI role uses these operations. A boundary
      // is a ceiling only: runtime/build roles do not gain these permissions.
      { Sid: 'CiReleaseCeiling', Effect: 'Allow', Resource: '*', Action: [
        'ecs:DescribeExpressGatewayService', 'ecs:UpdateExpressGatewayService', 'ecs:DescribeServiceDeployments',
        'codebuild:BatchGetProjects', 'codebuild:StartBuild', 'codebuild:BatchGetBuilds', 'ecr:DescribeImages', 'ecs:DescribeTaskDefinition', 'ecs:RegisterTaskDefinition',
      ] },
      ...(runtimeObservation ? [{ Sid: 'ObservationCeiling', Effect: 'Allow', Resource: '*', Action: ['ecs:ListTasks', 'ecs:DescribeTasks', 'logs:FilterLogEvents'] }] : []),
      // Outbound OIDC federation (OpenAI/Anthropic): a ceiling only; roles still need explicit audience-scoped grants.
      ...(outboundWebIdentity ? [{ Sid: 'OutboundWebIdentityCeiling', Effect: 'Allow', Action: 'sts:GetWebIdentityToken', Resource: '*', Condition: { NumericLessThanEquals: { 'sts:DurationSeconds': 900 } } }] : []),
      { Sid: 'CiTaskRevisionTags', Effect: 'Allow', Action: ['ecs:TagResource'], Resource: 'arn:aws:ecs:*:*:task-definition/hv-*:*',
        Condition: { StringEquals: { 'ecs:CreateAction': 'RegisterTaskDefinition' } } },
      // The worker waker reads pending work with its own read-only database login.
      { Sid: 'WakerLogin', Effect: 'Allow', Action: 'secretsmanager:GetSecretValue', Resource: 'arn:aws:secretsmanager:*:*:secret:hypervibe/*' },
      { Sid: 'AppSecrets', Effect: 'Allow', Action: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath', 'kms:Decrypt'], Resource: '*' },
      { Sid: 'PassOnlyAppRoles', Effect: 'Allow', Action: 'iam:PassRole', Resource: `arn:aws:iam::*:role${AWS_APP_ROLE_PATH}*` },
    ],
  };
}

function customDomainStatements(account: string) {
  const distribution = `arn:aws:cloudfront::${account}:distribution/*`;
  const certificate = `arn:aws:acm:us-east-1:${account}:certificate/*`;
  const scope = ['hv-environment', 'hv-domain', 'hv-service'];
  const tagKeys = ['managed-by', ...scope];
  const nonemptyScope = (kind: 'RequestTag' | 'ResourceTag') => Object.fromEntries(scope.map(key => [`aws:${kind}/${key}`, '?*']));
  return [
    { Effect: 'Allow', Action: 'cloudfront:ListDistributions', Resource: '*' },
    { Effect: 'Allow', Action: 'cloudfront:CreateDistribution', Resource: '*',
      Condition: { StringEquals: { 'aws:RequestTag/managed-by': 'hypervibe' } } },
    { Effect: 'Allow', Action: 'acm:ListCertificates', Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } } },
    { Effect: 'Allow', Action: 'acm:ListTagsForCertificate', Resource: certificate },
    { Effect: 'Allow', Action: 'acm:RequestCertificate', Resource: '*', Condition: {
      StringEquals: { 'aws:RequestTag/managed-by': 'hypervibe', 'aws:RequestedRegion': 'us-east-1', 'acm:ValidationMethod': 'DNS' },
      'ForAllValues:StringEquals': { 'acm:DomainNames': '${aws:RequestTag/hv-domain}' },
      StringEqualsIfExists: { 'acm:Export': 'DISABLED' }, Null: { 'acm:CertificateAuthority': 'true' },
    } },
    // Both create APIs authorize the tag action too. Restrict its keys and preserve every existing identity tag.
    // A resource with none of these tags can still be claimed; both setup approvals disclose that authority.
    { Effect: 'Allow', Action: ['cloudfront:TagResource', 'acm:AddTagsToCertificate'], Resource: [distribution, certificate], Condition: {
      StringEquals: { 'aws:RequestTag/managed-by': 'hypervibe' }, StringLike: nonemptyScope('RequestTag'),
      'ForAllValues:StringEquals': { 'aws:TagKeys': tagKeys },
      StringEqualsIfExists: Object.fromEntries(tagKeys.map(key => ['aws:ResourceTag/' + key, '${aws:RequestTag/' + key + '}'])),
    } },
    { Effect: 'Deny', Action: 'acm:AddTagsToCertificate', Resource: certificate,
      Condition: { StringNotEquals: { 'acm:CertificateKeyPairOrigin': 'AWS_MANAGED' } } },
    { Effect: 'Allow', Resource: [distribution, certificate], Action: [
      'cloudfront:GetDistribution', 'cloudfront:GetDistributionConfig', 'cloudfront:UpdateDistribution', 'cloudfront:DeleteDistribution',
      'cloudfront:ListTagsForResource', 'acm:DescribeCertificate', 'acm:DeleteCertificate',
    ], Condition: { StringEquals: { 'aws:ResourceTag/managed-by': 'hypervibe' }, StringLike: nonemptyScope('ResourceTag') } },
  ];
}

/** This is the authority of the shared deploy policy, including its reach beyond resources created by Hypervibe. */
export function awsCertificateAccessReview(customDomains = false): string {
  return customDomains
    ? 'This role can create CloudFront distributions and request HTTPS certificates. It can read custom origin header values on every CloudFront distribution in this account. Those headers can contain secrets. It can tag an existing CloudFront distribution in this account, redirect its traffic or delete it. It can also tag an existing AWS-issued ACM certificate in us-east-1 and delete it. This can affect resources created outside Hypervibe when ownership tags are missing or match. The role can delete any certificate in that region that already carries all four Hypervibe ownership tags.'
    : 'This role has full access to AWS Certificate Manager (ACM) in every region of this account, including exporting the private keys of exportable certificates and deleting certificates.';
}

/** What OpenTofu needs to manage the app: compute, database, storage, schedules and capped app roles. */
export function deployPolicyDocument(accountId: string, spendWarnings = false, customDomains = false): Record<string, unknown> {
  const boundaryArn = `arn:aws:iam::${accountId}:policy${AWS_PATH}${BOUNDARY}`;
  const appRoles = `arn:aws:iam::${accountId}:role${AWS_APP_ROLE_PATH}*`;
  return {
    Version: '2012-10-17',
    Statement: [
      ...(spendWarnings ? [{ Sid: 'EnvironmentSpendWarnings', Effect: 'Allow',
        Resource: `arn:aws:budgets::${accountId}:budget/hv-budget-*`,
        Action: ['budgets:ModifyBudget', 'budgets:TagResource', 'budgets:UntagResource', 'budgets:ListTagsForResource'] },
        { Effect: 'Allow', Resource: '*', Action: ['organizations:DescribeOrganization'] }] : []),
      ...(customDomains ? customDomainStatements(accountId) : []),
      { Sid: 'Workloads', Effect: 'Allow', Resource: '*', Action: [
        'lambda:*', 'ecs:*', 'ecr:*', 'rds:*', 'rds-data:*', 's3:*', 'scheduler:*', 'events:*', 'logs:*', 'cloudwatch:*',
        'application-autoscaling:*', 'elasticloadbalancing:*', 'sqs:*', ...(customDomains ? [] : ['acm:*']),
        'ec2:Describe*', 'ec2:CreateSecurityGroup', 'ec2:DeleteSecurityGroup', 'ec2:AuthorizeSecurityGroupIngress', 'ec2:AuthorizeSecurityGroupEgress',
        'ec2:RevokeSecurityGroupIngress', 'ec2:RevokeSecurityGroupEgress', 'ec2:CreateTags', 'ec2:DeleteTags',
        'ssm:DescribeParameters', 'sts:GetCallerIdentity', 'ce:GetCostAndUsage', 'budgets:ViewBudget', 'codebuild:*', 'states:*', 'kms:DescribeKey',
      ] },
      // RDS keeps each database's master password in Secrets Manager (rds!... secrets); Hypervibe reads it
      // only to create the app's own login through the Data API.
      { Sid: 'DatabaseMasterSecrets', Effect: 'Allow', Resource: `arn:aws:secretsmanager:*:${accountId}:secret:rds!*`, Action: [
        'secretsmanager:CreateSecret', 'secretsmanager:TagResource', 'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue',
        'secretsmanager:RotateSecret', 'secretsmanager:DeleteSecret', 'secretsmanager:PutSecretValue', 'secretsmanager:UpdateSecret',
      ] },
      { Sid: 'AppSecrets', Effect: 'Allow', Action: 'ssm:*', Resource: `arn:aws:ssm:*:${accountId}:parameter/hypervibe/*` },
      { Sid: 'HypervibeSecrets', Effect: 'Allow', Resource: `arn:aws:secretsmanager:*:${accountId}:secret:hypervibe/*`, Action: [
        'secretsmanager:CreateSecret', 'secretsmanager:TagResource', 'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue',
        'secretsmanager:PutSecretValue', 'secretsmanager:DeleteSecret', 'secretsmanager:UpdateSecret', 'secretsmanager:GetResourcePolicy',
      ] },
      { Sid: 'CreateCappedAppRoles', Effect: 'Allow', Resource: appRoles,
        Action: ['iam:CreateRole', 'iam:PutRolePolicy', 'iam:AttachRolePolicy', 'iam:PutRolePermissionsBoundary'],
        Condition: { StringEquals: { 'iam:PermissionsBoundary': boundaryArn } } },
      { Sid: 'ManageAppRoles', Effect: 'Allow', Resource: appRoles, Action: [
        'iam:GetRole', 'iam:GetRolePolicy', 'iam:ListRolePolicies', 'iam:ListAttachedRolePolicies', 'iam:ListInstanceProfilesForRole', 'iam:DeleteRole',
        'iam:DeleteRolePolicy', 'iam:DetachRolePolicy', 'iam:TagRole', 'iam:UntagRole', 'iam:UpdateAssumeRolePolicy', 'iam:UpdateRole', 'iam:PassRole',
      ] },
      // Lets teardown confirm an environment's roles are gone (GetRole on a missing role is denied, not "not found").
      { Sid: 'ListAppRoles', Effect: 'Allow', Action: 'iam:ListRoles', Resource: appRoles },
      { Sid: 'ServiceLinkedRoles', Effect: 'Allow', Action: 'iam:CreateServiceLinkedRole', Resource: '*',
        Condition: { StringLike: { 'iam:AWSServiceName': ['ecs.amazonaws.com', 'rds.amazonaws.com', 'elasticloadbalancing.amazonaws.com', 'application-autoscaling.amazonaws.com', 'ecs.application-autoscaling.amazonaws.com'] } } },
      // AWS manages each web service's load balancer, certificate and scaling with this role; the deploy role can only hand it to ECS.
      { Sid: 'PassWebInfrastructureRole', Effect: 'Allow', Action: 'iam:PassRole', Resource: `arn:aws:iam::${accountId}:role${AWS_PATH}${AWS_WEB_INFRASTRUCTURE_ROLE}`,
        Condition: { StringEquals: { 'iam:PassedToService': 'ecs.amazonaws.com' } } },
      { Sid: 'ReadIam', Effect: 'Allow', Action: ['iam:GetPolicy', 'iam:GetPolicyVersion', 'iam:ListPolicyVersions', 'iam:GetOpenIDConnectProvider', 'iam:ListOpenIDConnectProviders'], Resource: '*' },
      // The boundary and Hypervibe's own access are set up by the person, never changed by the deploy role.
      { Sid: 'KeepBoundaryFixed', Effect: 'Deny', Resource: [boundaryArn, `arn:aws:iam::${accountId}:policy${AWS_PATH}${DEPLOY_POLICY}`],
        Action: ['iam:CreatePolicyVersion', 'iam:DeletePolicy', 'iam:DeletePolicyVersion', 'iam:SetDefaultPolicyVersion'] },
      { Sid: 'NoBoundaryRemoval', Effect: 'Deny', Action: 'iam:DeleteRolePermissionsBoundary', Resource: '*' },
    ],
  };
}

export function deployTrustDocument(accountId: string, owners: string[]): Record<string, unknown> {
  return {
    Version: '2012-10-17',
    Statement: [
      // The account principal limited to the exact user: a just-created user is not yet a valid
      // principal ("Invalid principal in policy"), while the account always is.
      { Sid: 'ThisComputer', Effect: 'Allow', Principal: { AWS: `arn:aws:iam::${accountId}:root` }, Action: 'sts:AssumeRole',
        Condition: { ArnEquals: { 'aws:PrincipalArn': `arn:aws:iam::${accountId}:user${AWS_PATH}${LOCAL_USER}` } } },
      ...(owners.length ? [{ Sid: 'GitHubActions', Effect: 'Allow', Principal: { Federated: `arn:aws:iam::${accountId}:oidc-provider/${GITHUB_OIDC_HOST}` },
        Action: 'sts:AssumeRoleWithWebIdentity',
        Condition: { StringEquals: { [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com' }, StringLike: { [`${GITHUB_OIDC_HOST}:sub`]: owners.map((owner) => `repo:${owner}/*`) } } }] : []),
    ],
  };
}

export interface AwsSetupChange { id: string; change: string; state: 'create' | 'update' | 'ok'; capability?: string }
export interface AwsSetupPlan {
  accountId: string;
  region: string;
  signedInAs: string;
  deployRole: string;
  /** AWS's immutable ID of the existing ECS role the owner reviewed. */
  webInfrastructureRoleId?: string;
  repository?: string;
  /** GitHub owners whose Actions may deploy; every repository of an owner is covered. */
  githubOwners: string[];
  runtimeObservation?: boolean;
  spendWarnings?: boolean;
  customDomains?: boolean;
  outboundWebIdentity?: boolean;
  capabilityBreakdown?: string[];
  /** Per-project deploy roles from earlier versions, removed once connections use the account role. */
  retiringRoles: string[];
  savedKeyReview?: string;
  changes: AwsSetupChange[];
  /** True when every change is already in place. */
  ready: boolean;
}

function iamClient(session: AwsSignInSession): IAMClient {
  const { accessKeyId, secretAccessKey, sessionToken } = session;
  return new IAMClient({ region: 'us-east-1', credentials: { accessKeyId, secretAccessKey, sessionToken } });
}

async function exists(read: () => Promise<unknown>): Promise<boolean> {
  try { await read(); return true; } catch (error) {
    if (error instanceof NoSuchEntityException) return false;
    throw error;
  }
}

function iamDocumentMatches(encoded: string, expected: Record<string, unknown>): boolean {
  return isDeepStrictEqual(JSON.parse(decodeURIComponent(encoded)), expected);
}

async function readPolicy(iam: IAMClient, arn: string): Promise<string | undefined> {
  try {
    const policy = await iam.send(new GetPolicyCommand({ PolicyArn: arn }));
    const version = await iam.send(new GetPolicyVersionCommand({ PolicyArn: arn, VersionId: policy.Policy!.DefaultVersionId! }));
    if (!version.PolicyVersion?.Document) throw new Error('The AWS policy has no readable version.');
    return version.PolicyVersion.Document;
  } catch (error) {
    if (error instanceof NoSuchEntityException) return undefined;
    throw error;
  }
}

async function policyMatches(iam: IAMClient, arn: string, document: Record<string, unknown>) {
  const existing = await readPolicy(iam, arn);
  return existing === undefined ? undefined : iamDocumentMatches(existing, document);
}

async function reviewDeployPolicy(iam: IAMClient, account: string, wantsSpend = false, wantsDomains = false) {
  const current = await readPolicy(iam, `arn:aws:iam::${account}:policy${AWS_PATH}${DEPLOY_POLICY}`);
  const matches = (spend: boolean, domains: boolean) => Boolean(current && iamDocumentMatches(current, deployPolicyDocument(account, spend, domains)));
  const both = matches(true, true);
  const spendWarnings = wantsSpend || both || matches(true, false);
  const customDomains = wantsDomains || both || matches(false, true);
  return { spendWarnings, customDomains, matches: current === undefined ? undefined : iamDocumentMatches(current, deployPolicyDocument(account, spendWarnings, customDomains)) };
}

export class AwsSetupReviewError extends Error {}

/** A missing AWS-managed attachment can be repaired. Custom access belongs to the account owner. */
async function inspectWebRole(iam: IAMClient, account: string): Promise<{ state: 'create' | 'update' | 'ok'; roleId?: string }> {
  const name = AWS_WEB_INFRASTRUCTURE_ROLE;
  const incomplete = () => new AwsSetupReviewError(`Hypervibe could not verify the identity and permissions of IAM role ${name} in account ${account}. Check that setup can read the role and all its policies, then run setup again.`);
  const review = (reason: string) => new AwsSetupReviewError(`Review IAM role ${name} in account ${account} before running setup again. ${reason}`);
  const readIdentity = async () => {
    let role;
    try { role = (await iam.send(new GetRoleCommand({ RoleName: name }))).Role; } catch (error) {
      if (error instanceof NoSuchEntityException) return undefined;
      throw incomplete();
    }
    if (!role?.Arn || !role.RoleId || !role.Path || !role.RoleName || !role.AssumeRolePolicyDocument) throw incomplete();
    const arn = awsWebInfrastructureRoleArn(account);
    if (role.Arn !== arn || role.Path !== AWS_PATH || role.RoleName !== name) throw review(`Setup requires the role at ${arn}.`);
    if (!tagged(role.Tags)) throw review('This role does not carry the managed-by=hypervibe ownership tag.');
    if (role.PermissionsBoundary !== undefined) {
      if (!role.PermissionsBoundary?.PermissionsBoundaryArn) throw incomplete();
      throw review(`It has a permissions boundary (${role.PermissionsBoundary.PermissionsBoundaryArn}) that setup did not install.`);
    }
    let matchesTrust;
    try { matchesTrust = sameDocument(role.AssumeRolePolicyDocument, WEB_INFRASTRUCTURE_TRUST); } catch { throw incomplete(); }
    if (!matchesTrust) throw review('Its trust policy differs from the one that gives Amazon ECS access.');
    return role.RoleId;
  };
  const roleId = await readIdentity();
  if (!roleId) return { state: 'create' };
  let policies;
  try { policies = await readRolePolicies(iam, name); } catch { throw incomplete(); }
  if (!policies.inline.every(name => typeof name === 'string' && name.length > 0)) throw incomplete();
  // IAM lists policies by name. A replacement cannot inherit approval for the role that was read.
  if (await readIdentity() !== roleId) throw review('The role changed while Hypervibe was reading its policies.');
  const extra = policies.attached.filter(policy => policy !== WEB_INFRASTRUCTURE_POLICY);
  if (extra.length) throw review(`It has other attached policies (${extra.join(', ')}).`);
  if (policies.inline.length) throw review(`It has inline policies (${policies.inline.join(', ')}).`);
  return { state: policies.attached.includes(WEB_INFRASTRUCTURE_POLICY) ? 'ok' : 'update', roleId };
}

/**
 * Whether the account's Hypervibe policies match this version of Hypervibe, read
 * with the deploy role. A newer Hypervibe can need more access (one sign-in to
 * update); planning with older policies would build workloads that fail at runtime.
 */
export async function awsAccessCurrent(credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }, accountId: string, runtimeObservation = false, spendWarnings = false, customDomains = false, outboundWebIdentity = false): Promise<'current' | 'outdated' | { unknown: string }> {
  const iam = new IAMClient({ region: 'us-east-1', credentials });
  try {
    const arn = `arn:aws:iam::${accountId}:policy${AWS_PATH}${BOUNDARY}`;
    const existingBoundary = await readPolicy(iam, arn);
    const matchesBoundary = (expected: Record<string, unknown>) => existingBoundary !== undefined && iamDocumentMatches(existingBoundary, expected);
    const boundary = matchesBoundary(appBoundaryDocument(runtimeObservation, true))
      || (!runtimeObservation && matchesBoundary(appBoundaryDocument(true, true)))
      || (!outboundWebIdentity && (
        matchesBoundary(appBoundaryDocument(runtimeObservation, false))
        || (!runtimeObservation && matchesBoundary(appBoundaryDocument(true, false)))
      ));
    const { matches: deploy } = await reviewDeployPolicy(iam, accountId, spendWarnings, customDomains);
    return boundary && deploy ? 'current' : 'outdated';
  } catch (error) {
    return { unknown: `Hypervibe could not read its AWS access policies (${error instanceof Error ? error.name : 'error'}).` };
  }
}

type LocalKey = { accessKeyId: string; secretAccessKey: string };

/** A static key rejection can be checked against IAM. Other STS failures cannot establish revocation. */
export async function awsDeploymentKeyUserId(key: LocalKey, account: string, region: string): Promise<string | undefined> {
  let caller;
  try {
    const credentials = { accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey };
    caller = await new STSClient({ region, credentials }).send(new GetCallerIdentityCommand({}));
  } catch (error) {
    if (isRejectedAwsKey(error)) return;
    throw new AwsSetupReviewError(`AWS could not verify the saved deployment key with STS in account ${account}. Retry the connection when AWS is available.`);
  }
  if (caller.Account !== account || caller.Arn !== `arn:aws:iam::${account}:user${AWS_PATH}${LOCAL_USER}` || !caller.UserId) {
    throw new AwsSetupReviewError(`The saved key does not identify ${LOCAL_USER} in AWS account ${account}. Verify the existing connection before reconnecting.`);
  }
  return caller.UserId;
}

/** The signed-in administrator sees which keys belong to this exact user. STS independently identifies the saved secret. */
async function reviewSavedKeys(iam: IAMClient, account: string, region: string, saved: LocalKey[], reviewWithoutKey: boolean, createdUserId?: string) {
  if (!saved.length && !reviewWithoutKey) return;
  const expected = `arn:aws:iam::${account}:user${AWS_PATH}${LOCAL_USER}`;
  try {
    const response = await iam.send(new GetUserCommand({ UserName: LOCAL_USER })).catch(error => {
      if (error instanceof NoSuchEntityException) return null;
      throw error;
    });
    const user = response?.User;
    if ((response !== null && (!user?.UserId || user.Arn !== expected || user.UserName !== LOCAL_USER))
      || (createdUserId && user?.UserId !== createdUserId)) {
      throw new AwsSetupReviewError(`AWS did not confirm the identity of ${LOCAL_USER} in account ${account}. Check the sign-in and retry.`);
    }
    const inventory = new Map<string, string>();
    const markers = new Set<string>();
    let marker: string | undefined;
    if (user) {
      do {
        const page = await iam.send(new ListAccessKeysCommand({ UserName: LOCAL_USER, Marker: marker }));
        if (!Array.isArray(page.AccessKeyMetadata)) throw new Error();
        for (const entry of page.AccessKeyMetadata) {
          if (entry.UserName !== LOCAL_USER || !entry.AccessKeyId || !['Active', 'Inactive'].includes(entry.Status ?? '') || inventory.has(entry.AccessKeyId)) throw new Error();
          inventory.set(entry.AccessKeyId, entry.Status!);
        }
        if ((page.IsTruncated !== undefined && typeof page.IsTruncated !== 'boolean') || (!page.IsTruncated && page.Marker !== undefined)) throw new Error();
        marker = page.IsTruncated ? page.Marker : undefined;
        if (page.IsTruncated && (!marker || markers.has(marker))) throw new Error();
        if (marker) markers.add(marker);
      } while (marker);
    }
    const revoked: string[] = [];
    const checked = new Map<string, string>();
    let reusable: LocalKey | undefined;
    for (const { accessKeyId, secretAccessKey } of saved) {
      if (checked.has(accessKeyId)) {
        if (checked.get(accessKeyId) !== secretAccessKey) throw new Error();
        continue;
      }
      checked.set(accessKeyId, secretAccessKey);
      const active = inventory.get(accessKeyId) === 'Active';
      const ownerId = await awsDeploymentKeyUserId({ accessKeyId, secretAccessKey }, account, region);
      if (!active && !ownerId) {
        revoked.push(accessKeyId);
        continue;
      }
      if (!active || ownerId !== user?.UserId) throw new Error();
      reusable ??= { accessKeyId, secretAccessKey };
    }
    if (!reusable && inventory.size >= 2) {
      throw new AwsSetupReviewError(`Both IAM access key slots for ${LOCAL_USER} are occupied. A replacement needs a free slot. Review these keys with the AWS account administrator.`);
    }
    return { userId: user?.UserId, reusable, revoked, digest: canonicalJsonSha256({
      user: createdUserId ? undefined : user?.UserId, account, inventory: [...inventory].sort(),
      saved: [...checked.keys()].sort(), reuse: reusable?.accessKeyId }) };
  } catch (error) {
    if (error instanceof AwsSetupReviewError) throw error;
    throw new AwsSetupReviewError(`AWS could not verify the saved deployment key and the keys assigned to ${LOCAL_USER} in account ${account}. Retry the connection after AWS access is available.`);
  }
}

/** Read-only: what setup would create or update in this account. */
export async function planAwsSetup(session: AwsSignInSession, params: { project: string; region: string; repository?: string; runtimeObservation?: boolean; spendWarnings?: boolean; customDomains?: boolean; outboundWebIdentity?: boolean; savedKeys?: LocalKey[]; recoverUnreadableConnection?: boolean }): Promise<AwsSetupPlan> {
  const iam = iamClient(session);
  const account = session.accountId;
  const keys = await reviewSavedKeys(iam, account, params.region, params.savedKeys ?? [], !!params.recoverUnreadableConnection);
  const role = ACCOUNT_DEPLOY_ROLE;
  const changes: AwsSetupChange[] = [];
  const arn = `arn:aws:iam::${account}:policy${AWS_PATH}${BOUNDARY}`;
  const existingBoundary = await readPolicy(iam, arn);
  const runtimeObservation = params.runtimeObservation === true
    || (existingBoundary !== undefined && (iamDocumentMatches(existingBoundary, appBoundaryDocument(true, true)) || iamDocumentMatches(existingBoundary, appBoundaryDocument(true, false))));
  const boundary = existingBoundary === undefined ? undefined : iamDocumentMatches(existingBoundary, appBoundaryDocument(runtimeObservation, true));
  const boundaryAddons = runtimeObservation ? ['runtime-observation'] : [];
  changes.push({ id: 'boundary', state: boundary === undefined ? 'create' : boundary ? 'ok' : 'update',
    capability: boundaryAddons.length ? `base + ${boundaryAddons.join(', ')}` : 'base',
    change: `Policy ${BOUNDARY}: the most any role Hypervibe creates for your app can do (no admin or IAM access); includes a ceiling for short-lived outbound OIDC tokens (sts:GetWebIdentityToken up to 15 minutes) when an app role explicitly declares them${runtimeObservation ? "; includes reading CloudWatch logs and ECS task history for observer roles" : ""}` });
  const { matches: deploy, spendWarnings, customDomains } = await reviewDeployPolicy(iam, account, params.spendWarnings, params.customDomains);
  const deployAddons = [
    ...(spendWarnings ? ['spend-warnings'] : []),
    ...(customDomains ? ['custom-domains'] : []),
  ];
  changes.push({ id: 'deploy-policy', state: deploy === undefined ? 'create' : deploy ? 'ok' : 'update',
    capability: deployAddons.length ? `base + ${deployAddons.join(', ')}` : 'base',
    change: `Policy ${DEPLOY_POLICY}: run your app on Fargate, Aurora/RDS, S3 and schedules, and build its images on CodeBuild; create app roles only within ${BOUNDARY}${spendWarnings ? ". Includes reading this account’s AWS Organizations membership and creating, changing and removing hv-budget-* email warnings in this account" : ""}${customDomains ? ". Includes listing CloudFront distributions in this account and ACM certificates and their tags in us-east-1" : ""}` });
  const webRole = await inspectWebRole(iam, account);
  changes.push({ id: 'web-infrastructure-role', state: webRole.state, capability: 'base',
    change: webRole.state === 'update' ? `Attach AWS's AmazonECSInfrastructureRoleforExpressGatewayServices policy to ${AWS_WEB_INFRASTRUCTURE_ROLE} so ECS can manage web services.`
      : `Role ${AWS_WEB_INFRASTRUCTURE_ROLE}: lets Amazon ECS (and nothing else) manage the load balancer, HTTPS certificate and scaling of your web services` });
  if (params.repository) {
    const providers = await iam.send(new ListOpenIDConnectProvidersCommand({}));
    const hasGithub = (providers.OpenIDConnectProviderList ?? []).some((entry) => entry.Arn?.endsWith(`oidc-provider/${GITHUB_OIDC_HOST}`));
    changes.push({ id: 'github-oidc', state: hasGithub ? 'ok' : 'create', capability: 'github-ci', change: 'GitHub sign-in for AWS, so CI deploys without stored keys' });
  }
  let currentTrust: string | undefined;
  const hasRole = await exists(async () => { currentTrust = (await iam.send(new GetRoleCommand({ RoleName: role }))).Role?.AssumeRolePolicyDocument; });
  const trusted = trustedGitHubOwners(currentTrust);
  const owner = params.repository?.split('/')[0];
  const githubOwners = [...new Set([...trusted, ...(owner ? [owner] : [])])].sort();
  const roleCurrent = hasRole && iamDocumentMatches(currentTrust ?? '{}', deployTrustDocument(account, githubOwners));
  changes.push({ id: 'deploy-role', state: !hasRole ? 'create' : roleCurrent ? 'ok' : 'update',
    capability: githubOwners.length ? 'base + github-ci' : 'base',
    change: `Role ${role}: what Hypervibe deploys every project in this account with, from this computer${githubOwners.length ? ` and from GitHub Actions in ${githubOwners.map((name) => `${name}/*`).join(', ')}` : ''}` });
  const retiringRoles: string[] = [];
  let marker: string | undefined;
  do {
    const page = await iam.send(new ListRolesCommand({ PathPrefix: AWS_PATH, Marker: marker }));
    retiringRoles.push(...(page.Roles ?? []).map((entry) => entry.RoleName!).filter((name) => name.startsWith(`${ACCOUNT_DEPLOY_ROLE}-`)));
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  if (retiringRoles.length) {
    changes.push({ id: 'retire-project-roles', state: 'update', capability: 'base', change: `Remove the older per-project roles (${retiringRoles.join(', ')}); ${role} replaces them` });
  }
  const hasUser = keys ? Boolean(keys.userId) : await exists(() => iam.send(new GetUserCommand({ UserName: LOCAL_USER })));
  changes.push({ id: 'local-user', state: hasUser ? 'update' : 'create', capability: 'base', change: `User ${LOCAL_USER} with one access key: lets this computer use the deploy role and nothing else; stored encrypted here; the key does not expire` });
  if (keys?.revoked.length && !keys.reusable) changes.push({ id: 'replace-deployment-key', state: 'create', capability: 'base',
    change: `Replace the revoked deployment key for ${LOCAL_USER} in AWS account ${account} and update its saved connections on this computer.` });
  const capabilityBreakdown = [
    'Base setup: ECS Fargate, Aurora/RDS, S3, SQS, CodeBuild, app permissions boundary (including outbound OIDC token ceiling), and local deploy identity',
    ...(spendWarnings ? [`${params.spendWarnings ? 'Declared' : 'Retained'} capability — Spend warnings: AWS Organizations read and hv-budget-* budget alerts`] : []),
    ...(customDomains ? [`${params.customDomains ? 'Declared' : 'Retained'} capability — Custom domains: CloudFront distributions and ACM certificates in us-east-1`] : []),
    ...(params.repository ? ['Repository CI — GitHub Actions: keyless GitHub OIDC provider and deploy-role trust'] : []),
    ...(runtimeObservation ? [`${params.runtimeObservation ? 'Declared' : 'Retained'} capability — Runtime observation: CloudWatch logs and ECS task read ceiling`] : []),
  ];
  return {
    ...(keys && { savedKeyReview: keys.digest }),
    accountId: account, region: params.region, signedInAs: session.identityArn, deployRole: role, ...(params.repository ? { repository: params.repository } : {}), githubOwners, ...(runtimeObservation ? { runtimeObservation } : {}), ...(spendWarnings ? { spendWarnings } : {}), ...(customDomains ? { customDomains } : {}), capabilityBreakdown, retiringRoles,
    ...(webRole.roleId && { webInfrastructureRoleId: webRole.roleId }), changes, ready: changes.every((change) => change.state === 'ok'),
  };
}

async function putPolicy(iam: IAMClient, account: string, name: string, document: Record<string, unknown>, description: string): Promise<string> {
  const arn = `arn:aws:iam::${account}:policy${AWS_PATH}${name}`;
  const current = await policyMatches(iam, arn, document);
  if (current === undefined) {
    await iam.send(new CreatePolicyCommand({ PolicyName: name, Path: AWS_PATH, Description: description, PolicyDocument: JSON.stringify(document) }));
  } else if (!current) {
    // IAM keeps at most five versions; drop the oldest non-default one first.
    const versions = (await iam.send(new ListPolicyVersionsCommand({ PolicyArn: arn }))).Versions ?? [];
    if (versions.length >= 5) {
      const oldest = versions.filter((version) => !version.IsDefaultVersion).sort((a, b) => (a.CreateDate?.getTime() ?? 0) - (b.CreateDate?.getTime() ?? 0))[0];
      if (oldest?.VersionId) await iam.send(new DeletePolicyVersionCommand({ PolicyArn: arn, VersionId: oldest.VersionId }));
    }
    await iam.send(new CreatePolicyVersionCommand({ PolicyArn: arn, PolicyDocument: JSON.stringify(document), SetAsDefault: true }));
  }
  return arn;
}

/** Removes the per-project roles an approved plan listed, after every connection moved to the account role. */
export async function retireProjectRoles(session: AwsSignInSession, plan: AwsSetupPlan): Promise<void> {
  const iam = iamClient(session);
  for (const role of plan.retiringRoles) {
    for (const attached of (await iam.send(new ListAttachedRolePoliciesCommand({ RoleName: role }))).AttachedPolicies ?? []) {
      await iam.send(new DetachRolePolicyCommand({ RoleName: role, PolicyArn: attached.PolicyArn! }));
    }
    for (const name of (await iam.send(new ListRolePoliciesCommand({ RoleName: role }))).PolicyNames ?? []) {
      await iam.send(new DeleteRolePolicyCommand({ RoleName: role, PolicyName: name }));
    }
    try { await iam.send(new DeleteRoleCommand({ RoleName: role })); } catch (error) {
      if (!(error instanceof NoSuchEntityException)) throw error;
    }
  }
}

/** Apply the reviewed setup and return the deployment key privately to the encrypted connection store. */
export async function applyAwsSetup(session: AwsSignInSession, plan: AwsSetupPlan, options: { savedKeys: () => LocalKey[] }): Promise<{ roleArn: string; key: LocalKey; revoked?: string[] }> {
  const iam = iamClient(session);
  const account = plan.accountId;
  if (session.accountId !== account) throw new AwsSetupReviewError('The AWS sign-in is for a different account than the reviewed setup. Run setup again.');
  const reviewedKeys = async (createdUserId?: string) => {
    const checked = await reviewSavedKeys(iam, account, plan.region, options.savedKeys(), !!plan.savedKeyReview, createdUserId);
    if (checked?.digest !== plan.savedKeyReview) throw new AwsSetupReviewError('The saved deployment key or its IAM user changed. Preview AWS setup again.');
    return checked;
  };
  const reviewed = await reviewedKeys();
  const tags = [{ Key: 'managed-by', Value: 'hypervibe' }];
  let webRole = await inspectWebRole(iam, account);
  const reviewedRole = plan.changes.find(change => change.id === 'web-infrastructure-role');
  if (!reviewedRole || (reviewedRole.state !== 'create' && (!plan.webInfrastructureRoleId || webRole.roleId !== plan.webInfrastructureRoleId))
    || (webRole.state !== 'ok' && webRole.state !== reviewedRole.state)) {
    throw new AwsSetupReviewError(`IAM role ${AWS_WEB_INFRASTRUCTURE_ROLE} changed since setup was reviewed. Run setup again to review its current permissions.`);
  }
  if (webRole.state === 'create') {
    const created = await iam.send(new CreateRoleCommand({ RoleName: AWS_WEB_INFRASTRUCTURE_ROLE, Path: AWS_PATH, AssumeRolePolicyDocument: JSON.stringify(WEB_INFRASTRUCTURE_TRUST), Tags: tags,
      Description: 'Hypervibe: Amazon ECS manages web service load balancers, certificates and scaling with this role' }));
    if (!created.Role?.RoleId) throw new AwsSetupReviewError('AWS did not return the ID of the web infrastructure role it created. Preview setup again.');
    webRole = await inspectWebRole(iam, account);
    if (webRole.state === 'create') {
      // IAM can acknowledge creation before reads see the role.
      await waitUntilRoleExists({ client: iam, minDelay: 1, maxDelay: 2, maxWaitTime: 12 }, { RoleName: AWS_WEB_INFRASTRUCTURE_ROLE })
        .catch(() => { throw new AwsSetupReviewError('AWS has not made the new web infrastructure role visible yet. Run setup again in a minute.'); });
      webRole = await inspectWebRole(iam, account);
    }
    if (webRole.roleId !== created.Role.RoleId) {
      throw new AwsSetupReviewError(`AWS has not confirmed the identity of the new IAM role ${AWS_WEB_INFRASTRUCTURE_ROLE}. Run setup again before attaching its policy.`);
    }
  }
  if (webRole.state === 'update') await iam.send(new AttachRolePolicyCommand({ RoleName: AWS_WEB_INFRASTRUCTURE_ROLE, PolicyArn: WEB_INFRASTRUCTURE_POLICY }));
  await putPolicy(iam, account, BOUNDARY, appBoundaryDocument(plan.runtimeObservation), 'Hypervibe: the most any app role may do');
  const deployArn = await putPolicy(iam, account, DEPLOY_POLICY, deployPolicyDocument(account, plan.spendWarnings, plan.customDomains), 'Hypervibe: deploy and run apps');
  if (plan.changes.some((change) => change.id === 'github-oidc' && change.state === 'create')) {
    // IAM no longer checks the thumbprint for GitHub's issuer; one value is still required.
    await iam.send(new CreateOpenIDConnectProviderCommand({ Url: `https://${GITHUB_OIDC_HOST}`, ClientIDList: ['sts.amazonaws.com'], ThumbprintList: ['6938fd4d98bab03faadb97b34396831e3780aea1'], Tags: tags }));
  }
  let createdUserId: string | undefined;
  const hasUser = await exists(() => iam.send(new GetUserCommand({ UserName: LOCAL_USER })));
  if (reviewed && hasUser !== Boolean(reviewed.userId)) throw new AwsSetupReviewError('The AWS deployment user changed. Preview setup again.');
  if (!hasUser) {
    const created = await iam.send(new CreateUserCommand({ UserName: LOCAL_USER, Path: AWS_PATH, Tags: tags }));
    if (reviewed) {
      createdUserId = created.User?.UserId;
      if (!createdUserId || created.User?.Arn !== `arn:aws:iam::${account}:user${AWS_PATH}${LOCAL_USER}`) {
        throw new AwsSetupReviewError('AWS did not confirm the deployment user it created. Preview setup again.');
      }
    }
  }
  await iam.send(new PutUserPolicyCommand({ UserName: LOCAL_USER, PolicyName: LOCAL_USER_POLICY, PolicyDocument: JSON.stringify({
    Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Resource: [`arn:aws:iam::${account}:role${AWS_PATH}${ACCOUNT_DEPLOY_ROLE}`, `arn:aws:iam::${account}:role${AWS_PATH}${ACCOUNT_DEPLOY_ROLE}-*`] }],
  }) }));
  const trust = JSON.stringify(deployTrustDocument(account, plan.githubOwners));
  if (await exists(() => iam.send(new GetRoleCommand({ RoleName: plan.deployRole })))) {
    await iam.send(new UpdateAssumeRolePolicyCommand({ RoleName: plan.deployRole, PolicyDocument: trust }));
  } else {
    await iam.send(new CreateRoleCommand({ RoleName: plan.deployRole, Path: AWS_PATH, AssumeRolePolicyDocument: trust, MaxSessionDuration: 3600, Tags: tags,
      Description: 'Hypervibe deploys the apps in this account with this role' }));
  }
  await iam.send(new AttachRolePolicyCommand({ RoleName: plan.deployRole, PolicyArn: deployArn }));
  const roleArn = `arn:aws:iam::${account}:role${AWS_PATH}${plan.deployRole}`;
  if (reviewed?.reusable) return { roleArn, key: reviewed.reusable, revoked: reviewed.revoked };
  if (reviewed) await reviewedKeys(createdUserId);
  else {
    const keys = await iam.send(new ListAccessKeysCommand({ UserName: LOCAL_USER }));
    if (!Array.isArray(keys.AccessKeyMetadata) || keys.IsTruncated) throw new AwsSetupReviewError('AWS did not return a complete list of deployment keys. Preview setup again.');
    if (keys.AccessKeyMetadata.length >= 2) throw new AwsSetupReviewError(`Both IAM access key slots for ${LOCAL_USER} are occupied. Review these keys with the AWS account administrator.`);
  }
  const created = await iam.send(new CreateAccessKeyCommand({ UserName: LOCAL_USER }));
  const key = created.AccessKey;
  if (key?.UserName !== LOCAL_USER || key.Status !== 'Active' || !key.AccessKeyId || !key.SecretAccessKey) {
    throw new AwsSetupReviewError('AWS did not confirm the new deployment key. Review the IAM user before retrying setup.');
  }
  return { roleArn, key: { accessKeyId: key.AccessKeyId, secretAccessKey: key.SecretAccessKey }, revoked: reviewed?.revoked };
}

