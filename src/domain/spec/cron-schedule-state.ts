import type { EnvironmentSpec } from './spec.schema.js';

/** The placeholder image Cloud Run workloads start on before their first release. */
export const GCP_HOLDING_IMAGE_PATTERN = /^us-docker\.pkg\.dev\/cloudrun\/container\/hello(?:[:@]|$)/;

export type CronDesiredPause = 'paused' | 'active' | 'default';
export type CronImageState = 'unreleased' | 'released';
export type CronJobImageObservation = CronImageState | 'absent' | 'unknown';
export type ObservedCronScheduleState = 'ENABLED' | 'PAUSED' | 'ABSENT' | 'UNKNOWN';
export type EffectiveCronScheduleState = 'paused-by-spec' | 'holding-paused' | 'active';

export type GcpCronScheduleTofuPolicy =
  | { mode: 'enforce-paused'; paused: true; ignorePausedChanges: false }
  | { mode: 'enforce-resumed'; paused: false; ignorePausedChanges: false }
  | { mode: 'release-owned'; paused: true; ignorePausedChanges: true };

export type GcpCronReleaseScheduleAction =
  | { action: 'keep-paused' }
  | { action: 'resume-if-paused'; firstRelease: boolean };

type CronShape = Pick<EnvironmentSpec['services'][string], 'workloadKind' | 'cronPaused'>;

/** Normalizes the spec's optional cronPaused flag into an explicit desired state. */
export function desiredCronPause(cronPaused: boolean | undefined): CronDesiredPause {
  if (cronPaused === true) return 'paused';
  if (cronPaused === false) return 'active';
  return 'default';
}

/**
 * Classifies whether a Cloud Run job already runs a released application image.
 * Missing, empty or placeholder holding images fail closed as `'unreleased'` so a
 * job that cannot execute its command is never enabled automatically.
 */
export function classifyGcpJobImage(image: string | null | undefined): CronImageState {
  const trimmed = typeof image === 'string' ? image.trim() : '';
  if (!trimmed || GCP_HOLDING_IMAGE_PATTERN.test(trimmed)) return 'unreleased';
  return 'released';
}

/** Total effective-state mapping for a scheduled job given spec intent and image state. */
export function effectiveCronScheduleState(
  desired: CronDesiredPause,
  image: CronImageState,
): EffectiveCronScheduleState {
  if (desired === 'paused') return 'paused-by-spec';
  if (image === 'unreleased') return 'holding-paused';
  return 'active';
}

/**
 * Returns true only when OpenTofu must actively resume a GCP Cloud Scheduler job
 * (`paused: false` without `ignore_changes`): the spec does not request a pause,
 * the refreshed schedule is currently paused, and the live Cloud Run job already
 * runs a real (non-holding) application image.
 */
export function gcpCronScheduleNeedsResume(params: {
  cronPaused: boolean | undefined;
  beforeJobImage: string | null | undefined;
  beforeSchedulePaused: boolean | null | undefined;
}): boolean {
  if (params.beforeSchedulePaused !== true) return false;
  const effective = effectiveCronScheduleState(
    desiredCronPause(params.cronPaused),
    classifyGcpJobImage(params.beforeJobImage),
  );
  return effective === 'active';
}

/**
 * Translates cron pause intent and refreshed resume observation into the exact
 * `google_cloud_scheduler_job` pause policy.
 *
 * - `cronPaused === true`: actively enforce `paused: true` (no `ignore_changes`).
 * - `cronPaused !== true` and `observedResumeNeeded === true`: actively enforce
 *   `paused: false` (no `ignore_changes`) to unpause an already-released job.
 * - Otherwise: emit `paused: true` with `ignore_changes: ['paused']` so new jobs
 *   stay paused on the holding image until first release and existing active jobs
 *   produce zero configuration diff on upgrade.
 */
export function gcpCronScheduleTofuPolicy(params: {
  cronPaused: boolean | undefined;
  observedResumeNeeded?: boolean;
}): GcpCronScheduleTofuPolicy {
  if (params.cronPaused === true) {
    return { mode: 'enforce-paused', paused: true, ignorePausedChanges: false };
  }
  if (params.observedResumeNeeded === true) {
    return { mode: 'enforce-resumed', paused: false, ignorePausedChanges: false };
  }
  return { mode: 'release-owned', paused: true, ignorePausedChanges: true };
}

