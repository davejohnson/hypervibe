import type { CommandResolutions, ResolutionOption } from './results.js';

export function appliedContractMismatchResolutions(
  environmentName: string,
  options?: { includeRollbackOption?: boolean }
): CommandResolutions {
  const list: ResolutionOption[] = [
    {
      label: `Reconcile ${environmentName} and update the applied contract`,
      effect: `Plans and applies pending changes for ${environmentName} so GitHub Actions records the matching HYPERVIBE_APPLIED_SPEC_HASH.`,
      command: `hv_plan env=${JSON.stringify(environmentName)}`,
    },
  ];
  if (options?.includeRollbackOption) {
    list.push({
      label: `Roll back ${environmentName} to a prior release`,
      effect: 'Uses Hypervibe’s verified rollback flow instead of dispatching a forward deploy.',
      command: `hv_rollback env=${JSON.stringify(environmentName)}`,
    });
  }
  return { kind: 'policy', options: list };
}

export function removedPushDeployResolutions(
  environmentName: string,
  planId: string,
  options?: {
    hasPromoteFrom?: boolean;
    confirmActions?: string[];
  }
): CommandResolutions {
  const list: ResolutionOption[] = [];
  if (!options?.hasPromoteFrom) {
    list.push({
      label: `Keep automatic push deploys for ${environmentName}`,
      effect: 'Sets deploy.autoDeploy=true (and for non-production environments you can also mark production=false) so pushes continue deploying automatically.',
      command: 'hv_spec',
      specPatch: {
        environments: {
          [environmentName]: {
            deploy: { autoDeploy: true },
          },
        },
      },
    });
  }
  const confirmFlag = options?.confirmActions?.length
    ? ` confirmActions=${JSON.stringify(options.confirmActions)}`
    : '';
  list.push({
    label: `Switch ${environmentName} to manual or promoted deploys`,
    effect: 'Applies this reviewed plan as-is so the refreshed workflow stops deploying automatically on push.',
    command: `hv_apply planId=${JSON.stringify(planId)}${confirmFlag}`,
  });
  return { kind: 'policy', options: list };
}

export function dnsPlanBlockResolutions(
  environmentName: string,
  reasons: string[],
  options?: { serviceNames?: string[] }
): CommandResolutions {
  const needsDnsSpec = reasons.some((reason) => /environment\.dns/i.test(reason));
  const list: ResolutionOption[] = needsDnsSpec
    ? [
        {
          label: `Declare DNS provider and zone for ${environmentName}`,
          effect: 'Configures environment.dns in .hypervibe/spec.json so Hypervibe can review and manage DNS records for this environment.',
          command: 'hv_spec',
        },
      ]
    : [
        {
          label: 'Verify DNS connection and zone configuration',
          effect: 'Checks DNS credentials and spec settings so DNS planning can verify ownership, then re-plan.',
          command: 'hv_connections',
        },
      ];
  if (options?.serviceNames?.length) {
    list.push({
      label: `Plan independent service updates for ${environmentName}`,
      effect: 'Plans service-scoped updates without running DNS planning while DNS ownership is resolved.',
      command: `hv_plan env=${JSON.stringify(environmentName)} services=${JSON.stringify(options.serviceNames)}`,
    });
  }
  return {
    kind: needsDnsSpec ? 'missing_input' : 'policy',
    options: list,
  };
}

export function missingDelegatedInputResolutions(
  environmentName: string,
  keys: string[],
  context?: {
    credentialRequestInput?: { env: string; planId: string };
    liveKeys?: string[];
  }
): CommandResolutions {
  const options: ResolutionOption[] = [];
  if (keys.length > 0) {
    options.push({
      label: `Provide local references for ${keys.join(', ')}`,
      effect: 'Reads secret values from local .env files or a secret manager via secretRefs without pasting raw values into chat.',
      command: `hv_plan env=${JSON.stringify(environmentName)} secretRefs=${JSON.stringify(Object.fromEntries(keys.map((key) => [key, `env:${key}`])))}`,
    });
  }
  if (context?.credentialRequestInput) {
    options.push({
      label: 'Request externally owned inputs via secure owner form',
      effect: 'Creates a scoped owner handoff request for the missing external credentials.',
      command: `hv_cloud_requests env=${JSON.stringify(context.credentialRequestInput.env)} planId=${JSON.stringify(context.credentialRequestInput.planId)}`,
    });
  }
  if (context?.liveKeys?.length) {
    options.push({
      label: `Keep existing live provider value(s) for ${context.liveKeys.join(', ')}`,
      effect: 'Accepts the already-configured provider value(s) without overwriting them.',
      command: `hv_plan env=${JSON.stringify(environmentName)} acceptLiveSecrets=${JSON.stringify(context.liveKeys)}`,
    });
  }
  return { kind: 'missing_input', options };
}
