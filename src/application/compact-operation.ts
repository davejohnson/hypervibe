import { isRecord, type CommandEnvelope } from './results.js';
import { redactSensitiveString } from '../utils/redact-sensitive-string.js';

export const compactOperations = new Set(['hv_plan', 'hv_status', 'hv_apply', 'hv_deploy']);

// Omit only known detail fields. Unknown fields can carry new approval or recovery instructions.
function accessSummary(review: Record<string, unknown>) {
  const { declared, lastCloudObservation, lastSuccessfulApply, ...current } = review;
  return {
    ...current,
    ...(isRecord(lastCloudObservation) && { lastCloudObservation: { at: lastCloudObservation.at } }),
    ...(isRecord(lastSuccessfulApply) && { lastSuccessfulApply: { at: lastSuccessfulApply.at } }),
  };
}

function receiptSummary(receipt: unknown) {
  if (!isRecord(receipt) || receipt.status !== 'succeeded' || !isRecord(receipt.data)) return receipt;
  const { outcomes, ...details } = receipt.data;
  if (!isRecord(outcomes) || !Object.values(outcomes).every(value => value === 'succeeded')) return receipt;
  return { ...receipt, data: { ...details, succeeded: Object.keys(outcomes).length } };
}

function releaseSummary(result: unknown) {
  if (!isRecord(result) || result.status !== 'released') return result;
  const { releaseIdentity, resourceUid, resourceCreatedAt, taskDefinitionArn, imageUri, ...summary } = result;
  return summary;
}

/** Project a reviewed, redacted response without changing the stored evidence. */
export function compactOperation(result: CommandEnvelope, project: unknown): CommandEnvelope {
  if (!result.ok || !isRecord(result.data)) return result;
  const data: Record<string, unknown> = { ...result.data, compact: true };
  if (typeof project === 'string' && !data.project) data.project = redactSensitiveString(project);
  if (isRecord(data.accessReview)) data.accessReview = accessSummary(data.accessReview);
  if (Array.isArray(data.receipts)) data.receipts = data.receipts.map(receiptSummary);
  if (Array.isArray(data.results)) data.results = data.results.map(releaseSummary);
  return { ...result, data };
}