/**
 * Decides whether a GCP job image release or rollback should switch on the Cloud
 * Scheduler trigger. A job with `cronPaused: true` is never resumed by a release.
 */
export function gcpCronReleaseScheduleAction(params: {
  cronPaused: boolean | undefined;
  previousImage: string | null | undefined;
}): GcpCronReleaseScheduleAction {
  if (params.cronPaused === true) return { action: 'keep-paused' };
  return {
    action: 'resume-if-paused',
    firstRelease: classifyGcpJobImage(params.previousImage) === 'unreleased',
  };
}

/**
 * EventBridge Scheduler `state` value for an AWS scheduled job.
 * Omitting `state` when `cronPaused` is undefined preserves identical configuration
 * for unchanged apps while defaulting to `ENABLED` in the AWS provider.
 */
export function awsCronScheduleTofuState(cronPaused: boolean | undefined): 'DISABLED' | 'ENABLED' | undefined {
  if (cronPaused === true) return 'DISABLED';
  if (cronPaused === false) return 'ENABLED';
  return undefined;
}

/** A pause in the spec is a request; live observation confirms the scheduler state. */
export function configuredCronMode(service: CronShape): 'pause-requested' | 'scheduled' {
  return service.cronPaused ? 'pause-requested' : 'scheduled';
}

export interface CronScheduleStatusAssessment {
  mode: 'pause-requested' | 'scheduled';
  schedule: ObservedCronScheduleState;
  warning?: string;
}

/** Compares desired cron pause state against live scheduler observation for `hv_status`. */
export function assessCronScheduleStatus(params: {
  serviceName: string;
  cronPaused: boolean | undefined;
  observed: ObservedCronScheduleState;
  imageState?: CronJobImageObservation;
}): CronScheduleStatusAssessment {
  const mode = params.cronPaused ? 'pause-requested' : 'scheduled';
  if (params.cronPaused === true) {
    if (params.observed === 'PAUSED') return { mode, schedule: params.observed };
    if (params.observed === 'ENABLED') {
      return {
        mode,
        schedule: params.observed,
        warning: `Scheduled job ${params.serviceName} is still enabled even though cronPaused is true. Run hv_plan scope="infrastructure" and hv_apply to pause it.`,
      };
    }
    return {
      mode,
      schedule: params.observed,
      warning: `Scheduled job ${params.serviceName}'s schedule is ${params.observed.toLowerCase()}; Hypervibe could not verify that it is paused.`,
    };
  }
  if (params.observed === 'ENABLED') return { mode, schedule: params.observed };
  if (params.observed === 'PAUSED') {
    if (params.imageState === 'unreleased') {
      return {
        mode,
        schedule: params.observed,
        warning: `Scheduled job ${params.serviceName} is paused until its first release. Run hv_deploy to release its image and switch its schedule on.`,
      };
    }
    if (params.imageState === 'released') {
      return {
        mode,
        schedule: params.observed,
        warning: `Scheduled job ${params.serviceName}'s schedule is paused. Run hv_plan scope="infrastructure" and hv_apply (or hv_deploy) to resume it.`,
      };
    }
    if (params.imageState === 'absent') {
      return {
        mode,
        schedule: params.observed,
        warning: `Scheduled job ${params.serviceName}'s schedule is paused and its Cloud Run job was not found. Run hv_plan scope="infrastructure" to inspect drift.`,
      };
    }
    return {
      mode,
      schedule: params.observed,
      warning: `Scheduled job ${params.serviceName}'s schedule is paused, and Hypervibe could not verify the job's current image. Check Cloud Run access, then run hv_plan scope="infrastructure" or hv_deploy.`,
    };
  }
  return {
    mode,
    schedule: params.observed,
    warning: `Scheduled job ${params.serviceName}'s schedule is ${params.observed.toLowerCase()}; scheduled runs may not trigger.`,
  };
}
