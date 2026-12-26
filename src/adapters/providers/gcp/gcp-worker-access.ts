import { GcpBootstrapApiError, type GcpBootstrapClient, type GcpIamPolicy } from './gcp-bootstrap.client.js';
import { CLOUD_RUN_RUNTIME_BASE_ROLES, CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES, CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES, WORKER_WAKE_PREPARE_ADDON } from '../../../domain/services/cloud-prepare.js';

export interface WorkerAccessTarget {
  gcpProjectId: string;
  deployServiceAccountEmail: string;
  runtimeServiceAccountEmail?: string;
}

export interface WorkerAccessPins {
  projectNumber?: string;
  deploymentId?: string;
  deploymentClientId?: string;
  runtimeIds: string[];
}

type Status = 'present' | 'absent' | 'unknown';

/** Only a successful, validated policy read can establish the absence of a direct binding. */
function binding(policy: GcpIamPolicy | undefined, resource: string | undefined, member: string | undefined, role: string) {
  const status: Status = !policy || !member ? 'unknown'
    : policy.bindings.some(b => b.role === role && !b.condition && b.members.includes(member)) ? 'present' : 'absent';
  return { resource, role, member, status };
}

export async function observeWorkerAccess(
  client: GcpBootstrapClient,
  target: WorkerAccessTarget,
  pins: WorkerAccessPins,
  sleep: (milliseconds: number) => Promise<void>,
) {
  const { gcpProjectId: projectId, deployServiceAccountEmail, runtimeServiceAccountEmail } = target;
  type Read = 'project' | 'workflows_api' | 'project_iam_policy' | 'deployment_account' | 'runtime_account' | 'runtime_iam_policy';
  type Cause = 'rate_limited' | 'access_denied' | 'provider_error' | 'request_failed' | 'invalid_response';
  const readIssues: { read: Read; cause: Cause }[] = [];
  const deadline = Date.now() + 60_000;
  async function observe<T>(read: Read, request: () => Promise<T>) {
    const backoff = [2_000, 8_000, 30_000];
    for (let attempt = 0; ; attempt++) {
      try { return await request(); } catch (error) {
        const api = error instanceof GcpBootstrapApiError ? error : undefined;
        if (api?.status === 429 && attempt < backoff.length) {
          const delay = api.retryAfterMs ?? backoff[attempt]!;
          if (Date.now() + delay <= deadline) {
            await sleep(delay);
            continue;
          }
        }
        const cause: Cause = !api ? 'invalid_response' : api.status === 429 ? 'rate_limited'
          : api.status === 401 || api.status === 403 ? 'access_denied' : api.status ? 'provider_error' : 'request_failed';
        readIssues.push({ read, cause });
        return undefined;
      }
    }
  }
  const project = await observe('project', () => client.getProject(projectId));
  const verified = project?.state === 'ACTIVE' && (!pins.projectNumber || project.name === 'projects/' + pins.projectNumber);
  const [service] = WORKER_WAKE_PREPARE_ADDON.requiredApis;
  const deploy = 'serviceAccount:' + deployServiceAccountEmail;
  const runtime = runtimeServiceAccountEmail ? 'serviceAccount:' + runtimeServiceAccountEmail : undefined;
  async function readAccount(read: 'deployment_account' | 'runtime_account', email: string, expectedIds: string[]) {
    const account = await observe(read, () => client.getServiceAccount(projectId, email.split('@')[0]!));
    if (account && !account.disabled && expectedIds.every(id => id === account.uniqueId)) return account;
  }
  const [state, projectPolicy, deployAccount, runtimeAccount] = verified ? await Promise.all([
    observe('workflows_api', () => client.getServiceState(projectId, service)),
    observe('project_iam_policy', () => client.getProjectIamPolicy(projectId)),
    readAccount('deployment_account', deployServiceAccountEmail, pins.deploymentId ? [pins.deploymentId] : []),
    runtimeServiceAccountEmail ? readAccount('runtime_account', runtimeServiceAccountEmail, pins.runtimeIds) : undefined,
  ]) : [];
  const accountPolicy = runtimeAccount
    ? await observe('runtime_iam_policy', () => client.getServiceAccountIamPolicy(projectId, runtimeAccount.uniqueId)) : undefined;
  const deployPolicy = deployAccount && (!pins.deploymentClientId || pins.deploymentClientId === deployAccount.oauth2ClientId)
    ? projectPolicy : undefined;
  const runtimePolicy = runtimeAccount ? projectPolicy : undefined;
  const status: Status = state === 'ENABLED' ? 'present' : state === 'DISABLED' ? 'absent' : 'unknown';
  const resource = 'projects/' + projectId;
  const serviceAgent = verified
    ? `serviceAccount:service-${project.name.slice('projects/'.length)}@gcp-sa-workflows.iam.gserviceaccount.com` : undefined;
  const checks = [
    { resource, service, status },
    ...WORKER_WAKE_PREPARE_ADDON.requiredRoles.map(role => binding(deployPolicy, resource, deploy, role)),
    ...CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES.map(role => binding(runtimePolicy, resource, runtime, role)),
    ...CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES.map(role => binding(accountPolicy, runtimeServiceAccountEmail, runtime, role)),
    binding(projectPolicy, resource, serviceAgent, 'roles/workflows.serviceAgent'),
  ];
  return {
    projectId, observedAt: new Date().toISOString(), checks,
    // Scoped secret access can intentionally replace a project grant without affecting worker wake-up.
    runtimeBaseProjectGrants: CLOUD_RUN_RUNTIME_BASE_ROLES.map(role => binding(runtimePolicy, resource, runtime, role)),
    ...(readIssues.length && { readIssues }),
    allPresent: checks.every(check => check.status === 'present'),
    description: 'Current Google API state and direct, unconditional IAM grants. Unknown means Hypervibe could not verify the item. Effective access and worker execution require separate evidence.',
  };
}
