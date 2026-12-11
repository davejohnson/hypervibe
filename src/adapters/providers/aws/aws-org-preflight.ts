import { IAMClient, SimulatePrincipalPolicyCommand, type EvaluationResult } from '@aws-sdk/client-iam';
import type { ProjectSpec } from '../../../domain/spec/spec.schema.js';
import {
  evaluateOrgPolicyPreflight,
  type OrgPolicyFinding,
  type OrgPolicyPreflightReport,
} from '../../../domain/ports/org-policy.port.js';

export interface AwsOrgPreflightParams {
  identityArn: string;
  region: string;
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  spec?: ProjectSpec;
  environmentName?: string;
  /** Test seam to avoid live IAM network calls in contract tests. */
  simulateActions?: (actions: string[], region: string) => Promise<EvaluationResult[]>;
}

/**
 * IAM SimulatePrincipalPolicy accepts IAM user or role ARNs, not STS assumed-role session ARNs.
 * Map `arn:aws*:sts::<account>:assumed-role/<roleName>/<sessionName>` to `arn:aws*:iam::<account>:role/<roleName>`.
 */
export function simulatablePrincipalArn(identityArn: string): string | undefined {
  if (!identityArn || identityArn.endsWith(':root')) return undefined;
  const assumedRole = identityArn.match(/^arn:(aws[^:]*):sts::(\d{12}):assumed-role\/([^/]+)\/.+$/);
  if (assumedRole) {
    return `arn:${assumedRole[1]}:iam::${assumedRole[2]}:role/${assumedRole[3]}`;
  }
  return identityArn;
}

/**
 * Read-only AWS Organizations Service Control Policy (SCP) pre-flight scanner.
 * Simulates global IAM key creation in us-east-1 and regional compute/storage actions
 * in params.region, reporting findings ONLY on confirmed Organizations SCP explicit denies.
 */
export async function probeAwsOrgPolicies(params: AwsOrgPreflightParams): Promise<OrgPolicyPreflightReport> {
  const findings: OrgPolicyFinding[] = [];
  const checked: string[] = [];
  const unchecked: string[] = [];

  const principalArn = simulatablePrincipalArn(params.identityArn);
  if (!principalArn) {
    unchecked.push('aws-organizations-scp');
    return evaluateOrgPolicyPreflight({ provider: 'aws', checked, findings, unchecked });
  }

  const targetEnvs = (() => {
    if (!params.spec) return [];
    if (params.environmentName) {
      const env = params.spec.environments[params.environmentName];
      return env && env.hosting.provider === 'aws' ? [env] : [];
    }
    return Object.values(params.spec.environments).filter((e) => e.hosting.provider === 'aws');
  })();
  const hasS3Storage = targetEnvs.some((env) => Object.values(env.storage ?? {}).some((s) => s.provider === 's3'));

  const globalActions = ['iam:CreateAccessKey'];
  const regionalActions = [
    'ecs:CreateExpressGatewayService',
    'ecs:CreateService',
    ...(hasS3Storage ? ['s3:PutBucketPolicy'] : []),
  ];

  const simulate = params.simulateActions ?? (async (actionNames: string[], simRegion: string) => {
    if (!params.credentials) return [];
    const iam = new IAMClient({ region: simRegion, credentials: params.credentials });
    const out = await iam.send(new SimulatePrincipalPolicyCommand({
      PolicySourceArn: principalArn,
      ActionNames: actionNames,
      ContextEntries: [
        { ContextKeyName: 'aws:RequestedRegion', ContextKeyType: 'string', ContextKeyValues: [simRegion] },
      ],
    }));
    return out.EvaluationResults ?? [];
  });

  if (!params.simulateActions && !params.credentials) {
    unchecked.push('aws-organizations-scp');
    return evaluateOrgPolicyPreflight({ provider: 'aws', checked, findings, unchecked });
  }

  let results: EvaluationResult[];
  try {
    const [globalResults, regionalResults] = await Promise.all([
      simulate(globalActions, 'us-east-1'),
      simulate(regionalActions, params.region),
    ]);
    results = [...globalResults, ...regionalResults];
    if (results.length === 0) {
      unchecked.push('aws-organizations-scp');
      return evaluateOrgPolicyPreflight({ provider: 'aws', checked, findings, unchecked });
    }
    checked.push('aws-organizations-scp');
  } catch {
    unchecked.push('aws-organizations-scp');
    return evaluateOrgPolicyPreflight({ provider: 'aws', checked, findings, unchecked });
  }

  const isOrgScpDeny = (entry: EvaluationResult) =>
    entry.EvalDecision === 'explicitDeny'
    && entry.OrganizationsDecisionDetail?.AllowedByOrganizations === false;

  const reportedCodes = new Set<string>();
  for (const entry of results) {
    if (!isOrgScpDeny(entry)) continue;
    const action = entry.EvalActionName ?? '';
    if (action === 'iam:CreateAccessKey' && !reportedCodes.has('scp/deny-iam-key-creation')) {
      reportedCodes.add('scp/deny-iam-key-creation');
      findings.push({
        code: 'scp/deny-iam-key-creation',
        provider: 'aws',
        policy: 'AWS Organizations SCP (iam:CreateAccessKey)',
        severity: 'warning',
        summary: 'An AWS Organizations Service Control Policy (SCP) explicitly denies iam:CreateAccessKey in this account.',
        remediation: 'Ask your AWS Organizations administrator to permit iam:CreateAccessKey for the hypervibe-local user (or grant an SCP exception for this account) before confirming setup.',
        consoleUrl: 'https://us-east-1.console.aws.amazon.com/organizations/v2/home/policies/service-control-policy',
      });
    } else if ((action === 'ecs:CreateExpressGatewayService' || action === 'ecs:CreateService') && !reportedCodes.has('scp/deny-region')) {
      reportedCodes.add('scp/deny-region');
      findings.push({
        code: 'scp/deny-region',
        provider: 'aws',
        policy: `AWS Organizations SCP (region ${params.region})`,
        severity: 'warning',
        summary: `An AWS Organizations Service Control Policy (SCP) explicitly denies ECS deployments (${action}) in region ${params.region}.`,
        remediation: `Change hosting.region in .hypervibe/spec.json to an org-approved AWS region or request an SCP exception for ${params.region}.`,
        consoleUrl: 'https://us-east-1.console.aws.amazon.com/organizations/v2/home/policies/service-control-policy',
      });
    } else if (action === 's3:PutBucketPolicy' && !reportedCodes.has('scp/deny-s3-bucket-policy')) {
      reportedCodes.add('scp/deny-s3-bucket-policy');
      findings.push({
        code: 'scp/deny-s3-bucket-policy',
        provider: 'aws',
        policy: 'AWS Organizations SCP (s3:PutBucketPolicy)',
        severity: 'warning',
        summary: 'An AWS Organizations Service Control Policy (SCP) explicitly denies s3:PutBucketPolicy in this account.',
        remediation: 'Review the S3 bucket policy SCP restriction with your AWS Organizations administrator before deploying storage buckets.',
        consoleUrl: 'https://us-east-1.console.aws.amazon.com/organizations/v2/home/policies/service-control-policy',
      });
    }
  }

  return evaluateOrgPolicyPreflight({ provider: 'aws', checked, findings, unchecked });
}
