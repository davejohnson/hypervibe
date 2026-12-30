import { commandEnvironment, infrastructurePlanCall } from '../application/command-environment.js';
import { cloudEngineFor } from '../application/cloud-engines.js';
import { isEngineManaged, releaseEngineServices } from '../application/infrastructure-engine.js';
import type { CommandRegistrar } from '../application/commands.js';
import { progressCall } from '../application/run-progress.js';
import { z } from 'zod';
import { localRepositoryFor } from '../application/local-repository.js';
import { releaseNativeServices } from '../application/native-commit-release.js';
import { isManualNativeDeploy } from '../domain/services/deploy-source.js';
import { PlanService } from '../domain/plan/plan.service.js';
import { deploymentPrerequisitePhase } from '../domain/plan/plan-stage.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { requiresProductionConfirm } from '../domain/services/policy.service.js';
import { previewManagedCiRollback } from '../domain/services/rollback-preflight.service.js';
import { executeRollback } from '../domain/services/rollback.service.js';
import { CI_ROLLBACK_NOTE } from '../domain/services/ci-rollback.service.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { isProviderNativeDeploySourceAction } from '../domain/services/provider-native-deploy-source.service.js';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { CommandContext } from '../application/context.js';
import {
  connectionRecoveryDetails,
  executePlanApply,
  planBlockRecovery,
} from '../application/apply-plan.js';
import { projectField, envField, confirmField } from './schemas.js';
import { rollbackEngineRelease } from '../application/engine-rollback.js';
import { rollbackStatelessRelease } from '../application/stateless-rollback.js';
import { commandSuccess, commandError, continueWith, wrapCommandHandler, HvError, CORRECT_CALL } from '../application/results.js';
import { resolveReviewedBranchDeployTargets } from '../domain/services/managed-ci-targets.js';
import { resolveDevOpsSelection } from '../domain/spec/devops-selection.js';
import { firstProviderSpecValidationFailure } from '../domain/services/provider-spec-validation.js';

function assertConfirmed(project: Project, environment: Environment, confirm: boolean | undefined, action: string): void {
  if (requiresProductionConfirm(project, environment.name) && !confirm) {
    throw new HvError(
      'CONFIRM_REQUIRED',
      `Environment "${environment.name}" is protected by project policy.`,
      { hint: `Re-run ${action} with confirm=true to proceed.` }
    );
  }
}

function ciBranchDeployGuidance(project: Project, envName: string): {
  branch: string;
  ciProvider: string;
  providerName: string;
  legacyGitHubWorkflow?: string;
} | null {
  const specResult = new SpecStore().get(project);
  const envSpec = specResult?.spec.environments[envName];
  if (
    !envSpec
    || envSpec.deploy?.strategy !== 'branch'
    || (envSpec.deploy.trigger ?? 'ci') !== 'ci'
    || !providerRegistry.getMetadata(envSpec.hosting.provider)?.orchestration?.ci
  ) {
    return null;
  }

  const target = resolveReviewedBranchDeployTargets(project, specResult.spec).targets
    .find((candidate) => candidate.environmentName === envName);
  if (!target) return null;
  const branch = target.branch;
  const selection = resolveDevOpsSelection(specResult.spec);
  const ciProvider = selection?.ci?.provider;
  if (!ciProvider) return null;
  return {
    branch,
    ciProvider,
    providerName: ciProvider,
    ...(selection?.source === 'legacy-github'
      ? { legacyGitHubWorkflow: `deploy-${envSpec.hosting.provider}-${envName}.yml` }
      : {}),
  };
}

