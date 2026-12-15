import { commandEnvironment } from '../application/command-environment.js';
import { dailyBucketBackupGuidance } from '../application/cloud-bucket-backups.js';
import { residencyWarnings } from '../application/data-residency.js';
import { z } from 'zod';
import { LocalReviewCatalog } from '../adapters/storage/local-review-catalog.js';
import { localRepositoryFor } from '../application/local-repository.js';
import type { CommandRegistrar } from '../application/commands.js';
import type { CommandContext } from '../application/context.js';
import { GCP_REVIEWED_ACCESS, LAUNCH_ACCESS_IDS, launchEnvironment } from '../application/launch.js';
import { commandError, commandSuccess, continueWith, wrapCommandHandler, noSpec } from '../application/results.js';
import { redirectReviewStep } from '../application/domain-redirects.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { projectField, envField } from './schemas.js';

export function registerHvLaunchTools(commands: CommandRegistrar, ctx: CommandContext): void {
  commands.register(
    'hv_launch',
    'Launch the selected site on Google Cloud, AWS or Azure. Connect the cloud, review infrastructure changes, release the code and return its public address. For a custom hostname, report HTTPS readiness separately. It stops only for decisions a person must make: choosing a billing account (status=needs_billing_choice → ask, then call again with billingAccountName), choosing an Azure subscription (status=needs_subscription → ask, then call again with azureSubscriptionId) and approving actions that cost money or delete data (status=needs_confirmation → show the changes and estimated monthly cost, then call again with the returned planId and exactly confirmActions). Call it again after pending results. Never substitute provider CLIs for a stop point.',
    {
      project: projectField,
      env: envField,
      stopAfter: z.enum(['infrastructure', 'ci-workflow']).optional().describe('infrastructure stops before releasing. ci-workflow prepares the release workflow for an existing cloud environment, without changing its running application.'),
      browserAccess: z.enum(GCP_REVIEWED_ACCESS).optional().describe('Use the browser approval for this exact accessId and gcpSetupPlanId from needs_access.'),
      gcpSetupPlanId: z.string().min(1).optional().describe('Exact saved Google Cloud setup plan ID. Use browserAccess to continue a browser-approved setup for its specific accessId.'),
      billingAccountName: z.string().regex(/^billingAccounts\/[A-Z0-9-]+$/).optional()
        .describe('Exact openBillingAccounts[].name the user chose after a needs_billing_choice result.'),
      azureSubscriptionId: z.string().uuid().optional()
        .describe('Exact subscriptionId the user chose after a needs_subscription result, or the one a needs_access "azure-setup" result was shown for.'),
      setupPreviewId: z.string().uuid().optional().describe('The exact AWS or Azure setup preview the user approved in chat. Pass it with the same account or subscription.'),
      awsAccountId: z.string().regex(/^\d{12}$/).optional()
        .describe('The accountId a needs_access "aws-setup" result was shown for, passed with approveAccess after the user approved it.'),
      approveAccess: z.array(z.enum(LAUNCH_ACCESS_IDS)).optional()
        .describe('accessId values from needs_access results, passed only after the user approved that exact access.'),
      planId: z.string().min(1).optional().describe('Exact saved planId returned by needs_confirmation or pending. Required when supplying infrastructure confirmActions.'),
      confirmActions: z.array(z.string().min(1)).optional()
        .describe('Exact confirmActions from a needs_confirmation result, passed only after the user approved them.'),
    },
    wrapCommandHandler(async ({ project: projectRef, env, stopAfter, billingAccountName, gcpSetupPlanId, browserAccess, azureSubscriptionId, awsAccountId, setupPreviewId, planId, confirmActions, approveAccess }) => {
      if (approveAccess?.includes('ci-release')) return commandError('VALIDATION', 'Open the saved CI release access review and continue using its browser approval.');
      if (browserAccess === 'ci-release' && stopAfter && stopAfter !== 'ci-workflow') {
        return commandError('VALIDATION', 'This browser approval is for preparing the release workflow. Continue with stopAfter=ci-workflow.');
      }
      if (browserAccess && (!gcpSetupPlanId || approveAccess?.length)) return commandError('VALIDATION', 'Pass the exact gcpSetupPlanId with browserAccess, omitting approveAccess.');
      if (browserAccess && browserAccess !== 'ci-release' && gcpSetupPlanId
        && new LocalReviewCatalog().get(gcpSetupPlanId)?.report?.ciReleaseAccess?.length) {
        return commandError('VALIDATION', 'This saved review is for CI release access. Continue with browserAccess=ci-release.');
      }
      if (gcpSetupPlanId && (!browserAccess || browserAccess === 'gcp-setup') && !billingAccountName) {
        return commandError('VALIDATION', 'Use gcpSetupPlanId with the billing account selected for this saved setup.');
      }
      const project = ctx.resolveProjectOrThrow({ project: projectRef });
      const specResult = new SpecStore().get(project);
      if (!specResult) throw noSpec(project.name);
      const environmentName = commandEnvironment(specResult.spec, env);
      // Consuming the saved CI approval never restarts the launch's deployment phase.
      const phase = browserAccess === 'ci-release' ? 'ci-workflow' : stopAfter;
      const result = await launchEnvironment(ctx, {
        ...(phase && { stopAfter: phase }),
        project, spec: specResult.spec, specRevision: specResult.revision, environmentName,
        ...(localRepositoryFor(project, specResult.source) ? { sourceDirectory: localRepositoryFor(project, specResult.source)! } : {}),
        ...(setupPreviewId && { setupPreviewId }),
        ...(gcpSetupPlanId ? { gcpSetupPlanId } : {}),
        ...(browserAccess && { browserAccess }),
        ...(billingAccountName ? { billingAccountName } : {}), ...(azureSubscriptionId ? { azureSubscriptionId } : {}), ...(awsAccountId ? { awsAccountId } : {}),
        ...(planId ? { planId } : {}), ...(confirmActions ? { confirmActions } : {}),
        ...(approveAccess ? { approveAccess } : {}),
      });
      if (!result) return commandError('INTERNAL', 'hv_launch returned no result.');
      const warnings = residencyWarnings(specResult.spec, environmentName, undefined,
        result.status === 'needs_access' && result.accessId === 'azure-setup' ? { azureSetup: result.grants.location } : undefined);
      switch (result.status) {
        case 'needs_billing_choice':
          return commandSuccess(result, {
            warnings,
            hint: 'Ask which billing account should pay for this app, then call hv_launch again with billingAccountName. This selects billing only; show and obtain approval for the saved infrastructure plan at needs_access.',
            agentInstruction: { action: 'ask_user', message: 'Show the billing accounts by display name and ask the user to pick one. Never choose a billing account for them.' },
            next: ['hv_launch'],
          });
        case 'needs_subscription':
          return commandSuccess(result, {
            warnings,
            hint: 'Ask which Azure subscription should run and pay for this app, then call hv_launch again with azureSubscriptionId.',
            agentInstruction: { action: 'ask_user', message: 'List the subscriptions by name and ask the user to pick one. Never choose a subscription for them.' },
            next: ['hv_launch'],
          });
        case 'ready': {
          if (result.phase === 'ci-workflow') {
            return commandSuccess(result, {
              hint: 'The release workflow is prepared. No application release ran.',
              ...(result.ciWorkflow?.filesToCommit?.length ? { warnings: [
                ...(result.ciWorkflow.deployNotice ? [result.ciWorkflow.deployNotice] : []),
                `Review and publish ${result.ciWorkflow.filesToCommit.join(' and ')} to ${result.ciWorkflow.branch}.`,
              ] } : {}),
            });
          }
          const waiting = result.customDomains?.filter(item => item.status === 'pending').map(item => item.name) ?? [];
          return commandSuccess(result, waiting.length
            ? { hint: `The infrastructure phase is complete. HTTPS is still pending for ${waiting.join(', ')}.`, next: ['hv_launch', 'hv_plan'] }
            : { hint: 'The requested infrastructure phase is complete.' });
        }
        case 'needs_dns':
          return commandSuccess(result, result.dns ? {
            hint: result.message, next: ['hv_spec', 'hv_launch'],
            agentInstruction: { action: 'continue', message: result.hostnames?.length
              ? 'Use one hv_spec update to save every returned hostname DNS selection in data.hostnames (environment.dns for the primary hostname and each matching domains entry), preserving all other routes. Resume hv_launch and show any traffic changes for approval.'
              : 'Use hv_spec to save the returned DNS selection for this hostname. Use environment.dns for the primary hostname or update its matching domains entry, preserving the other routes. Resume hv_launch and show any traffic change for approval.' },
          } : { hint: result.message, next: ['hv_connections', 'hv_launch'],
            agentInstruction: { action: 'ask_user', message: result.message } });
        case 'needs_connection':
          if (result.dnsZone && !result.url) return commandSuccess(result, {
            hint: result.message, next: ['hv_connections', 'hv_launch'],
            agentInstruction: { action: 'continue', message: `Use hv_connections for ${result.provider} to resolve access to ${result.dnsZone}. Ask the user only for the access Hypervibe needs.` },
          });
          return commandSuccess(result, {
            warnings,
            hint: 'A connect page is open in the user\'s browser. Share the link in case it did not open, then call hv_launch again once they finish.',
            agentInstruction: { action: 'ask_user', message: result.provider === 'azure'
              ? 'Ask the user to sign in to Microsoft on the page that opened and approve the setup there.'
              : result.provider === 'aws' ? 'Ask the user to sign in to AWS on the page that opened and approve the setup there.'
              : 'Ask the user to finish the one-step connect page in their browser (create a token in Cloudflare, paste it, click Connect).' },
            next: ['hv_launch'],
          });
        case 'needs_secrets':
          return commandSuccess(result, {
            warnings,
            hint: !result.url ? 'The keys page was not finished and has closed. Call hv_launch again to reopen it; the user then adds the listed keys there.'
              : 'A local page is open in the user\'s browser to add the keys the app needs from outside services. Share the link in case it did not open, then call hv_launch again once they have saved every key.',
            agentInstruction: { action: 'ask_user', message: 'Ask the user to add each listed key on the local page (each has a link to where it is created). Never ask for key values in chat.' },
            next: ['hv_launch'],
          });
        case 'needs_access': {
          const ciReview = result.accessId === 'ci-release'
            ? 'Ask the user to approve the saved Google CI access review in their browser. Then call hv_launch with stopAfter=ci-workflow, browserAccess=ci-release and the exact gcpSetupPlanId from the review.'
            : undefined;
          const awsReview = 'Use data.access to explain what the AWS role can read, change or delete, including sensitive data it can access. Show the account, region, each proposed change and the setup cost before asking for approval.';
          return commandSuccess({ ...result, ...(typeof result.grants.htmlPath === 'string' ? { htmlPath: result.grants.htmlPath } : {}) }, {
            warnings,
            hint: result.confirmationHint ?? ciReview ?? (result.accessId === 'aws-setup'
              ? `${awsReview} After the user approves, call hv_launch again with "aws-setup" in approveAccess, awsAccountId ${JSON.stringify(result.grants.accountId)} and setupPreviewId ${JSON.stringify(result.grants.setupPreviewId)}.`
              : result.accessId === 'azure-setup'
              ? `Show the subscription, region and each change in one short list. After the user approves, call hv_launch again with "azure-setup" in approveAccess, azureSubscriptionId ${JSON.stringify(result.grants.subscriptionId)} and setupPreviewId ${JSON.stringify(result.grants.setupPreviewId)}.`
              : `Explain the access in plain language. After the user approves, call hv_launch again with approveAccess including "${result.accessId}" (keep any earlier approvals).`),
            agentInstruction: { action: 'ask_user', message: result.confirmationHint ?? ciReview ?? (result.accessId === 'aws-setup' ? awsReview : 'Ask the user to approve this access. Do not approve it for them.') },
            next: ['hv_launch'],
          });
        }
        case 'needs_confirmation':
          return commandSuccess(result, {
            warnings,
            hint: `Show these changes and the estimated monthly cost in plain language. After the user approves, call hv_launch again with planId ${JSON.stringify(result.planId)} and confirmActions ${JSON.stringify(result.confirmActions)}.`,
            agentInstruction: { action: 'ask_user', message: 'Explain the resource changes, any changes to access or declared secret recipients, and the estimated cost. Wait for the owner to approve before continuing.' },
            next: ['hv_launch'],
          });
        case 'pending':
          return commandSuccess(result, {
            hint: result.planId ? `Continue hv_launch with planId ${JSON.stringify(result.planId)} and the same approved confirmActions ${JSON.stringify(result.confirmActions ?? [])}.` : 'Some changes are still settling. Call hv_launch again in a few minutes.',
            agentInstruction: { action: 'stop_and_report', message: 'Report what is done and what is still settling.' },
            next: ['hv_launch', 'hv_status'],
          });
        case 'blocked':
          if (result.nextCall) return commandError('VALIDATION', result.message, continueWith(result.nextCall));
          return commandError('VALIDATION', result.message, {
            details: result.details,
            next: result.next ?? ['hv_spec', 'hv_launch'],
          });
        case 'live': {
          const domains = result.domains ?? (result.domain ? [result.domain] : []);
          const waiting = domains.filter(item => item.status === 'certificate_pending');
          const live = result.primaryUrl ? `The app is live at ${result.primaryUrl}.` : 'The app is live.';
          const review = waiting.length ? undefined : redirectReviewStep({ project, spec: specResult.spec, environmentName }, domains);
          const domainStep = waiting.length ? `HTTPS is still pending for ${waiting.map(item => item.name).join(', ')}. Check hv_plan for the next domain step.` : review?.hint;
          const backup = dailyBucketBackupGuidance(specResult.spec.environments[environmentName]!);
          return commandSuccess({ ...result, ...review?.details }, {
            ...(result.ciWorkflow?.filesToCommit?.length ? { warnings: [
              ...(result.ciWorkflow.deployNotice ? [result.ciWorkflow.deployNotice] : []),
              `Commit and push ${result.ciWorkflow.filesToCommit.join(' and ')} to ${result.ciWorkflow.branch} so teammates can use this release workflow for rollback.`,
            ] } : {}),
            hint: [live, domainStep, backup].filter(Boolean).join(' '),
            agentInstruction: review?.agentInstruction,
            next: review?.next ?? (waiting.length ? ['hv_plan'] : [...(backup ? ['hv_status'] : []), 'hv_health', 'hv_logs']),
          });
        }
      }
    })
  );
}
