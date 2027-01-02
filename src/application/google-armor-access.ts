import { GCP_BOOTSTRAP_ACCOUNT_ID, gcpBootstrapServiceAccountEmail } from '../adapters/providers/gcp/gcp-identities.js';
import { armorAccess, armorGrantAddress, armorWindow, verifyArmorScope } from '../adapters/providers/gcp/tofu/armor-access.js';
import type { SetupAuthorization } from '../domain/plan/setup-authorization.js';
import { getCloudPreparation } from '../domain/services/cloud-prepare.js';
import { runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { googleSetupOperator } from './cloud-login.js';
import type { CommandContext } from './context.js';
import { HvError } from './results.js';

export async function prepareArmorAccess(ctx: CommandContext, project: string, environment: string, authorization: SetupAuthorization,
  reviewedExpiry?: string) {
  const preview = authorization.mode === 'preview';
  if (preview ? reviewedExpiry !== undefined : authorization.mode !== 'browser_approval' || !reviewedExpiry) {
    throw new HvError('VALIDATION', 'Use the saved Cloud Armor access review with its original deadline.');
  }
  const { setup, identity, deploy, projectId, declared, client, verifyTarget } =
    await googleSetupOperator(ctx, project, environment, 'compute.googleapis.com');
  if (!declared.googleHttpsLoadBalancer?.cloudArmorPreview || deploy !== gcpBootstrapServiceAccountEmail(projectId)) {
    throw new HvError('VALIDATION', 'Select the original Google deployment account and an environment with Cloud Armor preview enabled.');
  }
  const account = await client.getServiceAccount(projectId, GCP_BOOTSTRAP_ACCOUNT_ID);
  if (!account?.uniqueId || account.disabled || account.email !== deploy || account.projectId !== projectId) {
    throw new HvError('VALIDATION', 'Google could not verify the deployment account for this project.');
  }
  const expiresAt = reviewedExpiry ?? new Date(Date.now() + armorWindow).toISOString();
  const message = `Allow ${deploy} to create, change and delete any Cloud Armor policy in ${projectId} until ${expiresAt}? Google is testing these permissions in custom roles. The role stays after access expires. Firewall changes need separate approval.`;
  const result = await runGcpProjectSetup({
    ...setup, authorization, contribution: armorAccess(projectId, expiresAt), allowReplaceAddresses: [armorGrantAddress],
    authenticationScope: canonicalJsonSha256({ ...identity, deploy, deploymentId: account.uniqueId, expiresAt }),
    armorReview: { expiresAt, verify: async (previous, applied) => {
      await verifyArmorScope(client, projectId, account.uniqueId, expiresAt, previous, applied);
      const current = verifyTarget();
      if (!current.declared?.googleHttpsLoadBalancer?.cloudArmorPreview ||
          getCloudPreparation(current.owner, 'cloudrun', projectId)?.deployServiceAccountEmail !== deploy) {
        throw new HvError('VALIDATION', 'The selected Cloud Armor setting changed. Review access again.');
      }
    } },
  });
  if (!result.success || !result.planId || preview && !result.actions?.some(action => action.type !== 'noop')) {
    throw new HvError('PROVIDER_ERROR', result.error ?? 'Google did not return a Cloud Armor access review.');
  }
  return { projectId, cloudTarget: { provider: 'gcp' as const, projectId }, deploy, expiresAt, message, planId: result.planId, htmlPath: result.htmlPath, actions: result.actions };
}
