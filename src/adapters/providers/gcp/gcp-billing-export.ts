import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GcpBootstrapClient } from './gcp-bootstrap.client.js';
import { billingExportSchema, type BillingExport } from '../../../domain/spec/billing-export.js';
import { billingReadMetadata, type BillingRead } from '../../../domain/plan/billing-read.contract.js';
import { summarizeCharges, type DailyCharge, type BillingReport } from '../../../domain/services/billing-report.js';

class BillingExportError extends Error { override name = 'BillingExportError'; }
const base = 'https://bigquery.googleapis.com/bigquery/v2';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const start = (end: string) => {
  const date = new Date(end);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
};
const sql = (table: string) => `SELECT DATE(usage_start_time) AS day, service.description AS service, currency,
  SUM(CAST(cost AS NUMERIC) + IFNULL((SELECT SUM(CAST(c.amount AS NUMERIC)) FROM UNNEST(credits) AS c), 0)) AS amount
FROM \`${table}\`
WHERE usage_start_time >= TIMESTAMP(@start_day) AND usage_start_time < TIMESTAMP(@end_day)
  AND project.id = @project AND billing_account_id = @account
  AND EXISTS (SELECT 1 FROM UNNEST(labels) AS label WHERE label.key = 'hv-environment' AND label.value = @environment)
GROUP BY 1, 2, 3`;

function queryConfig(input: Pick<BillingRead, 'table' | 'projectId' | 'environmentId' | 'maximumBytesBilled' | 'endExclusive'>) {
  const account = input.table.split('_').slice(-3).join('-').toUpperCase();
  const parameters = { start_day: start(input.endExclusive), end_day: input.endExclusive, project: input.projectId, account, environment: input.environmentId.toLowerCase() };
  return { query: sql(input.table), useLegacySql: false, maximumBytesBilled: String(input.maximumBytesBilled), parameterMode: 'NAMED',
    queryParameters: Object.entries(parameters).map(([name, value]) => ({ name, parameterType: { type: 'STRING' }, parameterValue: { value } })) };
}

interface Job {
  jobReference?: { projectId?: string; jobId?: string; location?: string };
  configuration?: { reservation?: string; query?: ReturnType<typeof queryConfig> };
  status?: { state?: string; errorResult?: unknown };
  statistics?: { totalBytesProcessed?: string };
}

