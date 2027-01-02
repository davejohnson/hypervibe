import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CloudLoginReader } from './cloud-login.js';
import { localReviewBuild } from './local-review-build.js';
import { startLocalWebServer } from './local-web-server.js';
import { hydrateReviewReport, renderReviewDetail, renderReviewIndex } from '../presentation/local-review.js';
import { planReportPolicy, renderPlanReportHtml } from '../presentation/plan-report-html.js';
import { LocalReviewCatalog, resolveLocalReview, type ReviewArtifact } from '../adapters/storage/local-review-catalog.js';

type Catalog = Pick<LocalReviewCatalog, 'list' | 'get' | 'approve'>;
interface ReviewServerOptions {
  port: number;
  capability: string;
  dataDir?: string;
  catalog?: Catalog;
  /** Override the reported build hash (for tests). Defaults to the build loaded at server startup. */
  build?: string;
  /** Optional ambient cloud login reader used only when a plan's project has no saved login choice. */
  readCloudLogin?: CloudLoginReader;
}

function sameToken(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function linksTo(item: ReviewArtifact, other: ReviewArtifact) {
  if (item.kind === 'plan') return other.kind === 'result' && other.planId === (item.planId ?? item.id);
  return item.planId && other.kind === 'plan' && (other.planId ?? other.id) === item.planId;
}

export async function startLocalReviewServer(options: ReviewServerOptions): Promise<{ origin: string; close(): Promise<void> }> {
  const { capability } = options;
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(capability)) throw new Error('The review service requires a private link key.');
  const catalog = options.catalog ?? new LocalReviewCatalog(options.dataDir);
  // Freeze the build hash this process actually loaded in memory so an in-place rebuild on disk is detected.
  const runningBuild = options.build ?? localReviewBuild();
  const home = `/v/${capability}/`;
  const secret = randomBytes(32);
  const csrf = (id: string, digest: string) => createHmac('sha256', secret).update(JSON.stringify([id, digest])).digest('hex');

  const resolveCloudAccount = async (item: ReviewArtifact): Promise<ReviewArtifact> => {
    if (item.cloudAccount || !item.report?.cloudTarget || !options.readCloudLogin) return item;
    try {
      const login = await options.readCloudLogin(item.report.cloudTarget);
      return { ...item, cloudAccount: login };
    } catch {
      return { ...item, cloudAccount: { status: 'unknown' } };
    }
  };

  const server = await startLocalWebServer({
    port: options.port,
    referrerPolicy: 'no-referrer',
    errorMessage: 'Hypervibe could not open the saved review.',
    handle: async (ctx) => {
      if (ctx.isForeignRequest()) { ctx.sendStatus(403); return; }

      // Match the wire path exactly, so escaping, traversal and extra query data never select files.
      const probe = /^\/health\?challenge=([a-f0-9]{32})$/.exec(ctx.rawUrl);
      if (probe && ctx.method === 'GET') {
        const proof = createHmac('sha256', capability).update(probe[1]).digest('hex');
        // The build and process let a different Hypervibe build replace this server instead of showing its pages.
        ctx.sendJson({ proof, build: runningBuild, pid: process.pid });
        return;
      }
      const route = /^\/v\/([A-Za-z0-9_-]{32,128})(?:\/(?:r\/([A-Za-z0-9_-][\w.-]{0,255})(?:\/(report|approve))?)?)?$/.exec(ctx.rawUrl);
      if (!route || !sameToken(route[1], capability)) { ctx.sendStatus(404); return; }
      const [, , id, action] = route;
      const method = action === 'approve' ? 'POST' : 'GET';
      if (ctx.method !== method) { ctx.sendStatus(405, { Allow: method }); return; }
      if (action === 'approve' && !ctx.hasExactOrigin()) { ctx.sendStatus(403); return; }
      if (!id) {
        const rendered = renderReviewIndex(catalog.list(), home);
        ctx.sendHtml(rendered.html, rendered.csp);
        return;
      }
      const all = action ? undefined : catalog.list();
      let item = all ? resolveLocalReview(all, id) : catalog.get(id);
      if (all && item?.kind === 'plan') item = catalog.get(item.id);
      if (!item) { ctx.sendStatus(404); return; }
      const routePath = home + 'r/' + id;
      if (action === 'report') {
        const hydrated = hydrateReviewReport(await resolveCloudAccount(item));
        if (!hydrated) { ctx.sendStatus(404); return; }
        // Existing full-report links still open as standalone read-only documents.
        ctx.sendHtml(
          renderPlanReportHtml(hydrated, { localReview: true }),
          `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'; ${planReportPolicy}`,
          200,
          { 'X-Frame-Options': 'SAMEORIGIN' },
        );
        return;
      }
      const approval = item.kind === 'plan' ? item.approval : undefined;
      if (action === 'approve') {
        if (!approval) { ctx.sendStatus(409); return; }
        const form = await ctx.readForm(1024);
        const digest = form?.get('digest');
        if (!digest || !sameToken(form?.get('csrf') ?? '', csrf(item.id, digest))) { ctx.sendStatus(403); return; }
        if (digest !== approval.digest) { ctx.sendStatus(409); return; }
        try { if (!approval.approvedAt) catalog.approve(item.id, digest); }
        catch { ctx.sendStatus(409); return; }
        ctx.sendStatus(204);
        return;
      }
      const related = all?.filter(other => linksTo(item, other)) ?? [];
      const rendered = renderReviewDetail(await resolveCloudAccount(item), home, routePath, related, approval && !approval.approvedAt ? csrf(item.id, approval.digest) : undefined);
      ctx.sendHtml(rendered.html, rendered.csp);
    },
  });

  return { origin: server.origin, close: server.close };
}
