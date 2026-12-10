import { IAMClient, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import type { AwsSignInSession } from './aws-signin.client.js';
import type { OrgPolicyFinding, OrgPolicyPreflightResult } from '../../../domain/ports/org-policy.port.js';

export interface AwsSimulatedActionResult {
  EvalActionName?: string;
  EvalDecision?: string;
  OrganizationsDecisionDetail?: {
    AllowedByOrganizations?: boolean;
  };
}

/**
 * Up-front read-only AWS Organizations SCP pre-flight probe (#1224).
 * Uses IAM SimulatePrincipalPolicy with aws:RequestedRegion context; fails soft
 * to `unchecked` when IAM simulation is unavailable or unpermitted (e.g., root user).
 */
export async function probeAwsOrgPolicies(params: {
  session?: AwsSignInSession;
  identityArn?: string;
  region: string;
  spec?: ProjectSpec | null;
  environmentName?: string;
  simulateActions?: (actions: string[], region: string) => Promise<AwsSimulatedActionResult[]>;
}): Promise<OrgPolicyPreflightResult> {
  const findings: OrgPolicyFinding[] = [];
  const unchecked: string[] = [];
  const identityArn = params.identityArn ?? params.session?.identityArn;

  // Root principals cannot be simulated with SimulatePrincipalPolicy.
  if (!identityArn || /:root$/.test(identityArn)) {
    return { findings, unchecked: ['iam:SimulatePrincipalPolicy (root or missing principal ARN)'] };
  }

  const targetEnvs = params.spec
    ? (params.environmentName && params.spec.environments[params.environmentName]
      ? [params.spec.environments[params.environmentName]!]
      : Object.values(params.spec.environments)
    ).filter((env) => env.hosting.provider === 'aws')
    : [];

  const needsS3Storage = targetEnvs.some((env) =>
    Object.values(env.storage ?? {}).some((s) => s.provider === 's3')
  );
  const actionsToCheck = [
    'iam:CreateAccessKey',
    'ecs:CreateService',
    ...(needsS3Storage ? ['s3:PutBucketPolicy'] : []),
  ];

  let results: AwsSimulatedActionResult[];
  try {
    if (params.simulateActions) {
      results = await params.simulateActions(actionsToCheck, params.region);
    } else if (params.session) {
      const iam = new IAMClient({
        region: 'us-east-1',
        credentials: {
          accessKeyId: params.session.accessKeyId,
          secretAccessKey: params.session.secretAccessKey,
          sessionToken: params.session.sessionToken,
        },
      });
      const response = await iam.send(new SimulatePrincipalPolicyCommand({
        PolicySourceArn: identityArn,
        ActionNames: actionsToCheck,
        ContextEntries: [
          { ContextKeyName: 'aws:RequestedRegion', ContextKeyValues: [params.region], ContextKeyType: 'string' },
        ],
      }));
      results = response.EvaluationResults ?? [];
    } else {
      return { findings, unchecked: ['iam:SimulatePrincipalPolicy'] };
    }
  } catch {
    return { findings, unchecked: ['iam:SimulatePrincipalPolicy'] };
  }

  const isOrgDenied = (result: AwsSimulatedActionResult) =>
    result.OrganizationsDecisionDetail?.AllowedByOrganizations === false
    || result.EvalDecision === 'explicitDeny';

  for (const result of results) {
    if (!isOrgDenied(result)) continue;
    if (result.EvalActionName === 'iam:CreateAccessKey') {
      findings.push({
        cloud: 'aws',
        code: 'aws_scp_deny_iam_key_creation',
        constraint: 'AWS Organizations SCP (iam:CreateAccessKey)',
        severity: 'blocker',
        message: 'An AWS Organizations Service Control Policy (SCP) or explicit IAM deny blocks iam:CreateAccessKey, which Hypervibe needs to issue the encrypted local deployment key for hypervibe-local. Ask your AWS Organizations administrator for an exception or permission before setup.',
      });
    } else if (result.EvalActionName === 'ecs:CreateService') {
      findings.push({
        cloud: 'aws',
        code: 'aws_scp_deny_region',
        constraint: `AWS Organizations SCP (aws:RequestedRegion=${params.region})`,
        severity: 'blocker',
        message: `An AWS Organizations Service Control Policy (SCP) or explicit IAM deny blocks creating ECS services in region "${params.region}". Choose an org-approved hosting.region in .hypervibe/spec.json or ask your AWS Organizations administrator to allow "${params.region}".`,
      });
    } else if (result.EvalActionName === 's3:PutBucketPolicy') {
      findings.push({
        cloud: 'aws',
        code: 'aws_scp_deny_s3_bucket_policy',
        constraint: 'AWS Organizations SCP (s3:PutBucketPolicy)',
        severity: 'warning',
        message: 'An AWS Organizations Service Control Policy (SCP) or explicit IAM deny restricts s3:PutBucketPolicy. Verify that your org policy permits bucket policies needed for declared S3 storage.',
      });
    }
  }

  return { findings, unchecked };
}
