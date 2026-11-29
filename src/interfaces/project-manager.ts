import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { escapeHtml } from '../application/local-paste-page.js';
import { executeProjectServiceRemovalV1, projectServiceRemovalEnrollmentSchema, projectServiceRemovalRequestSchema } from '../application/hosted/project-service-removal.js';

const configSchema = projectServiceRemovalEnrollmentSchema.omit({ actorSubject: true, cloudProjectNumber: true }).extend({
  origin: z.url().refine(value => new URL(value).protocol === 'https:' && new URL(value).origin === value),
  audience: z.string().regex(/^\/projects\/[1-9]\d*\/global\/backendServices\/[1-9]\d*$/),
}).strict();

type Config = z.infer<typeof configSchema>;
type Authenticate = (assertion: string | string[] | undefined, audience: string) => Promise<string | undefined>;
const hidden = (name: string, value: string) => '<input type="hidden" name="' + name + '" value="' + escapeHtml(value) + '">';

export function projectManagerHandler(config: Config, authenticate: Authenticate, execute = executeProjectServiceRemovalV1) {
  const { origin, audience, ...enrollment } = configSchema.parse(config);
  const formKey = randomBytes(32);
  const proof = (subject: string, fields: string[]) => createHmac('sha256', formKey).update(JSON.stringify([subject, ...fields])).digest('hex');
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    const page = (status: number, title: string, body = '') => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'
        + escapeHtml(title) + '</title><main><p>' + escapeHtml(enrollment.project + ' / ' + enrollment.environment) + '</p><h1>' + escapeHtml(title) + '</h1>' + body + '</main></html>');
    const url = new URL(req.url ?? '/', origin);
    if (url.origin !== origin || url.pathname !== '/') { page(404, 'Page unavailable'); return; }
    const actorSubject = await authenticate(req.headers['x-goog-iap-jwt-assertion'], audience);
    if (!actorSubject) { page(403, 'Sign in through the project’s Google management address'); return; }
    if (req.method === 'GET') {
      page(200, 'Review a service removal', '<form method="post">' + hidden('operation', 'plan') + hidden('proof', proof(actorSubject, ['plan']))
        + '<p><label>Service <input required name="service" maxlength="63" value="' + escapeHtml((url.searchParams.get('service') ?? '').slice(0, 63)) + '"></label></p>'
        + '<p><label>Commit <input required name="sourceRevision" maxlength="40" value="' + escapeHtml((url.searchParams.get('revision') ?? '').slice(0, 40)) + '"></label></p>'
        + '<button>Preview removal</button></form>');
      return;
    }
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
      page(403, 'Open the review in this browser'); return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 2048) { req.resume(); page(413, 'Request too large'); return; }
      chunks.push(chunk);
    }
    const fields = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const { proof: supplied, ...input } = Object.fromEntries(fields);
    if (fields.size !== Object.keys(input).length + 1 || typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied)) { page(400, 'Review the removal again'); return; }
    const request = projectServiceRemovalRequestSchema.safeParse(input.operation === 'apply' ? { ...input, confirmActions: [input.confirmActions] } : input);
    if (!request.success) { page(400, 'Check the service and commit'); return; }
    const action = request.data;
    const applyFields = (planId: string, confirm: string) => ['apply', action.service, action.sourceRevision, planId, confirm];
    const signed = action.operation === 'plan' ? ['plan'] : applyFields(action.planId, action.confirmActions[0] ?? '');
    if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(proof(actorSubject, signed)))) { page(403, 'Review the removal with your own account'); return; }
    const outcome = await execute({ ...enrollment, cloudProjectNumber: audience.split('/')[2]!, actorSubject }, action);
    if (outcome.status === 'review') {
      const target = outcome.actions[0];
      const confirm = outcome.confirmActions[0];
      page(200, 'Remove ' + target.service + '?', '<p>Deleting this Cloud Run service removes its revisions and stops it from serving traffic.</p><p><code>'
        + escapeHtml(target.nativeName) + '</code></p><p>Resource ID <code>' + escapeHtml(target.nativeUid) + '</code></p><p>Commit <code>' + escapeHtml(outcome.sourceRevision) + '</code></p>'
        + '<form method="post">' + hidden('operation', 'apply') + hidden('planId', outcome.planId) + hidden('service', target.service)
        + hidden('sourceRevision', outcome.sourceRevision) + hidden('confirmActions', confirm) + hidden('proof', proof(actorSubject, applyFields(outcome.planId, confirm)))
        + '<button>Remove ' + escapeHtml(target.service) + '</button></form>');
    } else if (outcome.status === 'removed') {
      page(200, 'Service removed', '<p>' + escapeHtml(outcome.nativeName) + '</p>');
    } else {
      page(409, outcome.status === 'unknown' ? 'Removal could not be verified' : 'This removal could not proceed',
        '<p>' + escapeHtml(outcome.code.replaceAll('_', ' ')) + '</p>');
    }
  };
}

export async function startProjectManager(configPath: string, authenticate: Authenticate, computeProject: () => Promise<{ id: string; number: string }>): Promise<void> {
  const config = configSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
  const { id: project, number } = await computeProject();
  if (project !== config.cloudProjectId || config.audience.split('/')[2] !== number || process.env.HYPERVIBE_DATA_DIR !== config.dataDirectory) {
    throw new Error('The management host must use the enrolled Google project and its dedicated private workspace.');
  }
  const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? 8080);
  const handle = projectManagerHandler(config, authenticate);
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 24576 }, (req, res) => {
    void handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(503); res.end('The management request could not be verified.'); });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, () => { server.off('error', reject); resolve(); }); });
}
