import type { Project } from '../entities/project.entity.js';
import { isConfirmedAuthorization, type SetupAuthorization } from '../plan/setup-authorization.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup, withGcpProjectDisplayName } from './gcp-project-setup.service.js';
import type { GcpBootstrapClientPort, GcpBootstrapResult } from './gcp-bootstrap.service.js';

export async function runGcpProjectRename(input: {
  project: Project; projectId: string; displayName: string; scope: string; authorization: SetupAuthorization;
  billingAccountName?: string; retryCall: Record<string, string>;
}, client: GcpBootstrapClientPort, accessToken: string, setupProject: typeof runGcpProjectSetup): Promise<GcpBootstrapResult> {
  const { project, projectId, displayName, scope, authorization } = input;
  const mode: 'preview' | 'confirm' = isConfirmedAuthorization(authorization) ? 'confirm' : 'preview';
  const retained = getGcpProjectSetupContribution(project.id, projectId, 'bootstrap');
  if (!retained?.resources['google_project.hypervibe']) throw new Error('This existing Google project is not owned by the saved bootstrap setup on this computer.');
  const observe = () => Promise.all([client.getProject(projectId), client.getProjectBillingInfo(projectId)]);
  const [current, billing] = await observe();
  const number = current?.name.match(/^projects\/([1-9]\d*)$/)?.[1];
  if (!current?.displayName || current.projectId !== projectId || current.state !== 'ACTIVE' || !number) {
    throw new Error('Google could not verify the current display name and identity of the active project.');
  }
  const configuration = billing && withGcpProjectDisplayName(retained, projectId, billing.billingAccountName, displayName);
  if (!configuration || !billing?.billingEnabled || billing.name !== 'projects/' + projectId + '/billingInfo' || billing.projectId !== projectId ||
      input.billingAccountName !== undefined && input.billingAccountName !== billing.billingAccountName) {
    throw new Error('The current payer must match this project’s saved billing setup before reviewing its display name.');
  }
  const review = { projectId, projectNumber: number, billingAccountName: billing.billingAccountName, scope, before: current.displayName, after: displayName };
  const setup = await setupProject({ projectId: project.id, projectName: project.name, gcpProjectId: projectId, authenticationScope: scope,
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: accessToken, GOOGLE_PROJECT: projectId }, redact: [accessToken] },
    contribution: { id: 'bootstrap', configuration }, projectRename: review, reviewAfterVerification: true,
    authorization, authorizationPolicy: 'plan_bound' });
  const result = { success: setup.success, mode, scope, target: { projectId, projectNumber: number, displayName }, observed: { projectDisplayName: current.displayName },
    planId: setup.planId, htmlPath: setup.htmlPath, actions: setup.actions };
  if (!setup.success) return { ...result, error: setup.error };
  if (mode === 'preview') {
    if (!setup.planId) throw new Error('Preview the Google project display name again to obtain its plan ID.');
    return { ...result, requiresConfirmation: true, requiresPlanId: true,
      confirmCall: { ...input.retryCall, billingAccountName: billing.billingAccountName, gcpSetupPlanId: setup.planId, confirm: true } };
  }
  try {
    const [after, payer] = await observe();
    if (after?.name !== current.name || after.projectId !== projectId || after.state !== 'ACTIVE' || after.displayName !== displayName ||
        payer?.name !== billing.name || payer.projectId !== projectId || !payer.billingEnabled || payer.billingAccountName !== billing.billingAccountName) {
      throw new Error('Google did not verify the planned project display name and payer after apply. Preview the current project before continuing.');
    }
    return { ...result, message: `Google verified the project display name “${displayName}”.`,
      ...(setup.finishReview?.('applied') === false && { reviewStatusWarning: 'The saved review could not record the verified name change.' }) };
  } catch (error) {
    setup.finishReview?.('failed');
    throw error;
  }
}
