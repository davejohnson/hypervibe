import type { GcpBootstrapClient, GcpIamPolicy } from './gcp-bootstrap.client.js';
import { CLOUD_RUN_RUNTIME_WORKER_WAKE_ROLES, CLOUD_RUN_RUNTIME_WORKER_WAKE_SELF_ROLES, WORKER_WAKE_PREPARE_ADDON } from '../../../domain/services/cloud-prepare.js';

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
) {
  const { gcpProjectId: projectId, deployServiceAccountEmail, runtimeServiceAccountEmail } = target;
  const project = await client.getProject(projectId).catch(() => null);
  const verified = project?.state === 'ACTIVE' && (!pins.projectNumber || project.name === 'projects/' + pins.projectNumber);
  const [service] = WORKER_WAKE_PREPARE_ADDON.requiredApis;
  const deploy = 'serviceAccount:' + deployServiceAccountEmail;
  const runtime = runtimeServiceAccountEmail ? 'serviceAccount:' + runtimeServiceAccountEmail : undefined;
  async function readAccount(email: string, expectedIds: string[]) {
    const account = await client.getServiceAccount(projectId, email.split('@')[0]!).catch(() => null);
    if (account && !account.disabled && expectedIds.every(id => id === account.uniqueId)) return account;
  }
  const [state, projectPolicy, deployAccount, runtimeAccount] = verified ? await Promise.all([
    client.getServiceState(projectId, service).catch(() => null),
    client.getProjectIamPolicy(projectId).catch(() => undefined),
    readAccount(deployServiceAccountEmail, pins.deploymentId ? [pins.deploymentId] : []),
    runtimeServiceAccountEmail ? readAccount(runtimeServiceAccountEmail, pins.runtimeIds) : undefined,
  ]) : [];
  const accountPolicy = runtimeAccount
    ? await client.getServiceAccountIamPolicy(projectId, runtimeAccount.uniqueId).catch(() => undefined) : undefined;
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
    projectId, runtimeServiceAccountUniqueId: runtimeAccount?.uniqueId, observedAt: new Date().toISOString(), checks,
    allPresent: checks.every(check => check.status === 'present'),
    description: 'Current Google API state and direct, unconditional IAM grants. Unknown means Hypervibe could not verify the item. Effective access and worker execution require separate evidence.',
  };
}
