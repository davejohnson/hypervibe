import { GCP_REVIEWED_ACCESS } from '../application/launch.js';
import { saveMigrationVerification } from '../application/migration-verification-receipt.js';
import { GCP_PROJECT_ID_PATTERN } from '../domain/services/gcp-environment-target.js';
import { z } from 'zod';
import { localRepositoryFor } from '../application/local-repository.js';
import type { CommandRegistrar } from '../application/commands.js';
import type { CommandContext } from '../application/context.js';
import { retirementStatus } from '../application/retirement-status.js';
import { migrateEnvironment } from '../application/migrate.js';
import { infrastructurePlanCall } from '../application/command-environment.js';
import { commandError, commandSuccess, continueWith, wrapCommandHandler, noSpec } from '../application/results.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { projectField } from './schemas.js';

export function registerHvMigrateTools(commands: CommandRegistrar, ctx: CommandContext): void {
  commands.register(
    'hv_migrate',
    'Inspect a supported private PostgreSQL source before choosing or preparing a cloud destination, or guide a migration between named environments. A new migration destination defaults to Google Cloud. An existing AWS destination supports runtime settings only. Guided migration to Azure is unavailable. For the Google Cloud migration, review each request for access, infrastructure, runtime settings and data copying. The source keeps serving during preparation. The database and file copy has run live. The final traffic switch has yet to run live. A temporary job in the Google Cloud project copies private source data. Its access to the source (a signed link to the database export, a source database URL or the access keys of a source bucket) is held in a temporary secret in that project which the app there could read. The secret is deleted when the job ends. A fresh comparison of a private source database after the copy is not available. Resume pending work with the same plan. For a data-only rehearsal or refresh use copyOnly="preview". A full migration can release the app. Use verifyOnly to compare data or cutover to review moving traffic.',
    {
      project: projectField,
      retirementStatus: z.boolean().optional().describe('Read the dependencies that still need the source. Use only with project, from and to.'),
      from: z.string().min(1).describe('Source environment name, for example "staging".'),
      to: z.string().min(1).describe('Destination environment name. Source inspection binds its receipt to this name and does not access or create the destination.'),
      gcpProjectId: z.string().regex(GCP_PROJECT_ID_PATTERN).optional().describe('Google Cloud project ID for a new target environment. Saved on the target for subsequent calls. Omit to use the repository connection.'),
      region: z.string().min(1).optional().describe('Google Cloud region for a new target (default us-central1).'),
      domain: z.string().min(1).optional().describe('Hostname for the new target, for example gcp.example.com.'),
      browserAccess: z.enum(GCP_REVIEWED_ACCESS).optional().describe('Use the browser approval for this exact accessId and gcpSetupPlanId from needs_access.'),
      gcpSetupPlanId: z.string().min(1).optional().describe('Exact saved Google Cloud setup plan ID. Use browserAccess to continue a browser-approved setup for its specific accessId.'),
      billingAccountName: z.string().regex(/^billingAccounts\/[A-Z0-9-]+$/).optional(),
      approveAccess: z.array(z.enum(['gcp-setup', 'gcp-region', 'storage', 'storage-s3', 'memorystore', 'queues', 'vertex-ai', 'workers', 'worker-queue', 'ci-release'])).optional(),
      planId: z.string().min(1).optional().describe('Exact saved planId returned by needs_confirmation or pending. Required when supplying infrastructure confirmActions.'),
      confirmActions: z.array(z.string().min(1)).optional(),
      confirmRelease: z.string().min(1).optional().describe('Exact release returned by needs_release_approval for a target with no new data to copy.'),
      confirmSetup: z.string().min(1).optional().describe('Exact change returned by needs_setup_approval. Saves only the reviewed target setup.'),
      inspectSource: z.boolean().optional().describe('Review one query of the running PostgreSQL version, user-table count and estimated live rows through the source provider’s private connection. Works with any named destination, including one that has not been created.'),
      importSecrets: z.boolean().optional().describe('true only after the user approved copying the listed runtime settings.'),
      copyOnly: z.union([z.literal('preview'), z.string().regex(/^[a-f0-9]{64}$/)]).optional().describe('Copy and verify data in an existing Google Cloud destination without importing settings, releasing code or moving traffic. Use "preview" first, then the returned confirmCopyOnly after approval. Pass only project, from and to alongside it.'),
      copyData: z.boolean().optional().describe('Approve replacing data as part of a full migration that also releases the app. For data alone use copyOnly.'),
      cutover: z.boolean().optional().describe('Final move after the copy was checked: pause the source behind its maintenance page, copy and verify the data again, then forward its domain to the target. Returns needs_cutover_approval first.'),
      confirmCutover: z.boolean().optional().describe('true only after the user approved the steps from needs_cutover_approval, including the short maintenance window.'),
      backupReviewId: z.string().min(1).optional().describe('Legacy backup review. Request a fresh cutover preview before confirming a migration from an older version.'),
      verifyOnly: z.boolean().optional().describe('Read-only: compare the source and the copy (row counts, per-table content checksums and downloaded file contents) without copying or releasing anything. Returns verified, differs, or blocked when required access or verification jobs are unavailable.'),
      refreshData: z.boolean().optional().describe('For full migrations only. Replace a verified copy after approval. For a data-only refresh, use copyOnly="preview" again.'),
    },
    wrapCommandHandler(async (input) => {
      const { project: projectRef, from, to, retirementStatus: inspectRetirement, ...options } = input;
      if (inspectRetirement) {
        if (Object.values(options).some(value => value !== undefined)) return commandError('VALIDATION', 'Read retirement status separately from migration options and approvals.');
        return commandSuccess(await retirementStatus(ctx, ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true }), from, to));
      }
      const { backupReviewId, cutover, confirmCutover, refreshData, verifyOnly, browserAccess, gcpSetupPlanId, approveAccess, billingAccountName } = options;
      if (cutover && backupReviewId && (confirmCutover || options.planId || options.confirmActions)) {
        return commandError('VALIDATION', 'The earlier approval required backup coverage. Review the current cutover with cutover=true alone, then confirm the displayed steps.');
      }
      if (browserAccess && (!gcpSetupPlanId || approveAccess?.length)) return commandError('VALIDATION', 'Pass the exact gcpSetupPlanId with browserAccess, omitting approveAccess.');
      if (gcpSetupPlanId && (!browserAccess || browserAccess === 'gcp-setup') && !billingAccountName) {
        return commandError('VALIDATION', 'Use gcpSetupPlanId with the billing account selected for this saved setup.');
      }
      const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: true });
      const store = new SpecStore();
      const specResult = store.getForInspection(project);
      if (!specResult) throw noSpec(project.name);
      const { warnings = [], ...result } = await migrateEnvironment(ctx, {
        ...options, project, from, to, sourceDirectory: localRepositoryFor(project, specResult.source),
      });
      let resultRunId: string | undefined;
      if (verifyOnly && (result.status === 'verified' || result.status === 'differs' || result.status === 'blocked')) {
        try { resultRunId = saveMigrationVerification(ctx, project.id, from, to, result); }
        catch { warnings.push('The local review library could not save this verification result.'); }
      }
      const continueCutover = cutover && confirmCutover && result.status !== 'needs_cutover_approval'
        ? ' Keep cutover=true, confirmCutover=true' + (refreshData ? ', refreshData=true' : '') + ' when continuing the approved cutover.' : '';
      const ask = (message: string) => ({ warnings, agentInstruction: { action: 'ask_user' as const, message: message + continueCutover }, next: ['hv_migrate'] });
      switch (result.status) {
        case 'needs_setup_approval':
          return commandSuccess(result, ask(`${result.message} After approval, call hv_migrate with ${JSON.stringify({
            project: project.name, from, to, region: options.region, domain: options.domain, gcpProjectId: options.gcpProjectId,
            refreshData, confirmSetup: result.confirmSetup,
          })}.`));
        case 'needs_release_approval':
          return commandSuccess(result, ask(`${result.message} After approval, retry with confirmRelease="${result.confirmRelease}".`));
        case 'setup_saved':
          return commandSuccess(result, { hint: result.message, warnings, next: ['hv_migrate'] });
        case 'migrated':
          return commandSuccess(result, { hint: result.next, warnings, next: ['hv_health', 'hv_logs'] });
        case 'needs_cutover_approval':
          return commandSuccess(result, ask('Show the steps and maintenance window. After approval, call again with cutover=true and confirmCutover=true. Include refreshData=true if the preview requests a replacement for a previously verified final copy.'));
        case 'cut_over':
          return commandSuccess(result, { hint: result.message, warnings, next: ['hv_health', 'hv_logs'] });
        case 'verified':
        case 'differs':
          return commandSuccess({ ...result, ...(resultRunId && { resultRunId }) }, { hint: result.message, warnings, next: ['hv_migrate'] });
        case 'needs_secret_import':
          return commandSuccess(result, ask('Show the described changes and setting names. After the user approves those changes, call again with importSecrets=true.'));
        case 'settings_ready': {
          const review = continueWith(infrastructurePlanCall(project.name, specResult.spec, to));
          return commandSuccess({ ...result, ...review.details }, { ...review, warnings });
        }
        case 'copied':
          return commandSuccess(result, { hint: result.message, warnings });
        case 'needs_copy_approval':
          if (result.confirmCopyOnly) return commandSuccess(result, ask(`Explain the replacement, temporary access and charges. After approval repeat with copyOnly="${result.confirmCopyOnly}".`));
          return commandSuccess(result, ask('Explain what will be copied and that existing target data is replaced, then call again with copyData=true after approval.'));
        case 'needs_billing_choice':
          return commandSuccess(result, ask('Ask which billing account should pay for the new environment, then call again with billingAccountName. Billing selection does not approve infrastructure or permissions; review the saved plan at needs_access.'));
        case 'needs_access':
          return commandSuccess(result, ask(result.confirmationHint ?? `Explain this Google Cloud access, then call again with approveAccess including "${result.accessId}".`));
        case 'source_inspected':
          return commandSuccess(result, { warnings });
        case 'needs_confirmation':
          return commandSuccess(result, ask(`Show the changes and estimated monthly cost, then call again with planId ${JSON.stringify(result.planId)} and confirmActions ${JSON.stringify(result.confirmActions)}.`));
        case 'needs_connection':
          return commandSuccess(result, ask('Ask the user to finish the connect page in their browser, then call again.'));
        case 'pending':
          return commandSuccess(result, { hint: (result.planId ? `Continue hv_migrate with planId ${JSON.stringify(result.planId)} and the same approved confirmActions ${JSON.stringify(result.confirmActions ?? [])}.` : 'Some steps are still settling. Call hv_migrate again shortly.') + continueCutover, warnings, next: ['hv_migrate'] });
        case 'blocked': {
          const step = result.nextCall && continueWith(result.nextCall);
          const { details } = result;
          return commandError('VALIDATION', result.message, {
            warnings, next: result.next ?? ['hv_migrate', 'hv_spec'], ...step,
            details: resultRunId || step?.details ? {
              ...(details && typeof details === 'object' && !Array.isArray(details) ? details : details === undefined ? {} : { checks: details }),
              ...(resultRunId && { resultRunId }), ...step?.details,
            } : details,
          });
        }
        default:
          return commandSuccess(result, { warnings, next: ['hv_migrate'] });
      }
    })
  );
}
