import { createHash } from 'node:crypto';
import { CostExplorerClient, GetCostAndUsageCommand, type GetCostAndUsageCommandInput } from '@aws-sdk/client-cost-explorer';
import type { AwsBillingRead } from '../../../domain/plan/billing-read.contract.js';
import { summarizeCharges, unknownSpend, type DailyCharge } from '../../../domain/services/billing-report.js';

function costQuery(accountId: string, environmentId: string, endExclusive: string): GetCostAndUsageCommandInput {
  const date = new Date(endExclusive);
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  return { TimePeriod: { Start: start, End: endExclusive }, Metrics: ['UnblendedCost'], Granularity: 'DAILY',
    Filter: { And: [{ Tags: { Key: 'hv-environment', Values: [environmentId.toLowerCase()] } },
      { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [accountId] } }] }, GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }] };
}

export function awsBillingReview(accountId: string, environmentId: string, endExclusive: string): AwsBillingRead {
  return { operation: 'awsCostExplorerRead', accountId, environmentId, endExclusive, maximumRequests: 4,
    queryDigest: createHash('sha256').update(JSON.stringify(costQuery(accountId, environmentId, endExclusive))).digest('hex') };
}

export async function readAwsCostExplorer(review: AwsBillingRead, credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }) {
  const client = new CostExplorerClient({ region: 'us-east-1', credentials, maxAttempts: 1 });
  const query = costQuery(review.accountId, review.environmentId, review.endExclusive);
  const rows: DailyCharge[] = [];
  let token: string | undefined;
  try {
    for (let page = 0; page < review.maximumRequests; page++) {
      const result = await client.send(new GetCostAndUsageCommand({ ...query, NextPageToken: token }), { abortSignal: AbortSignal.timeout(10_000) });
      if (!result.ResultsByTime || result.GroupDefinitions?.length !== 1 || result.GroupDefinitions[0]?.Key !== 'SERVICE'
        || result.GroupDefinitions[0]?.Type !== 'DIMENSION') return unknownSpend('AWS Cost Explorer did not return the requested daily service costs.');
      for (const day of result.ResultsByTime) {
        if (!day.TimePeriod?.Start || !day.Groups) return unknownSpend('AWS Cost Explorer returned incomplete daily costs.');
        for (const group of day.Groups) {
          const charge = group.Metrics?.UnblendedCost;
          if (group.Keys?.length !== 1 || !group.Keys[0] || !charge?.Amount?.trim() || !charge.Unit) return unknownSpend('AWS Cost Explorer returned an incomplete service charge.');
          rows.push({ day: day.TimePeriod.Start, service: group.Keys[0], currency: charge.Unit, amount: Number(charge.Amount) });
        }
      }
      token = result.NextPageToken;
      if (!token) return summarizeCharges(rows, review.endExclusive, 'AWS Cost Explorer');
    }
    return unknownSpend('AWS Cost Explorer has more results than the approved request cap. The partial total has been withheld.');
  } finally { client.destroy(); }
}
