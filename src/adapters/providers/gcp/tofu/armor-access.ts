import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { GcpBootstrapClient } from '../gcp-bootstrap.client.js';
import { mayIncludeAllProjectServiceAccounts } from '../gcp-iam-principals.js';
import { GCP_BOOTSTRAP_ACCOUNT_ID, gcpBootstrapServiceAccountEmail } from '../gcp-identities.js';

export const armorContributionId = 'prepare-cloud-armor';
export const armorGrantAddress = 'google_project_iam_member.armor_preview';
export const armorRole = 'roles/compute.securityAdmin';
export const armorScope = 'Compute Security Admin can change all Cloud Armor policies, firewall rules, SSL certificates and Shielded VM settings in this project.';
const condition = (expiresAt: string) => ({ title: 'hypervibe-armor-preview', expression: 'request.time < timestamp("' + expiresAt + '")' });
export const armorWindow = 60 * 60 * 1000;

export function armorAccess(project: string, expiresAt: string) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) || new Date(expiresAt).toISOString() !== expiresAt) {
    throw new Error('Check the Google project and Cloud Armor access deadline.');
  }
  const deploy = gcpBootstrapServiceAccountEmail(project);
  const configuration: EngineConfiguration = {
    files: { 'project-setup.tf.json': { resource: {
      google_project_iam_member: { armor_preview: { project, role: armorRole, member: 'serviceAccount:' + deploy,
        condition: [condition(expiresAt)] } },
    } } },
    resources: {
      [armorGrantAddress]: { actionId: 'project-setup:' + armorGrantAddress, kind: 'project',
        name: 'Compute Security Admin for ' + deploy + ' until ' + expiresAt, requiresConfirm: true },
    },
  };
  return { id: armorContributionId, configuration };
}

export function previousArmorExpiry(project: string, saved?: EngineConfiguration) {
  if (!saved) return;
  const result = z.object({ resource: z.object({ google_project_iam_member: z.object({
    armor_preview: z.object({ condition: z.tuple([z.object({ expression: z.string() })]) }),
  }) }) }).safeParse(saved.files['project-setup.tf.json']);
  const expiresAt = result.success && result.data.resource.google_project_iam_member.armor_preview.condition[0].expression.split('"')[1];
  if (!expiresAt || !isDeepStrictEqual(saved.files, armorAccess(project, expiresAt).configuration.files)
      || !isDeepStrictEqual(Object.keys(saved.resources), [armorGrantAddress])) {
    throw new Error('The saved Cloud Armor access changed. Check the project setup before renewing it.');
  }
  return expiresAt;
}

/** Other administrators can hold the built-in role. Only this deployment account may have our timed grant. */
export async function verifyArmorScope(client: GcpBootstrapClient, project: string, projectNumber: string, deploymentId: string,
  expiresAt: string, previous: string | undefined, applied: boolean) {
  const [account, policy] = await Promise.all([
    client.getServiceAccount(project, GCP_BOOTSTRAP_ACCOUNT_ID), client.getProjectIamPolicy(project),
  ]);
  const deploy = gcpBootstrapServiceAccountEmail(project);
  if (!account || account.disabled || account.uniqueId !== deploymentId || account.email !== deploy || account.projectId !== project) {
    throw new Error('Google could not confirm the original deployment account.');
  }
  const member = 'serviceAccount:' + deploy;
  const deadline = applied ? expiresAt : previous;
  const grants = policy.bindings.filter(b => b.role === armorRole && (
    b.condition?.title === condition(expiresAt).title || b.members.some(principal =>
      principal === member || mayIncludeAllProjectServiceAccounts(principal, project, projectNumber))));
  if (applied || grants.length) {
    const grant = grants[0];
    if (!deadline || grants.length !== 1 || !grant || !isDeepStrictEqual(grant.members, [member])
      || grant.condition?.title !== condition(deadline).title || grant.condition?.expression !== condition(deadline).expression) {
      throw new Error('Google could not verify the exact account and deadline for Compute Security Admin access.');
    }
  }
  const remaining = Date.parse(expiresAt) - Date.now();
  if (!(remaining > 0 && remaining <= armorWindow) || previous && Date.parse(previous) > Date.now()) {
    throw new Error('Review temporary Cloud Armor access again after any existing grant expires.');
  }
}
