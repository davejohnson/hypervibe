import { expect, it } from 'vitest';
import { readGcpAlarms } from '../gcp-alarms.js';

// Shapes returned by Cloud Monitoring for a real project on 2026-12-01.
const project = 'hv-app-12345678', prefix = 'app / live / ';
const policy = (id: string, displayName: string, extra: Record<string, unknown> = {}) => ({ name: `projects/${project}/alertPolicies/${id}`, displayName, enabled: true, ...extra });
function google(routes: Record<string, unknown[]>, calls: string[] = []) {
  return (async (url: string) => {
    const path = new URL(url).pathname.split(`/projects/${project}/`)[1]!;
    calls.push(path + (new URL(url).searchParams.get('filter') ? ' ' + new URL(url).searchParams.get('filter') : ''));
    const pages = routes[path];
    if (!pages) return new Response('{}', { status: 403 });
    const page = Number(new URL(url).searchParams.get('pageToken') ?? 0);
    return new Response(JSON.stringify({ ...(pages[page] as object), ...(pages[page + 1] ? { nextPageToken: String(page + 1) } : {}) }), { status: 200 });
  }) as never;
}

it('reads this environment\'s alarms and says which have an open alert', async () => {
  const calls: string[] = [];
  const read = await readGcpAlarms('token', { gcpProjectId: project, prefix }, google({
    alertPolicies: [{ alertPolicies: [policy('1', 'app / live / ticker — failed execution', { documentation: { content: 'Review the executions.' } }),
      policy('9', 'app / staging / web — HTTP 5xx response')] }, { alertPolicies: [policy('2', 'app / live / web — HTTP 5xx response'), policy('3', 'app / live / old', { enabled: false })] }],
    alerts: [{ alerts: [{ state: 'OPEN', openTime: '2026-12-01T23:25:00Z', policy: { name: `projects/${project}/alertPolicies/1` } },
      { state: 'OPEN', openTime: '2026-12-01T23:22:58Z', policy: { name: `projects/${project}/alertPolicies/1` } },
      { state: 'OPEN', openTime: '2026-12-01T23:00:00Z', policy: { name: `projects/${project}/alertPolicies/9` } },
      { state: 'CLOSED', policy: { name: `projects/${project}/alertPolicies/2` } }] }],
  }, calls));
  expect(read).toEqual([
    { name: 'ticker — failed execution', state: 'firing', since: '2026-12-01T23:22:58Z', about: 'Review the executions.' },
    { name: 'web — HTTP 5xx response', state: 'ok' }]);
  expect(calls).toEqual(['alertPolicies', 'alertPolicies', 'alerts state="OPEN"']);
});

it('reads nothing more when the environment has no alarms, and fails rather than report quiet when Google refuses', async () => {
  const calls: string[] = [];
  expect(await readGcpAlarms('token', { gcpProjectId: project, prefix }, google({ alertPolicies: [{}] }, calls))).toEqual([]);
  expect(calls).toEqual(['alertPolicies']);
  await expect(readGcpAlarms('token', { gcpProjectId: project, prefix }, google({}))).rejects.toThrow('Google alarm read failed (HTTP 403)');
  await expect(readGcpAlarms('token', { gcpProjectId: project, prefix }, google({ alertPolicies: [{ alertPolicies: [policy('1', prefix + 'x')] }] }))).rejects.toThrow('HTTP 403');
});
