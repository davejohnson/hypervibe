import { afterEach, expect, it, vi } from 'vitest';
import { googleSharedDatabaseCloud } from '../google.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['748219530611', '987654321012'])('checks the owning project of pinned secret references returned by Cloud Run (%s)', async projectNumber => {
  const project = 'fixture-project';
  const region = 'us-central1';
  const deployer = `deploy@${project}.iam.gserviceaccount.com`;
  const runtime = `app@${project}.iam.gserviceaccount.com`;
  const source = { secretId: 'copy-login', connectionName: `${project}:${region}:source` };
  const target = { secretId: 'app-login', connectionName: `${project}:${region}:target`, version: '7' };
  const ref = (name: string, secretId: string, version: string) => ({ name, valueSource: { secretKeyRef: { secret: `projects/${projectNumber}/secrets/${secretId}`, version } } });
  const jobId = 'hv-migrate-database-1a2b3c4d5e6f7890';
  const job = { name: `projects/${project}/locations/${region}/jobs/${jobId}`, uid: 'job-uid', creator: deployer,
    labels: { 'managed-by': 'hypervibe', 'hv-temporary': 'true', 'hv-transfer': 'aee974e7-9c25-4bbf-be20-250e8204a416' },
    template: { template: { serviceAccount: runtime, containers: [{ env: [{ name: 'MOVE_RESET_TARGET' }, ref('SOURCE_DATABASE_URL', source.secretId, '3'), ref('DATABASE_URL', target.secretId, target.version)] }],
      volumes: [{ cloudSqlInstance: { instances: [source.connectionName, target.connectionName] } }] } } };
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.hostname === 'run.googleapis.com' && url.pathname.endsWith('/jobs')) return Response.json({ jobs: [job] });
    if (url.href === `https://cloudresourcemanager.googleapis.com/v3/projects/${project}`) {
      return Response.json({ projectId: project, name: 'projects/748219530611' });
    }
    throw new Error('Unexpected provider request');
  }));
  const cloud = googleSharedDatabaseCloud({ token: 'test', credentials: () => ({ client_email: deployer }),
    jobs: { region, runtimeServiceAccountEmail: runtime, environmentLabel: 'staging' } });
  const found = await cloud.earlierCopyJobs!(project, source, target);
  if (projectNumber === '748219530611') expect(found).toMatchObject([{ jobId, jobUid: job.uid }]);
  else expect(found).toBeUndefined();
});
