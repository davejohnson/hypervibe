import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { LocalReviewCatalog } from '../adapters/storage/local-review-catalog.js';
import { commandSuccess } from './results.js';

/** The browser's digest binds the native plan to its owner, target and exact saved inputs. */
export async function waitForReview(planId: string, reviewDigest: string, waitSeconds: number) {
  const catalog = new LocalReviewCatalog();
  const deadline = performance.now() + waitSeconds * 1000;
  for (;;) {
    const approval = catalog.get(planId)?.approval;
    if (approval?.digest !== reviewDigest) {
      return commandSuccess({ planId, status: 'unavailable' }, { agentInstruction: { action: 'stop_and_report',
        message: 'This exact review is no longer available for approval. Check the original operation’s status before preparing a new review.' } });
    }
    if (approval.approvedAt) {
      return commandSuccess({ planId, status: 'approved' }, { agentInstruction: { action: 'continue',
        message: 'Use the original command’s browser-approved continuation for this exact plan and scope. The browser approval is sufficient.' } });
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return commandSuccess({ planId, status: 'pending' }, { agentInstruction: { action: 'continue',
        message: 'The review is still open. Repeat hv_review_wait with the same planId and reviewDigest while the user decides. Stop if they cancel.' } });
    }
    await delay(Math.min(1000, remaining));
  }
}
