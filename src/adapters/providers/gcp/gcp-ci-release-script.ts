import { CLOUD_RUN_ORIGIN } from '../../../domain/services/release-health.js';

/**
 * The program a generated GitHub Actions release runs on Google Cloud: switch one
 * Cloud Run workload to a new image under its etag, wait for the rollout, and
 * check health; for a release command, also run the job and wait for it. It mirrors releaseImage in gcp-cloud-run.client.ts and must keep
 * the same guarantees; it is plain JavaScript because it runs in the workflow,
 * not in Hypervibe.
 */
export const RELEASE_SCRIPT = String.raw`
const [resource, image, healthPath, kind = 'services', startCommand = '-'] = process.argv.slice(2);
const token = process.env.GCP_TOKEN;
const resourceName = 'projects/' + process.env.GCP_PROJECT + '/locations/' + process.env.GCP_REGION + '/' + kind + '/' + resource;
const base = 'https://run.googleapis.com/v2/' + resourceName;
const call = async (url, init = {}) => fetch(url, { ...init, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
const isJob = kind === 'jobs';
const current = await (await call(base)).json();
const containers = ((isJob ? current.template?.template?.containers : current.template?.containers) ?? []).map((c) => ({ ...c }));
if (containers.length !== 1) throw new Error('Workload must have exactly one container.');
const authSa = process.env.HYPERVIBE_HEALTH_AUTH_SA;
let healthToken;
if (authSa) {
  if (kind !== 'services' || !healthPath || !${CLOUD_RUN_ORIGIN}.test(current.uri)) throw new Error('Expected a native Cloud Run service URL for the health check.');
  // The federated GitHub principal can impersonate the release account. Its access token cannot impersonate itself.
  const federated = process.env.HYPERVIBE_HEALTH_FEDERATED_TOKEN;
  if (!federated) throw new Error('Missing Google federation credentials for the private health check.');
  const idRes = await fetch('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + encodeURIComponent(authSa) + ':generateIdToken', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: 'Bearer ' + federated, 'Content-Type': 'application/json' },
    body: JSON.stringify({ audience: current.uri, includeEmail: true }),
  });
  if (!idRes.ok) throw new Error('Could not mint OIDC identity token for ' + healthPath + ' (HTTP ' + idRes.status + ')');
  healthToken = (await idRes.json()).token;
  if (typeof healthToken !== 'string' || !healthToken.trim()) throw new Error('IAM Credentials returned no OIDC identity token for ' + healthPath);
}
containers[0].image = image;
// Services and workers get their start command with the image ('-' keeps what is there, '' means the image's own).
if (!isJob && startCommand !== '-') {
  delete containers[0].command; delete containers[0].args;
  const command = Buffer.from(startCommand, 'base64').toString('utf8').trim();
  if (command) { containers[0].command = ['/bin/sh']; containers[0].args = ['-lc', command]; }
}
// Only the image and its start command change; the etag makes a concurrent infrastructure change fail this release instead of being overwritten.
// Jobs take the whole resource back; services accept a mask limited to the containers.
const body = isJob ? { ...current, template: { ...current.template, template: { ...current.template.template, containers } } } : { etag: current.etag, template: { containers } };
const patch = await call(isJob ? base : base + '?updateMask=template.containers', { method: 'PATCH', body: JSON.stringify(body) });
if (patch.status === 409 || patch.status === 412) throw new Error('The workload changed while releasing. Nothing was overwritten; re-run this workflow.');
if (!patch.ok) throw new Error('Cloud Run rejected the release (HTTP ' + patch.status + '): ' + ((await patch.json().catch(() => ({}))).error?.message ?? 'no details'));
let operation = await patch.json();
for (let i = 0; i < 200 && !operation.done; i++) { await new Promise((r) => setTimeout(r, 3000)); operation = await (await call('https://run.googleapis.com/v2/' + operation.name)).json(); }
if (!operation.done || operation.error) throw new Error('Rollout failed: ' + (operation.error?.message ?? 'did not finish'));
const after = await (await call(base)).json();
const running = isJob ? after.template?.template?.containers?.[0]?.image : after.template?.containers?.[0]?.image;
if (current.uid && (after.uid !== current.uid || after.name !== current.name)) throw new Error('The Cloud Run workload was replaced during release.');
if (running !== image || (!isJob && after.latestReadyRevision !== after.latestCreatedRevision)) throw new Error('The new image is not active.');
// A release command (migrations) runs now on the new image and must succeed before any service is switched.
if (isJob && process.env.HYPERVIBE_RUN_JOB === '1') {
  // A run of this exact image that is still going (an earlier attempt of this workflow) is waited on, never doubled.
  const listed = await call(base + '/executions?pageSize=100');
  if (!listed.ok) throw new Error('Earlier release command runs could not be read (HTTP ' + listed.status + '), so nothing was started. Re-run this workflow. No service was switched.');
  const going = ((await listed.json()).executions ?? []).find((e) => !e.completionTime && e.template?.containers?.[0]?.image === image);
  if (going) {
    let execution = going;
    for (let i = 0; i < 360 && !execution.completionTime; i++) { await new Promise((r) => setTimeout(r, Number(process.env.HYPERVIBE_POLL_MS ?? 5000))); const polled = await call('https://run.googleapis.com/v2/' + going.name); if (polled.ok) execution = await polled.json(); }
    if (!execution.completionTime) throw new Error('The release command did not finish within 30 minutes. No service was switched.');
    if (!(execution.succeededCount > 0) || execution.failedCount > 0 || execution.cancelledCount > 0) throw new Error('The release command failed: see the job logs in Cloud Run. No service was switched.');
    console.log('Release command (already running) finished on ' + image);
    process.exit(0);
  }
  const started = await call(base + ':run', { method: 'POST', body: '{}' });
  if (!started.ok) throw new Error('The release command could not start (HTTP ' + started.status + '): ' + ((await started.json().catch(() => ({}))).error?.message ?? 'no details') + '. No service was switched.');
  let run = await started.json();
  for (let i = 0; i < 360 && !run.done; i++) { await new Promise((r) => setTimeout(r, 5000)); const polled = await call('https://run.googleapis.com/v2/' + run.name); if (polled.ok) run = await polled.json(); }
  if (!run.done) throw new Error('The release command did not finish within 30 minutes. No service was switched.');
  if (run.error || (run.response?.failedCount ?? 0) > 0) throw new Error('The release command failed: ' + (run.error?.message ?? 'see the job logs in Cloud Run') + '. No service was switched.');
  if (!((run.response?.succeededCount ?? 0) > 0)) throw new Error('The release command did not report a successful run. No service was switched.');
  console.log('Release command finished on ' + image);
  process.exit(0);
}
if (!isJob && healthPath) {
  const url = new URL(healthPath, after.uri);
  if (authSa && (after.uri !== current.uri || url.origin !== current.uri)) {
    throw new Error('The Cloud Run service URL changed during release.');
  }
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30000),
    ...(authSa ? { headers: { Authorization: 'Bearer ' + healthToken } } : {}) });
  if (response.status >= ((process.env.HYPERVIBE_HEALTH_STRICT === '1' || Boolean(authSa)) ? 400 : 500)) throw new Error(healthPath + ' returned HTTP ' + response.status);
  console.log('Health ' + healthPath + ': HTTP ' + response.status);
  if (response.status >= 300 && response.status < 400) console.log('The health check was redirected. The app response was not verified.');
}
// The receipt can identify this instance even when the Cloud Run name is reused.
if (process.env.GITHUB_OUTPUT && typeof current.uid === 'string' && /^[0-9a-f-]{36}$/i.test(current.uid) && current.uid === after.uid && current.name === resourceName && current.etag) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(process.env.GITHUB_OUTPUT, 'uid=' + current.uid + '\n');
}
console.log('Released ' + image + ' to ' + resource + (isJob ? ' (next scheduled run)' : after.uri ? ' at ' + after.uri : ''));
`.trim();
