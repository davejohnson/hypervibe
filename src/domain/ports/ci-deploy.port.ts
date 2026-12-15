import type { ApiReleaseSpec } from '../spec/spec.schema.js';
import type { ProjectRuntime } from '../spec/project-runtime.js';
import type { ConnectionSetupDetails } from '../services/connection-guidance.js';

export type BranchDeployProvider = string;
export type BranchDeployEnvironmentKind = 'development' | 'test' | 'staging' | 'production' | 'custom';

export interface BranchDeployReleaseResource {
  logicalName: string;
  workloadKind: 'web' | 'worker' | 'cron';
  providerResourceType: 'service' | 'job';
  providerResourceId: string;
}

/** Exact reviewed runtime configuration for one provider-bound workload. */
export interface BranchDeployRuntimeResource extends BranchDeployReleaseResource {
  /** Provider-confirmed lifetime identity, retained independently of bootstrap state. */
  providerResourceUid?: string;
  startCommand: string | null;
  healthCheckPath: string | null;
}

export interface BranchDeployReleaseTarget {
  scope: {
    providerProjectId?: string;
    providerEnvironmentId?: string;
    providerRegion?: string;
    providerScope?: Record<string, string>;
  };
  bindingsFingerprint: string;
  resources: BranchDeployReleaseResource[];
}

export interface CloudRunIosReleaseSource {
  environment: string;
  branch: string;
  workflowFingerprints: string[];
  resources: Array<{ service: string; serviceId: string; resourceUid: string; imageRepository: string }>;
}

export interface BranchDeployTarget {
  environmentName: string;
  cloudRunIosRelease?: CloudRunIosReleaseSource;
  api?: ApiReleaseSpec;
  kind: BranchDeployEnvironmentKind;
  branch: string;
  autoDeployOnPush: boolean;
  promoteFromEnvironment?: string;
  /** Accepted source branch whose workflow commits may produce promotion evidence. */
  promoteFromBranch?: string;
  /** Reusable workflow receiving commit_sha and opt-in package-read access. */
  promotionTests?: { workflow: string; packageReadToken?: boolean };
  /** Hosting provider used to derive the exact managed source workflow identity. */
  promoteFromProvider?: string;
  /** Exact source service set required in downloaded promotion evidence. */
  promoteFromServiceNames?: string[];
  /** Stable reviewed source program required in promotion evidence. */
  promoteFromProgramFingerprint?: string;
  /** Exact source binding contract required in promotion evidence. */
  promoteFromReleaseTarget?: BranchDeployReleaseTarget;
  /** Stable reviewed deployment program written into this target's release evidence. */
  programFingerprint?: string;
  /** Full environment contract required before this target may deploy. */
  deploymentContractFingerprint?: string;
  /** Exact current provider scope and logical-to-provider workload bindings. */
  releaseTarget?: BranchDeployReleaseTarget;
  serviceNames: string[];
  providerProjectId?: string;
  providerEnvironmentId?: string;
  /** Provider-native non-secret scope for identity checks in generated CI. */
  providerScope?: Record<string, string>;
  /** Non-secret desired hosting placement from the environment spec. */
  providerRegion?: string;
  providerServiceIds: string[];
  /** Provider-observed image locations retained in hosting service bindings. */
  providerImageUris?: string[];
  providerJobNames?: string[];
  /** Exact per-workload runtime behavior applied atomically with a CI image release. */
  runtimeResources?: BranchDeployRuntimeResource[];
  /** Pre-rollout commands and the bound runtime service whose config they inherit. */
  releaseCommands?: Array<{
    serviceName: string;
    providerServiceId?: string;
    /** Exact release job created and bound by reviewed provider apply. */
    jobName?: string;
    command: string;
  }>;
  needsServiceNames?: boolean;
  needsJobNames?: boolean;
  /** One unambiguous reviewed CMD for generated images; absent when services disagree. */
  containerStartCommand?: string;
  /** Effective project runtime for Hypervibe-generated build tooling. */
  runtime?: ProjectRuntime;
}

export interface BranchDeployWorkflow {
  template: string;
  templateName: string;
  branch: string;
  autoDeployOnPush: boolean;
  promoteFromEnvironment?: string;
  environment: string;
  path: string;
  content: string;
  companionFiles?: Array<{ path: string; content: string }>;
  review: {
    title: string;
    summary: string;
    details: string[];
    mergeEffect: string;
  };
  requiredSecrets: string[];
  requiredVariables: string[];
  /** Whether rollback can restore provider-verifiable immutable image evidence. */
  supportsImmutableRollback: boolean;
}

export interface BranchDeployStepResult {
  steps: string;
  requiredSecrets: string[];
  requiredVariables: string[];
  /** Exact immutable image expression persisted after a verified deployment. */
  releaseImageUri?: string;
  permissions?: string;
  displayName?: string;
  reviewDetails?: string[];
}

export interface CiWorkflowDiagnostic {
  connectionSetup?: ConnectionSetupDetails;
  code: string;
  severity: 'error' | 'warning';
  summary: string;
  evidence: string;
  next: string[];
}

export interface ProviderCiDeployMetadata {
  displayName: string;
  /** Opt-in migration of accepted GitHub workflow inputs for this provider only. */
  rendererRevision?: number;
  requiredSecrets: string[];
  secretCredentialKeys?: Record<string, string>;
  requiresGitHubPackagePull?: boolean;
  buildGitHubActionsSteps: (target: BranchDeployTarget) => BranchDeployStepResult;
  diagnoseWorkflowLog?: (text: string, imageKeySetup: () => ConnectionSetupDetails | undefined) => CiWorkflowDiagnostic[];
}