/** One presentation for restoring a verified release, whether an earlier one or the one already running. */
function rollbackResponse(result: Awaited<ReturnType<typeof executeRollback>>, project: Project, mode: 'rollback' | 'redeploy') {
  const label = mode === 'redeploy' ? 'Redeploy' : 'Rollback';
  const note = mode === 'redeploy' ? "The restart uses the verified images from the running release to pick up the environment's saved settings." : CI_ROLLBACK_NOTE;
  if (!result.ok) {
    const code = result.reason === 'unsupported' ? 'UNSUPPORTED'
      : result.reason === 'no_adapter' ? 'MISSING_CONNECTION'
      : ['invalid_run', 'invalid_target', 'already_current', 'workflow_drift', 'workflow_inactive', 'rollback_in_progress'].includes(result.reason)
        ? 'VALIDATION'
        : result.reason === 'observation_failed' ? 'PROVIDER_ERROR'
        : 'NOT_FOUND';
    return commandError(code, result.error, {
      ...(code === 'MISSING_CONNECTION'
        ? { details: connectionRecoveryDetails([{ provider: 'provider' in result && result.provider ? result.provider : project.defaultPlatform }], { project: project.name, gitRemoteUrl: project.gitRemoteUrl }) }
        : {}),
      ...('hint' in result && result.hint ? { hint: result.hint } : {}),
      ...(result.reason === 'workflow_drift' ? { next: ['hv_plan', 'hv_apply'] } : {}),
      ...(result.reason === 'already_current' ? { next: ['hv_deploy', 'hv_ci_status', 'hv_health'] } : {}),
    });
  }
  
  const { ok: _ok, ...payload } = result;
  if (!result.pending) {
    const reason = mode === 'redeploy' && result.status === 'blocked' ? result.errors?.join(' ') : undefined;
    return commandError('PROVIDER_ERROR', `${label} workflow was not dispatched.${reason ? ` ${reason}` : ''}`, {
      details: { ...payload, note },
      hint: `Inspect the plan/apply receipts and start a fresh ${mode === 'redeploy' ? 'hv_deploy redeployCurrent=true' : 'hv_rollback'} only after resolving the blocker.`,
      next: ['hv_runs'],
    });
  }
  const staleAppliedContract = mode === 'redeploy'
    && 'appliedContractStale' in result
    && result.appliedContractStale === true;
  const warnings = mode === 'rollback'
    ? [note]
    : staleAppliedContract
      ? [`This restart uses the already-running release and does not update ${result.environment}'s applied deployment contract. Normal deployments will remain blocked at the safety gate until you run hv_plan and hv_apply for ${result.environment}.`]
      : undefined;
  return commandSuccess(
    { ...payload, note },
    {
      hint: `${label} was dispatched but is not yet proven. Inspect the managed workflow with hv_ci_status; after success, verify the public endpoint with hv_health.`,
      ...(warnings ? { warnings } : {}),
      next: staleAppliedContract ? ['hv_ci_status', 'hv_plan'] : ['hv_ci_status'],
      agentInstruction: {
        action: 'stop_and_report',
        message: `Stop here. Report the exact ${mode === 'redeploy' ? 'redeployed' : 'rollback'} SHA and pending workflow, then inspect it only through hv_ci_status before running hv_health after success.`,
      },
    }
  );
}

