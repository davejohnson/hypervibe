import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import type { GcpBootstrapClient } from '../gcp-bootstrap.client.js';
import { GCP_BOOTSTRAP_ACCOUNT_ID, gcpBootstrapServiceAccountEmail } from '../gcp-identities.js';

export const armorContributionId = 'prepare-cloud-armor';
export const armorGrantAddress = 'google_project_iam_member.armor_preview';
const roleAddress = 'google_project_iam_custom_role.armor_preview';
const roleId = 'hypervibeArmorPreview';
const permissions = ['compute.securityPolicies.create', 'compute.securityPolicies.delete', 'compute.securityPolicies.update'];
const projectRole = (project: string) => 'projects/' + project + '/roles/' + roleId;
const condition = (expiresAt: string) => ({ title: 'hypervibe-armor-preview', expression: 'request.time < timestamp("' + expiresAt + '")' });
export const armorWindow = 60 * 60 * 1000;

export function armorAccess(project: string, expiresAt: string) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) || new Date(expiresAt).toISOString() !== expiresAt) {
    throw new Error('Check the Google project and Cloud Armor access deadline.');
  }
  const deploy = gcpBootstrapServiceAccountEmail(project);
  const configuration: EngineConfiguration = {
    files: { 'project-setup.tf.json': { resource: {
      google_project_iam_custom_role: { armor_preview: { project, role_id: roleId, title: 'Hypervibe Cloud Armor preview', stage: 'BETA', permissions } },
      google_project_iam_member: { armor_preview: { project, role: projectRole(project), member: 'serviceAccount:' + deploy,
        condition: [condition(expiresAt)], depends_on: [roleAddress] } },
    } } },
    resources: {
      [roleAddress]: { actionId: 'project-setup:' + roleAddress, kind: 'project',
        name: 'Permission to create, change and delete Cloud Armor policies in ' + project, requiresConfirm: true },
      [armorGrantAddress]: { actionId: 'project-setup:' + armorGrantAddress, kind: 'project',
        name: 'Cloud Armor access for ' + deploy + ' until ' + expiresAt, requiresConfirm: true },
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
  if (!expiresAt || !isDeepStrictEqual(saved, armorAccess(project, expiresAt).configuration)) {
    throw new Error('The saved Cloud Armor access changed. Check the project setup before renewing it.');
  }
  return expiresAt;
}

/** A custom role can affect every principal bound to it. Never adopt an existing role or expand another grant. */
export async function verifyArmorScope(client: GcpBootstrapClient, project: string, deploymentId: string,
  expiresAt: string, previous: string | undefined, applied: boolean) {
  const [account, role, policy] = await Promise.all([
    client.getServiceAccount(project, GCP_BOOTSTRAP_ACCOUNT_ID), client.getProjectRole(project, roleId), client.getProjectIamPolicy(project),
  ]);
  const deploy = gcpBootstrapServiceAccountEmail(project);
  if (!account || account.disabled || account.uniqueId !== deploymentId || account.email !== deploy || account.projectId !== project) {
    throw new Error('Google could not confirm the original deployment account.');
  }
  const grants = policy.bindings.filter(b => b.role === projectRole(project));
  const deadline = applied ? expiresAt : previous;
  if (role !== null) {
    const current = z.object({ name: z.literal(projectRole(project)), stage: z.literal('BETA'), deleted: z.literal(false).optional(),
      includedPermissions: z.array(z.string()) }).safeParse(role);
    if (!deadline || !current.success || !isDeepStrictEqual(current.data.includedPermissions.sort(), permissions)) {
      throw new Error('The existing Cloud Armor role does not match this review.');
    }
  }
  if (applied || grants.length) {
    const grant = grants[0];
    if (!deadline || role === null || grants.length !== 1 || !grant || !isDeepStrictEqual(grant.members, ['serviceAccount:' + deploy])
      || grant.condition?.title !== condition(deadline).title || grant.condition?.expression !== condition(deadline).expression) {
      throw new Error('Google could not verify the exact account and deadline for Cloud Armor access.');
    }
  }
  const remaining = Date.parse(expiresAt) - Date.now();
  if (!(remaining > 0 && remaining <= armorWindow) || previous && Date.parse(previous) > Date.now()) {
    throw new Error('Review temporary Cloud Armor access again after any existing grant expires.');
  }
}
