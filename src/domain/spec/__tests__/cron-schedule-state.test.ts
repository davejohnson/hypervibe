import { describe, expect, it } from 'vitest';
import {
  assessCronScheduleStatus,
  awsCronScheduleTofuState,
  classifyGcpJobImage,
  configuredCronMode,
  desiredCronPause,
  effectiveCronScheduleState,
  gcpCronReleaseScheduleAction,
  gcpCronScheduleNeedsResume,
  gcpCronScheduleTofuPolicy,
  type ObservedCronScheduleState,
} from '../cron-schedule-state.js';

const HOLDING_DIGEST = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
const HOLDING_TAG = 'us-docker.pkg.dev/cloudrun/container/hello:latest';
const APP_IMAGE = 'us-west1-docker.pkg.dev/demo-project/app/catchup@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('cron schedule state machine', () => {
  it('verifies all invariants across the entire (cronPaused x image x liveSchedule) state space', () => {
    const desiredValues: Array<boolean | undefined> = [undefined, false, true];
    const images: Array<string | null | undefined> = [null, undefined, '', '   ', HOLDING_DIGEST, HOLDING_TAG, APP_IMAGE];
    const livePausedValues: Array<boolean | null | undefined> = [null, undefined, true, false];

    for (const cronPaused of desiredValues) {
      for (const beforeJobImage of images) {
        const imageState = classifyGcpJobImage(beforeJobImage);
        const effective = effectiveCronScheduleState(desiredCronPause(cronPaused), imageState);
        const releaseAction = gcpCronReleaseScheduleAction({ cronPaused, previousImage: beforeJobImage });

        // Invariant 2 (release half): cronPaused: true NEVER resumes a schedule on deploy/rollback.
        if (cronPaused === true) {
          expect(effective).toBe('paused-by-spec');
          expect(releaseAction).toEqual({ action: 'keep-paused' });
          expect(awsCronScheduleTofuState(cronPaused)).toBe('DISABLED');
        } else {
          expect(releaseAction).toEqual({ action: 'resume-if-paused', firstRelease: imageState === 'unreleased' });
          expect(awsCronScheduleTofuState(cronPaused)).toBe(cronPaused === false ? 'ENABLED' : undefined);
        }

        for (const beforeSchedulePaused of livePausedValues) {
          const needsResume = gcpCronScheduleNeedsResume({ cronPaused, beforeJobImage, beforeSchedulePaused });
          const policy = gcpCronScheduleTofuPolicy({ cronPaused, observedResumeNeeded: needsResume });

          // Invariant 1 (Holding-image safety): unreleased or unreadable jobs MUST NEVER be enabled by OpenTofu.
          if (imageState === 'unreleased') {
            expect(needsResume).toBe(false);
            expect(policy.paused).toBe(true);
          }

          // Invariant 2 (OpenTofu pause authority): cronPaused: true ALWAYS actively enforces paused: true.
          if (cronPaused === true) {
            expect(needsResume).toBe(false);
            expect(policy).toEqual({ mode: 'enforce-paused', paused: true, ignorePausedChanges: false });
          }

          // Invariant 3 (Reversible resume): an already-released job whose schedule is paused converges to active.
          if (cronPaused !== true && imageState === 'released' && beforeSchedulePaused === true) {
            expect(needsResume).toBe(true);
            expect(policy).toEqual({ mode: 'enforce-resumed', paused: false, ignorePausedChanges: false });
          }

          // Invariant 4 (Upgrade neutrality): omitted cronPaused on an active or unreleased job keeps release-owned policy.
          if (cronPaused === undefined && !(imageState === 'released' && beforeSchedulePaused === true)) {
            expect(needsResume).toBe(false);
            expect(policy).toEqual({ mode: 'release-owned', paused: true, ignorePausedChanges: true });
          }
        }
      }
    }
  });

  it('replays a full create -> paused first deploy -> unpause -> re-pause -> rollback -> unpause lifecycle without violating invariants', () => {
    // Model live GCP state: { jobImage, schedulePaused }.
    let jobImage: string | null = null;
    let schedulePaused: boolean | null = null;

    const applyPlan = (cronPaused: boolean | undefined) => {
      const needsResume = gcpCronScheduleNeedsResume({ cronPaused, beforeJobImage: jobImage, beforeSchedulePaused: schedulePaused });
      const policy = gcpCronScheduleTofuPolicy({ cronPaused, observedResumeNeeded: needsResume });
      if (jobImage === null) jobImage = HOLDING_DIGEST;
      if (schedulePaused === null) {
        schedulePaused = policy.paused;
      } else if (!policy.ignorePausedChanges) {
        schedulePaused = policy.paused;
      }
      return policy;
    };

    const deployImage = (cronPaused: boolean | undefined, nextImage: string) => {
      const action = gcpCronReleaseScheduleAction({ cronPaused, previousImage: jobImage });
      jobImage = nextImage;
      if (action.action === 'resume-if-paused' && schedulePaused === true) {
        schedulePaused = false;
      }
      return action;
    };

    // 1. Create a job already marked cronPaused: true.
    expect(applyPlan(true).mode).toBe('enforce-paused');
    expect(jobImage).toBe(HOLDING_DIGEST);
    expect(schedulePaused).toBe(true);

    // 2. First deploy replaces holding image with real app image while cronPaused stays true: MUST stay paused.
    expect(deployImage(true, APP_IMAGE)).toEqual({ action: 'keep-paused' });
    expect(jobImage).toBe(APP_IMAGE);
    expect(schedulePaused).toBe(true);

    // 3. Unpause by removing cronPaused (undefined) and applying plan: MUST actively resume without needing a deploy!
    expect(applyPlan(undefined).mode).toBe('enforce-resumed');
    expect(schedulePaused).toBe(false);

    // 4. Subsequent plan with omitted cronPaused is steady-state release-owned (noop).
    expect(applyPlan(undefined).mode).toBe('release-owned');
    expect(schedulePaused).toBe(false);

    // 5. Pause the running job via cronPaused: true and apply plan: MUST pause immediately.
    expect(applyPlan(true).mode).toBe('enforce-paused');
    expect(schedulePaused).toBe(true);

    // 6. Duplicate apply while paused is idempotent; deploy/rollback while paused MUST keep schedule paused.
    expect(applyPlan(true).mode).toBe('enforce-paused');
    expect(deployImage(true, APP_IMAGE.replace('aaaa', 'bbbb'))).toEqual({ action: 'keep-paused' });
    expect(schedulePaused).toBe(true);

    // 7. Unpause via explicit cronPaused: false and apply plan: MUST resume immediately.
    expect(applyPlan(false).mode).toBe('enforce-resumed');
    expect(schedulePaused).toBe(false);

    // 8. Someone manually pauses it in the console while cronPaused is false; next plan converges it back to active.
    schedulePaused = true;
    expect(applyPlan(false).mode).toBe('enforce-resumed');
    expect(schedulePaused).toBe(false);
  });

  it('assesses live scheduler status accurately across all desired and observed states', () => {
    expect(configuredCronMode({ workloadKind: 'cron', cronPaused: true })).toBe('pause-requested');
    expect(configuredCronMode({ workloadKind: 'cron', cronPaused: false })).toBe('scheduled');
    expect(configuredCronMode({ workloadKind: 'cron' })).toBe('scheduled');

    const observedStates: ObservedCronScheduleState[] = ['ENABLED', 'PAUSED', 'ABSENT', 'UNKNOWN'];
    for (const observed of observedStates) {
      const pausedDesired = assessCronScheduleStatus({ serviceName: 'catchup', cronPaused: true, observed });
      expect(pausedDesired.mode).toBe('pause-requested');
      if (observed === 'PAUSED') expect(pausedDesired.warning).toBeUndefined();
      else expect(pausedDesired.warning).toBeDefined();

      const activeDesired = assessCronScheduleStatus({ serviceName: 'catchup', cronPaused: undefined, observed, imageState: 'released' });
      expect(activeDesired.mode).toBe('scheduled');
      if (observed === 'ENABLED') expect(activeDesired.warning).toBeUndefined();
      else expect(activeDesired.warning).toBeDefined();
    }

    expect(assessCronScheduleStatus({
      serviceName: 'catchup', cronPaused: undefined, observed: 'PAUSED', imageState: 'unreleased',
    }).warning).toContain('hv_deploy');
    expect(assessCronScheduleStatus({
      serviceName: 'catchup', cronPaused: false, observed: 'PAUSED', imageState: 'released',
    }).warning).toContain('hv_plan');
    expect(assessCronScheduleStatus({
      serviceName: 'catchup', cronPaused: false, observed: 'PAUSED', imageState: 'absent',
    }).warning).toContain('was not found');
    expect(assessCronScheduleStatus({
      serviceName: 'catchup', cronPaused: false, observed: 'PAUSED', imageState: 'unknown',
    }).warning).toContain('could not verify');
    expect(assessCronScheduleStatus({
      serviceName: 'catchup', cronPaused: false, observed: 'PAUSED',
    }).warning).toContain('could not verify');
  });
});