export function registerHvDeployTools(commands: CommandRegistrar, ctx: CommandContext): void {
  commands.register(
    'hv_deploy',
    'Release code to an existing environment. For a direct Google Cloud, AWS or Azure release, pass the named env and cloud and use saved settings. An explicit owner request for that exact release supplies deployment approval. Protected environments still require confirm=true. Verify with hv_health. Use hv_launch for initial infrastructure setup. Managed CI uses hv_ci_trigger. Native branch deploys with push-deploy paused use the branch tip and saved settings.',
    {
      project: projectField,
      env: envField,
      cloud: z.enum(['gcp', 'aws', 'azure']).optional().describe('When the user names a cloud, require that exact destination. Never switches providers or creates infrastructure.'),
      services: z.array(z.string()).optional().describe('Specific services to deploy (default: all).'),
      envVars: z.record(z.string(), z.string()).optional().describe('One-off env var overrides encrypted in the stored plan (win over .env and spec).'),
      envFile: z.string().optional().describe('Local .env file to load as encrypted deploy input (follows spec envFile policy).'),
      includeEnvFile: z.boolean().optional().describe('Set false to skip local .env input. Google Cloud, AWS and Azure already use saved settings only.'),
      secretRefs: z.record(z.string(), z.string()).optional().describe('Chat-safe references for delegated secret slots (never raw secret values).'),
      resumeRunId: z.string().uuid().optional().describe('Resume an interrupted single-web-service Google Cloud release from its apply ID (skips build and migration).'),
      redeployCurrent: z.boolean().optional().describe('Managed CI only: redeploy the running image unchanged so saved settings take effect.'),
      confirm: confirmField,
    },
    wrapCommandHandler(async ({ project: projectRef, env, cloud, services, envVars, envFile, includeEnvFile, secretRefs, redeployCurrent, resumeRunId, confirm }) => {
      // A plan-based deploy can select a shared provider project or a migration source.
      const project = ctx.resolveProjectOrThrow({ project: projectRef, bindings: {
        env, cloudPlacement: true, independent: site => isEngineManaged(site) || isManualNativeDeploy(site.deploy),
      } });

      // Deploys are plan-gated: the spec is the source of truth for what runs.
      const specResult = new SpecStore().get(project);
      if (!specResult) {
        return commandError('NOT_FOUND', `Project "${project.name}" has no spec.`, {
          hint: 'Define one with hv_spec, or inspect existing provider infrastructure with hv_inspect and adopt it with hv_import, then hv_deploy.',
          next: ['hv_spec', 'hv_inspect', 'hv_import'],
        });
      }
      const envName = commandEnvironment(specResult.spec, env);
      const providerValidation = firstProviderSpecValidationFailure(specResult.spec, envName);
      if (providerValidation) {
        return commandError('VALIDATION', providerValidation.message, {
          hint: providerValidation.hint,
          details: providerValidation.details,
          next: ['hv_spec', 'hv_plan'],
        });
      }
      const envSpec = specResult.spec.environments[envName];
      if (!envSpec) {
        return commandError('VALIDATION', `Spec has no environment "${envName}".`, {
          details: { available: Object.keys(specResult.spec.environments) },
          next: ['hv_spec'],
        });
      }
      if (Object.keys(envSpec.services).length === 0) {
        return commandError('NOT_FOUND', 'No services found to deploy.', {
          hint: 'Create services first (hv_spec) or check service names.',
        });
      }

      const saved = ctx.repos.environments.findByProjectAndName(project.id, envName);
      if (cloud) {
        const engine = cloudEngineFor(specResult.spec, envName);
        const bound = saved?.platformBindings.provider;
        if (engine?.id !== cloud || (bound && bound !== engine.hostingProvider)) {
          return commandError('VALIDATION', `The saved destination for "${envName}" does not match ${cloud}. Nothing was deployed.`, {
            details: { environment: envName, requestedCloud: cloud, configuredProvider: envSpec.hosting.provider, boundProvider: bound },
            agentInstruction: { action: 'ask_user', message: 'Explain the destination mismatch. Ask which environment the user wants. Do not change providers or drop the cloud check.' },
          });
        }
      }
      const environment = saved ?? ctx.repos.environments.create({ projectId: project.id, name: envName });

      assertConfirmed(project, environment, confirm, 'hv_deploy');

      if (resumeRunId && (redeployCurrent || !isEngineManaged(envSpec) || envSpec.hosting.provider !== 'cloudrun')) {
        return commandError('VALIDATION', 'Resuming an interrupted release requires a Google Cloud deployment with the original source.');
      }
      if (redeployCurrent) {
        if ([services, envVars, envFile, includeEnvFile, secretRefs].some((value) => value !== undefined)) {
          return commandError('VALIDATION', 'redeployCurrent redeploys the whole running release unchanged; it takes no services or deploy inputs.', { hint: 'Save settings first through hv_spec or hv_plan secretRefs and hv_apply, then call hv_deploy with only redeployCurrent=true.' });
        }
        if (isEngineManaged(envSpec)) {
          return commandError('VALIDATION', 'This environment applies saved settings through hv_plan and hv_apply, which restart services on the image already running. No redeploy is needed.',
            continueWith(infrastructurePlanCall(project.name, specResult.spec, envName)));
        }
        return rollbackResponse(await executeRollback({ project, environment, redeployCurrent: true }), project, 'redeploy');
      }

      if (isEngineManaged(envSpec)) {
        const supplied = includeEnvFile === true || [envVars, envFile, secretRefs].some((value) => value !== undefined);
        if (supplied) {
          return commandError('VALIDATION', 'OpenTofu-managed environments take runtime configuration from the spec and Hypervibe-owned secrets, not deploy inputs.', { next: ['hv_spec'] });
        }
        if (!resumeRunId && envSpec.deploy?.strategy === 'branch') {
          return commandError('VALIDATION', `"${envName}" releases through its saved workflow. No local release started.`, {
            ...continueWith({ command: 'hv_ci_status', input: { project: project.name }, doing: `checking the release workflow for ${envName}` }),
            hint: 'Check for an existing run for this commit before dispatching. Use hv_ci_trigger only for the authorized environment, commit and services. Keep promotion requirements and verify the result with hv_health.',
          });
        }
        const sourceDirectory = localRepositoryFor(project, specResult.source);
        const released = await releaseEngineServices(ctx, {
          project, spec: specResult.spec, specRevision: specResult.revision, environmentName: envName,
          ...(resumeRunId && { resumeRunId }), ...(services?.length ? { services } : {}), ...(sourceDirectory ? { sourceDirectory } : {}),
        });
        if ('blocked' in released) {
          return commandError('VALIDATION', released.blocked, { next: resumeRunId ? ['hv_runs', 'hv_logs'] : ['hv_plan'] });
        }
        const jobLogs = released.results.find((result) => result.kind === 'release-command')?.logs;
        const logHint = jobLogs && `Read the release command output with hv_logs source="release-command" project=${JSON.stringify(jobLogs.arguments.project)} env=${JSON.stringify(jobLogs.arguments.env)} execution=${JSON.stringify(jobLogs.arguments.execution)}.`;
        const failed = released.results.filter((result) => result.status !== 'released');
        if (failed.length) {
          return commandError('PROVIDER_ERROR', 'The release did not complete.', {
            details: { environment: envName, applyRunId: released.applyRunId, ...(resumeRunId && { resumeRunId }), results: released.results },
            hint: [logHint, resumeRunId ? 'Check the original job and service. Keep the same resumeRunId to avoid a new build.'
              : failed.some((result) => result.status === 'unknown')
              ? 'Check hv_status before retrying; the outcome is not yet known.'
              : 'Fix the reported problem, then re-run hv_deploy.'].filter(Boolean).join(' '),
            next: ['hv_status', 'hv_logs'],
          });
        }
        return commandSuccess({
          status: 'succeeded',
          environment: envName,
          applyRunId: released.applyRunId,
          ...(released.source ? { source: released.source } : {}),
          results: released.results,
          serviceUrls: Object.fromEntries(released.results.filter((r) => r.url).map((r) => [r.service, r.url])),
          message: `Released ${released.results.filter((result) => result.kind !== 'release-command').length} service(s).`,
        }, {
          ...(logHint ? { hint: logHint } : {}),
          ...(released.source?.uncommittedChangesExcluded
            ? { warnings: ['Only committed code was deployed; uncommitted changes in this repository were not included.'] } : {}),
          next: ['hv_health'],
        });
      }

      if (isManualNativeDeploy(envSpec.deploy)) {
        if ([envVars, envFile, includeEnvFile, secretRefs].some(value => value !== undefined)) {
          return commandError('VALIDATION', 'This release uses the existing service settings. Save configuration changes with hv_plan and hv_apply, then run hv_deploy.', { next: ['hv_plan'] });
        }
        return releaseNativeServices(ctx, { project, environment, spec: specResult.spec, specRevision: specResult.revision,
          services, checkout: localRepositoryFor(project, specResult.source) });
      }

      const ciDeploy = ciBranchDeployGuidance(project, envName);
      if (ciDeploy) {
        return commandError(
          'VALIDATION',
          `Environment "${envName}" uses ${ciDeploy.providerName} managed branch deploys. hv_deploy does not build or push the image for this mode.`,
          {
            hint: ciDeploy.legacyGitHubWorkflow
              ? `Run hv_plan/hv_apply to sync ${ciDeploy.legacyGitHubWorkflow}, then push to ${ciDeploy.branch}; for a manual run use hv_ci_trigger workflow="${ciDeploy.legacyGitHubWorkflow}" ref="${ciDeploy.branch}". Check progress only with hv_ci_status, then hv_health. Never dispatch or monitor this workflow with gh or a direct GitHub API.`
              : `Run hv_plan/hv_apply to sync the reviewed CI configuration, then push to ${ciDeploy.branch}; for a manual run, list definitions with hv_ci_status and pass the selected id to hv_ci_trigger definition=<id> ref="${ciDeploy.branch}". Check progress only with hv_ci_status, then hv_health. Never dispatch or monitor this definition with a provider CLI or direct CI API.`,
            next: ['hv_plan', 'hv_apply', 'hv_ci_trigger', 'hv_ci_status'],
          }
        );
      }

      const planService = new PlanService();
      const planned = await planService.plan(project, envName, {
        ...(services?.length ? { serviceFilter: services } : {}),
        ...(envVars && Object.keys(envVars).length > 0 ? { envVarOverrides: envVars } : {}),
        ...(envFile ? { envFile } : {}),
        ...(includeEnvFile !== undefined ? { includeEnvFile } : {}),
        ...(secretRefs && Object.keys(secretRefs).length > 0 ? { secretRefs } : {}),
      });
      if ('error' in planned) {
        const isProviderError = planned.errorCode === 'PROVIDER_ERROR';
        return commandError(planned.errorCode ?? 'VALIDATION', planned.error, {
          ...(planned.diagnostic ? { details: { diagnostic: planned.diagnostic } } : {}),
          ...(planned.hint
            ? { hint: isProviderError ? planned.hint.replace(/\bhv_plan\b/g, 'hv_deploy') : planned.hint }
            : {}),
          next: isProviderError ? ['hv_deploy'] : ['hv_spec'],
        });
      }
      const deploySourceStage = planned.actions.length > 0
        && planned.actions.every(isProviderNativeDeploySourceAction);
      const prerequisitePhase = deploymentPrerequisitePhase(planned);

      const outcome = await executePlanApply(ctx, {
        project,
        spec: specResult.spec,
        specRevision: specResult.revision,
        planId: planned.planRunId,
        confirmActions: [],
        verifyHttpHealth: !prerequisitePhase,
        alwaysRunBootstrap: !prerequisitePhase,
      });
      if (outcome.kind === 'invalid_spec') {
        return commandError('VALIDATION', outcome.message, {
          hint: outcome.hint,
          details: outcome.details,
          next: ['hv_spec', 'hv_plan'],
        });
      }
      if (outcome.kind === 'plan_not_found' || outcome.kind === 'env_missing') {
        return commandError('INTERNAL', 'Deploy plan could not be applied immediately after planning.', {
          details: outcome,
        });
      }
      if (outcome.kind === 'input_required') {
        return commandError('VALIDATION', 'Deployment needs delegated secret inputs before it can apply.', {
          details: { environment: outcome.envName, inputRequired: outcome.requirements },
          hint: 'Use safe local secretRefs for values available on this Mac. Otherwise prepare a value-free handoff naming each delegated key, environment, and principal for the project owner. Do not paste raw secrets into chat.',
          next: ['hv_deploy'],
          agentInstruction: {
            action: 'ask_user',
            message: 'Stop before deploy. Use safe local secret references when available, or prepare a value-free owner handoff for the delegated-secret slots.',
          },
        });
      }
      if (outcome.kind === 'blocked') {
        const recovery = planBlockRecovery(outcome.applyBlocked, { project: project.name, gitRemoteUrl: project.gitRemoteUrl, nextCall: outcome.nextCall,
          connectionAfter: 'Then re-run hv_deploy.', connectionNext: ['hv_connections', 'hv_deploy'] });
        return commandError(recovery.code, recovery.message, recovery);
      }
      if (!outcome.result.success && !outcome.result.applyRunId) {
        const conflict = outcome.result.conflict;
        return commandError('VALIDATION', outcome.result.error ?? 'Deploy apply was rejected.', {
          ...(conflict ? { details: { applyConflict: conflict,
            ...(conflict.kind !== 'already_applied' && { suggestedCall: progressCall(conflict.runId) }) } } : {}),
          hint: conflict && conflict.kind !== 'already_applied'
            ? `Follow the existing run with hv_runs action="progress" runId="${conflict.runId}". Do not start another deploy.`
            : 'Create and inspect a fresh plan before retrying the deployment.',
          next: conflict && conflict.kind !== 'already_applied' ? ['hv_runs'] : ['hv_plan'],
        });
      }

      if (prerequisitePhase && outcome.result.success) {
        return commandSuccess(
          {
            planId: planned.planRunId,
            applyRunId: outcome.result.applyRunId,
            status: 'pending',
            deployment: 'not_started',
            phase: prerequisitePhase,
            environment: envName,
            receipts: outcome.result.receipts,
            message: deploySourceStage
              ? 'Provider-native deploy sources were reconciled; application deployment has not started.'
              : `The ${prerequisitePhase} prerequisite stage completed; application deployment has not started.`,
          },
          {
            hint: deploySourceStage
              ? 'Re-run hv_deploy. The fresh plan will verify that every native source is disconnected before authorizing application or infrastructure mutations.'
              : 'Run hv_plan to review the next stage, then apply only its exact confirmed actions with hv_apply. Re-plan after each prerequisite; no later stage is automatically authorized.',
            warnings: outcome.actionScopedWarnings,
            next: deploySourceStage ? ['hv_deploy'] : ['hv_plan'],
          }
        );
      }

      const summary = outcome.bootstrapSummary ?? {};
      const data = {
        planId: planned.planRunId,
        applyRunId: outcome.result.applyRunId,
        runId: summary.deploymentRunId,
        status: outcome.result.success ? 'succeeded' : 'failed',
        environment: envName,
        urls: summary.urls ?? [],
        serviceUrls: summary.serviceUrls ?? {},
        primaryUrl: summary.primaryUrl,
        errors: outcome.result.success
          ? undefined
          : [String(summary.error ?? outcome.result.error ?? 'Deploy failed')],
        createdResources: summary.deploymentCreatedResources ?? [],
        rollback: summary.deploymentRollback,
        receipts: outcome.result.receipts,
      };

      if (!outcome.result.success) {
        return commandError('PROVIDER_ERROR', 'Deployment had errors', {
          details: data,
          hint: 'Inspect errors, then retry hv_deploy or roll back with hv_rollback.',
        });
      }

      const deployedCount = services?.length ?? Object.keys(envSpec.services).length;
      return commandSuccess(
        { ...data, message: `Deployment completed for ${deployedCount} service(s)` },
        { warnings: outcome.actionScopedWarnings, next: ['hv_health'] }
      );
    })
  );

  commands.register(
    'hv_rollback',
    'Restore a previous release by full Git SHA (toSha) on Google Cloud, AWS, Azure, or managed CI (skips release commands; protected environments require confirm=true). Use action="preview" to inspect images and source evidence first. Enrolled manual stateless AWS web services also accept toRunId.',
    {
      project: projectField,
      env: envField,
      action: z.enum(['preview', 'execute']).optional().describe('Default execute. Preview reads exact original evidence and reports blockers without dispatching, including for the currently running SHA.'),
      sourceWorkflowRunId: z.string().regex(/^[1-9][0-9]*$/).optional().describe('Exact successful source workflow run; required only for preview.'),
      sourceArtifactId: z.string().regex(/^[1-9][0-9]*$/).optional().describe('Exact unexpired release artifact from that run; required only for preview.'),
      toRunId: z.string().uuid().optional().describe('Exact successful manual apply run for an enrolled stateless web deployment. Historical runs without a verified image/target receipt cannot be restored. Managed CI uses toSha.'),
      toSha: z.string().regex(/^[0-9a-f]{40}$/i).optional().describe('Exact Git SHA of a successful app deployment or managed CI release. Mutually exclusive with toRunId.'),
      services: z.array(z.string()).optional().describe('Legacy service selector. Both managed CI and verified stateless restoration require the complete release.'),
      confirm: confirmField,
    },
    wrapCommandHandler(async ({ project: projectRef, env, toRunId, toSha, services, confirm, action, sourceWorkflowRunId, sourceArtifactId }) => {
      if (toRunId && toSha) {
        throw new HvError('VALIDATION', 'Pass either toRunId or toSha, not both.', {
          agentInstruction: CORRECT_CALL,
          hint: 'Use toSha for an app release or toRunId for an enrolled manual stateless web service.',
        });
      }
      const project = ctx.resolveProjectOrThrow({ project: projectRef, readOnly: action === 'preview', bindings: { env, cloudPlacement: true } });
      const environment = ctx.resolveEnvironmentOrThrow(project, env);

      if (toRunId && !services?.length && !sourceWorkflowRunId && !sourceArtifactId) {
        if (action !== 'preview') assertConfirmed(project, environment, confirm, 'hv_rollback');
        const manual = await rollbackStatelessRelease(ctx, project, environment, toRunId, action === 'preview');
        if (manual) return manual;
      }

      if (toSha && !services?.length && !sourceWorkflowRunId && !sourceArtifactId) {
        if (action !== 'preview') assertConfirmed(project, environment, confirm, 'hv_rollback');
        const restored = await rollbackEngineRelease(ctx, project, environment, toSha, action === 'preview');
        if (restored) return restored;
      }
      if (action === 'preview') {
        if (!toSha || toRunId || services?.length || !sourceWorkflowRunId || !sourceArtifactId
            || !Number.isSafeInteger(Number(sourceWorkflowRunId)) || !Number.isSafeInteger(Number(sourceArtifactId))) {
          return commandError('VALIDATION', 'Rollback preview requires toSha and exact sourceWorkflowRunId/sourceArtifactId, and rejects legacy run or service selectors.');
        }
        try {
          const preview = await previewManagedCiRollback({ project, environment, toSha,
            sourceWorkflowRunId: Number(sourceWorkflowRunId), sourceArtifactId: Number(sourceArtifactId) });
          return commandSuccess(preview, {
            hint: 'Read-only evidence inspection is not a verified restore. Resolve every blocker and unchecked boundary before claiming recovery readiness.',
            warnings: [CI_ROLLBACK_NOTE],
          });
        } catch {
          return commandError('PROVIDER_ERROR', 'Rollback preview could not verify the exact original release evidence or source contract. No workflow was dispatched.', {
            hint: 'Ensure the reviewed spec and bindings are already recorded and match the repository, then verify source run/artifact selectors and the repository connection with hv_ci_status. Missing or mismatched observations remain blocked.',
          });
        }
      }
      if (sourceWorkflowRunId || sourceArtifactId) {
        return commandError('VALIDATION', 'Explicit source workflow/artifact selectors are read-only preview inputs and cannot authorize execution.');
      }
      assertConfirmed(project, environment, confirm, 'hv_rollback');

      const result = await executeRollback({
        project,
        environment,
        ...(toRunId ? { toRunId } : {}),
        ...(toSha ? { toSha } : {}),
        ...(services ? { services } : {}),
      });
      return rollbackResponse(result, project, 'rollback');
    })
  );
}
