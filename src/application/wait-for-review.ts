import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { LocalReviewCatalog } from '../adapters/storage/local-review-catalog.js';
import { commandSuccess } from './results.js';

/** The browser's digest binds the native plan to its owner, target and exact saved inputs. */
export async function waitForReview(planId: string, reviewDigest: string, waitSeconds: number, waitUntil?: string) {
  const catalog = new LocalReviewCatalog();
  const deadline = performance.now() + waitSeconds * 1000;
  const watchEnd = waitUntil ? Date.parse(waitUntil) : undefined;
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
    const watchRemaining = watchEnd === undefined ? Infinity : watchEnd - Date.now();
    const remaining = Math.min(deadline - performance.now(), watchRemaining);
    if (remaining <= 0) {
      if (watchEnd === undefined || watchRemaining <= 0) {
        return commandSuccess({ planId, status: 'pending' }, { agentInstruction: { action: 'stop_and_report',
          message: 'Stop waiting. The review is still open. Leave its link in chat. When the user returns, check this same review for a decision.' } });
      }
      return commandSuccess({ planId, status: 'pending', suggestedCall: {
        command: 'hv_review_wait', input: { planId, reviewDigest, waitUntil, waitSeconds: 45 },
      } }, { agentInstruction: { action: 'continue',
        message: 'While awaiting browser approval, use suggestedCall. Keep the original deadline. Stop if the user declines.' } });
    }
    await delay(Math.min(1000, remaining));
  }
}