export class GcpBillingExportReader {
  constructor(private readonly token: string, private readonly fetchImpl: typeof fetch = fetch) {}
  private async request(path: string, body?: unknown) {
    return this.fetchImpl(base + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { authorization: 'Bearer ' + this.token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }

  async identify(source: BillingExport, projectId: string, environmentId: string, endExclusive: string): Promise<BillingRead> {
    billingExportSchema.parse(source);
    const [exportProject, dataset, name] = source.table.split('.') as [string, string, string];
    const billing = await new GcpBootstrapClient({ accessToken: this.token, fetch: (url, init) => this.fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }), maxAttempts: 1, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) }).getProjectBillingInfo(projectId);
    const expectedAccount = name.split('_').slice(-3).join('-').toUpperCase();
    if (!billing?.billingEnabled || billing.billingAccountName?.toUpperCase() !== 'BILLINGACCOUNTS/' + expectedAccount) {
      throw new BillingExportError('The export does not match the Google project’s current billing account.');
    }
    const response = await this.request(`/projects/${exportProject}/datasets/${dataset}/tables/${name}?fields=tableReference,type,location,creationTime`);
    if (!response.ok) throw new BillingExportError('The connected deployment identity cannot verify the selected native billing export table.');
    const table = await response.json() as { tableReference?: { projectId?: string; datasetId?: string; tableId?: string }; type?: string; location?: string; creationTime?: string };
    const ref = table.tableReference;
    if (table.type !== 'TABLE' || ref?.projectId !== exportProject || ref.datasetId !== dataset || ref.tableId !== name) {
      throw new BillingExportError('The selected native billing export table identity could not be verified.');
    }
    const query = queryConfig({ ...source, projectId, environmentId, endExclusive });
    return billingReadMetadata.parse({ ...source, projectId, environmentId, endExclusive, operation: 'gcpBillingExportRead',
      location: table.location, tableCreated: table.creationTime, queryDigest: hash(JSON.stringify({ reservation: 'none', query })) });
  }

  async preview(review: BillingRead): Promise<string> {
    const response = await this.request(`/projects/${review.projectId}/jobs`, { jobReference: { projectId: review.projectId, location: review.location, jobId: 'hv_spend_preview_' + randomUUID().replaceAll('-', '') },
      configuration: { dryRun: true, reservation: 'none', query: queryConfig(review) } });
    if (!response.ok) throw new BillingExportError('BigQuery could not preview the export query. Check export and job access, the on-demand reservation override policy and the byte cap.');
    const bytes = ((await response.json()) as Job).statistics?.totalBytesProcessed;
    if (typeof bytes !== 'string' || !/^\d+$/.test(bytes) || BigInt(bytes) > BigInt(review.maximumBytesBilled)) throw new BillingExportError('The estimated scan is unknown or exceeds the selected byte cap.');
    return bytes;
  }

  /** Jobs.insert uses one stable native ID per reviewed plan. A lost response can be reconciled without issuing another paid query. */
  async read(review: BillingRead, planId: string, today = new Date().toISOString().slice(0, 10)): Promise<{ pending: true } | { report: BillingReport }> {
    const jobId = 'hv_spend_' + hash(planId + review.queryDigest);
    const jobs = `/projects/${review.projectId}/jobs`;
    const jobPath = jobs + '/' + jobId + '?location=' + encodeURIComponent(review.location);
    const jobRef = { projectId: review.projectId, jobId, location: review.location };
    const query = queryConfig(review);
    let response = await this.request(jobPath);
    if (response.status === 404) {
      const missing = await response.json() as { error?: { errors?: { reason?: string }[] } };
      if (!missing.error?.errors?.some(error => error.reason === 'notFound')) throw new BillingExportError('BigQuery could not confirm whether this reviewed query already exists.');
      if (review.endExclusive !== today) throw new BillingExportError('This spend plan is dated and its job does not exist. Review a new spend plan before starting a billed query.');
      response = await this.request(jobs, { jobReference: jobRef, configuration: { reservation: 'none', query } });
      if (response.status === 409) response = await this.request(jobPath);
    }
    if (!response.ok) throw new BillingExportError('BigQuery did not confirm this query. Reapply the same plan to check its existing job.');
    const job = await response.json() as Job;
    const actual = job.configuration?.query;
    if (job.jobReference?.jobId !== jobId || job.jobReference.projectId !== review.projectId || job.jobReference.location?.toLowerCase() !== review.location.toLowerCase()
      || job.configuration?.reservation !== 'none' || actual?.query !== query.query || actual.useLegacySql !== false || actual.maximumBytesBilled !== query.maximumBytesBilled
      || actual.parameterMode !== 'NAMED' || !isDeepStrictEqual(actual.queryParameters, query.queryParameters)) throw new BillingExportError('The existing BigQuery job does not match the approved query and scan cap.');
    if (job.status?.errorResult) throw new BillingExportError('The approved BigQuery query failed. Check export access and the byte cap before reviewing a new spend plan.');
    if (job.status?.state !== 'DONE') return { pending: true };

    const rows: DailyCharge[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const params = new URLSearchParams({ location: review.location, maxResults: '1000', ...(pageToken ? { pageToken } : {}) });
      const result = await this.request(`/projects/${review.projectId}/queries/${jobId}?${params}`);
      if (!result.ok) throw new BillingExportError('The complete result of the approved billing query could not be read.');
      const payload = await result.json() as { jobComplete?: boolean; jobReference?: Job['jobReference']; schema?: { fields?: { name?: string }[] };
        totalRows?: string; rows?: { f?: { v?: unknown }[] }[]; pageToken?: string };
      if (payload.jobComplete !== true || payload.jobReference?.jobId !== jobId || payload.jobReference.projectId !== review.projectId
        || !isDeepStrictEqual(payload.schema?.fields?.map(f => f.name), ['day', 'service', 'currency', 'amount'])) throw new BillingExportError('BigQuery returned an incomplete or unexpected billing result.');
      for (const row of payload.rows ?? []) {
        const cells = row.f?.map(field => field.v);
        if (!cells || cells.length !== 4 || cells.some(cell => typeof cell !== 'string' || !cell.trim())) throw new BillingExportError('BigQuery returned a malformed billing row.');
        const [day, service, currency, amount] = cells as [string, string, string, string];
        rows.push({ day, service, currency, amount: Number(amount) });
      }
      pageToken = payload.pageToken;
      if (!pageToken) {
        if (String(rows.length) !== payload.totalRows) throw new BillingExportError('The billing query returned a partial result.');
        return { report: summarizeCharges(rows, review.endExclusive, 'Google Cloud') };
      }
    }
    throw new BillingExportError('The billing report exceeded the result limit.');
  }
}
