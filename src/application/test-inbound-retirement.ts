import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { getDb } from '../adapters/db/sqlite.adapter.js';
import { SendGridApiError, type SendGridAdapter } from '../adapters/providers/sendgrid/sendgrid.adapter.js';
import { ConvergeExecutor, type PlanRunDocument } from '../domain/plan/converge.executor.js';
import { TEST_INBOUND_OWNER, testInboundReceipt, type testInboundReview } from '../domain/plan/test-inbound-email.js';
import { retirementAction, retirementJournal, retirementLocks, retirementOperation, retiringMxReason, retirementReview, type RetirementReview, type replacementDelivery } from '../domain/plan/test-inbound-retirement.js';
import { engineSegmentOf } from '../domain/ports/infrastructure-engine.port.js';
import { observeEngineDomainOrigin } from '../domain/services/domain-target.service.js';
import { environmentSpecSchema, type EnvironmentSpec } from '../domain/spec/spec.schema.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { CommandContext } from './context.js';
import { hasOwnedDnsRecords, prepareDnsEnginePlan, readDnsOwnedRecords, testInboundDnsAttemptPending, testInboundDnsRetired, verifyTestInboundRemovalPayload, type DnsPlanDescriptor } from './dns-engine.js';
import { persistDnsPlanRun } from './dns-hosting.js';
import { InboundObservationError, observeTestInbound, observeRetiredInboxAuthority, stopInbound, type TestInboundParams } from './test-inbound-email-observation.js';

type Delivery = z.infer<typeof replacementDelivery>;
const issue = (e: unknown) => e instanceof InboundObservationError ? e.message : 'The exact account, native receiver, DNS inventory or ownership receipt could not be verified. Keep both receivers.';
const same = isDeepStrictEqual;

async function readRoute(adapter: SendGridAdapter, host: string) {
  const accountRoutes = z.array(z.object({ hostname: z.string().min(1) }).passthrough()).parse(await adapter.listInboundParseWebhooks());
  const matches = z.array(z.object({ hostname: z.string().min(1), url: z.string().url(), spam_check: z.boolean(), send_raw: z.boolean(),
    security_policy: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional() })).parse(accountRoutes.filter(r => r.hostname.toLowerCase() === host));
  const route = await adapter.readInboundParseForCreation(host);
  if (matches.length !== (route ? 1 : 0) || route && (matches[0]!.url !== route.url || matches[0]!.spam_check !== route.spam_check
    || matches[0]!.send_raw !== route.send_raw || matches[0]!.security_policy && route.security_policy && matches[0]!.security_policy !== route.security_policy)) {
    return stopInbound('The SendGrid account list and exact route disagree. Keep the existing receiver.');
  }
  return route ? { ...route, policy: route.security_policy ?? matches[0]?.security_policy ?? null } : null;
}

/** Use the last real declaration only for a receiver whose Google teardown was recorded.
 * This reconstructs DNS planning context without adding the old app back to desired state. */
export function retiredInboxEnvironment(source: Environment) {
  const marker = z.object({ tornDownAt: z.string().datetime() }).safeParse(source.platformBindings.gcp);
  if (!marker.success || source.platformBindings.provider !== 'cloudrun'
    || Object.keys(source.platformBindings.services ?? {}).length || Object.keys(source.platformBindings.engine ?? {}).length) return;
  const row = getDb().prepare(`SELECT e.value AS declaration FROM project_specs s, json_each(s.document, '$.environments') e
    WHERE s.project_id=? AND e.key=? AND s.created_at<=? ORDER BY s.revision DESC LIMIT 1`).get(source.projectId, source.name, marker.data.tornDownAt) as { declaration: string } | undefined;
  const previous = row && environmentSpecSchema.safeParse(JSON.parse(row.declaration));
  if (previous?.success && previous.data.production === false && previous.data.hosting.provider === 'cloudrun') {
    return { spec: previous.data, tornDownAt: marker.data.tornDownAt };
  }
}

async function observeReplacement(ctx: CommandContext, p: TestInboundParams, source: Environment, spec: EnvironmentSpec,
  old: z.infer<typeof testInboundReview>, delivery: Delivery) {
  const replacement = await observeTestInbound(ctx, { ...p, environmentName: delivery.environment });
  const next = replacement.review;
  const publishedAt = ctx.repos.runs.latestTestInboxMxConfirmation(p.project.id, next.targetId, next.hostname);
  if (!publishedAt || Date.parse(delivery.receivedAt) < publishedAt.getTime()) return stopInbound('Record a successful synthetic delivery after the replacement MX was confirmed in this profile.');
  if (!replacement.receipt || !replacement.ownedMx || !replacement.published || !replacement.publicReady || delivery.hostname !== next.hostname || delivery.callback !== next.callback
    || Date.parse(delivery.receivedAt) > Date.now() || next.hostname === old.hostname || next.targetId === old.targetId || next.targetFingerprint === old.targetFingerprint
    || next.callback === old.callback || next.parent !== old.parent || next.authorizationId !== old.authorizationId || next.sendgridId !== old.sendgridId
    || next.dnsId !== old.dnsId || next.zoneFingerprint !== old.zoneFingerprint || !same(next.zone, old.zone)) {
    return stopInbound('Establish a separate working receiver under the same verified SendGrid parent and Cloudflare zone and record actual synthetic delivery to its exact callback.');
  }
  const native = await observeEngineDomainOrigin(p.project, source, spec, old.hostname, old.service, true);
  if (native.state !== 'ready' || !native.target || native.target.targetFingerprint !== old.targetFingerprint || new URL(old.callback).origin !== native.target.origin) {
    return stopInbound('The original selected service and its native callback could not be verified. Keep the old route.');
  }
  return { authority: replacement, transition: { replacement: next, delivery } };
}

async function observe(ctx: CommandContext, p: TestInboundParams, delivery: Delivery | 'discard') {
  const source = ctx.repos.environments.findByProjectAndName(p.project.id, p.environmentName);
  const declared = p.spec.environments[p.environmentName];
  const retired = source && !declared && delivery === 'discard' ? retiredInboxEnvironment(source) : undefined;
  const spec = declared ?? retired?.spec;
  if (!source || !spec || spec.production !== false || spec.hosting.provider !== 'cloudrun'
    || (delivery === 'discard' ? !retired : !!spec.inboundTestEmail || delivery.environment === source.name)) {
    return stopInbound('Select a retired Google staging receiver for permanent removal, or supply the delivery receipt for its replacement.');
  }
  const original = testInboundReceipt.safeParse(source.platformBindings.testInboundEmail);
  if (!original.success) return stopInbound('The selected environment has no readable original test inbox receipt.');
  const old = original.data.review;
  if (old.projectId !== p.project.id || old.environment !== source.name || old.targetId !== source.id || !old.hostname.endsWith('.' + old.parent)
    || Object.values(p.spec.environments).some(env => [env.domain, env.email.inbound?.hostname, env.inboundTestEmail?.hostname, env.edgeDomain?.hostname,
      ...(env.domains ?? []).map(extra => extra.domain)].some(host => host?.toLowerCase() === old.hostname))) {
    return stopInbound('The original test hostname or environment is still declared for mail or hosting, or its recorded identity differs.');
  }
  const journal = source.platformBindings.testInboundRetirement === undefined ? undefined : retirementJournal.parse(source.platformBindings.testInboundRetirement);
  const observed = delivery === 'discard'
    ? { authority: await observeRetiredInboxAuthority(ctx, p, old), transition: { delivery, tornDownAt: retired!.tornDownAt } }
    : await observeReplacement(ctx, p, source, spec, old, delivery);
  const { authority } = observed;
  let accountId: number;
  try { accountId = await authority.adapter.readAccountId(); }
  catch { return stopInbound('SendGrid GET /user/username must confirm the numeric account ID before retiring an existing test receiver. Check the existing connection’s read access.'); }
  const route = await readRoute(authority.adapter, old.hostname);
  if (route ? route.url !== old.callback || route.spam_check !== true || route.send_raw !== false : journal?.stage !== 'delete-submitted') {
    return stopInbound('The old test route is absent or its native callback or parsing settings changed. Preserve the existing settings.');
  }
  if (authority.hasDependentDnsRecords(old.hostname)) return stopInbound('Another DNS name is below the old test hostname or points to it. Keep the receiver until those names have moved.');
  const exact = authority.recordsAt(old.hostname);
  const owned = readDnsOwnedRecords(ctx, source, TEST_INBOUND_OWNER);
  const saved = owned[0] ?? journal?.review;
  if (!saved || owned.length > 1 || owned[0] && (owned[0].name !== old.hostname || owned[0].type !== 'MX' || owned[0].retainedOnly)
    || exact.length > 1 || exact[0] && (exact[0].type !== 'MX' || exact[0].content.toLowerCase().replace(/\.$/, '') !== 'mx.sendgrid.net' || exact[0].priority !== 10
      || exact[0].ttl !== 300 || exact[0].proxied === true || old.zone.zoneId + '/' + exact[0].id !== saved.nativeId)) {
    return stopInbound('The old hostname does not have its exact isolated Cloudflare MX and matching owned record ID. Keep its mail routing.');
  }
  if (exact.length && testInboundDnsAttemptPending(source)) return stopInbound('An interrupted DNS operation still has a live old MX. The previous deletion outcome must be resolved before another mutation.');
  const publicMx = await authority.query(old.hostname, 15);
  const absent = publicMx.status === 'known' && publicMx.code === 3 && !publicMx.answers.length;
  const published = publicMx.status === 'known' && publicMx.code === 0 && publicMx.answers.filter(a => a.type !== 46).length === 1
    && publicMx.answers.some(a => a.type === 15 && a.name.toLowerCase().replace(/\.$/, '') === old.hostname && /^10 mx\.sendgrid\.net\.?$/i.test(a.data));
  if (exact.length ? !published || !owned[0] : !journal || !absent) return stopInbound('Wait for public DNS and the exact Cloudflare inventory to confirm the current old MX stage.');
  const review = retirementReview.parse({ original: original.data, ...observed.transition, accountId, address: saved.address, nativeId: saved.nativeId,
    securityPolicy: route ? route.policy : journal?.review.securityPolicy });
  if (journal && !same(journal.review, review)) return stopInbound('The account, old route, replacement, or delivery evidence changed since the first retirement approval. Use the original evidence and verify the provider identities.');
  if (!exact.length && !owned.length && !testInboundDnsRetired(ctx, source)) return stopInbound('The isolated MX state does not have a completed removal receipt.');
  return { source, spec, journal, review, adapter: authority.adapter, dns: authority.dns, mxPresent: exact.length === 1, dnsPending: hasOwnedDnsRecords(source, TEST_INBOUND_OWNER), route };
}

export async function planTestInboundRetirement(ctx: CommandContext, p: TestInboundParams, delivery: Delivery | 'discard') {
  try {
    const target = ctx.repos.environments.findByProjectAndName(p.project.id, p.environmentName);
    if (target && !Object.hasOwn(target.platformBindings, 'testInboundEmail') && !Object.hasOwn(target.platformBindings, 'testInboundRetirement')
      && !Object.hasOwn(target.platformBindings, 'dnsEngine_test-inbound-email')) {
      const receipt = ctx.repos.runs.confirmedTestInboxRetirement(p.project.id, target.id);
      const completed = retirementReview.safeParse(receipt?.result?.review).data;
      if (completed && same(completed.delivery, delivery)) return { state: 'retirement_recorded', environmentName: target.name, actions: [], confirmActions: [] };
    }
    const current = await observe(ctx, p, delivery);
    const { source, review, dns, journal } = current;
    if (current.mxPresent || current.dnsPending) {
      if (!current.route || journal?.stage === 'delete-submitted') return stopInbound('The previously submitted deletion needs independent observation. Keep both receivers.');
      const reconcile = !current.mxPresent;
      const prepared = await prepareDnsEnginePlan({ ctx, project: p.project, environment: source, environmentSpec: { ...current.spec, domain: review.original.review.hostname,
        dns: { provider: 'cloudflare', zone: dns.zone, connectionScope: dns.connectionScope, policy: { proxy: 'off' } } },
        owner: TEST_INBOUND_OWNER, domain: review.original.review.hostname, records: [], remove: true });
      if (prepared.blocked?.length) return { blocked: prepared.blocked };
      const [action] = prepared.actions;
      if (prepared.actions.length !== 1 || !action || !action.verified || !prepared.descriptor
        || !verifyTestInboundRemovalPayload(ctx, prepared.descriptor, review.original.review, review.nativeId, reconcile)
        || (reconcile ? action.metadata?.operation !== 'dnsOwnershipReconcile' : action.type !== 'destroy' || !same(engineSegmentOf(action)?.addresses, [review.address]))) {
        return stopInbound('The saved engine plan does not exclusively remove the exact owned old MX or reconcile its previously approved removal.');
      }
      action.requiresConfirm = true;
      action.reason = retiringMxReason(review, reconcile);
      const saved = persistDnsPlanRun(ctx, { project: p.project, environment: source, environmentName: source.name, specRevision: p.specRevision,
        prepared, source: { kind: 'test-inbound-retirement', review, reconcile } });
      return 'blocked' in saved ? saved : { ...saved, state: reconcile ? 'mx_reconciliation' : 'mx_retirement' };
    }
    if (current.route && journal?.stage === 'delete-submitted') return stopInbound('A previous deletion has no confirmed outcome and the setting still exists. Preserve it; a second deletion is unsafe.');
    const step = current.route ? 'delete' : 'record-absence';
    const action = retirementAction(review, step);
    const doc: PlanRunDocument = { kind: 'hv_plan', scope: 'test-inbound-retirement', actions: [action], environmentName: source.name,
      specRevision: p.specRevision, lockEnvironmentIds: retirementLocks(review), observedFingerprint: null };
    const plan = ctx.repos.runs.create({ projectId: p.project.id, environmentId: source.id, type: 'plan', plan: doc });
    ctx.repos.runs.updateStatus(plan.id, 'succeeded');
    return { state: step, environmentName: source.name, actions: [action], planRunId: plan.id, confirmActions: [action.id] };
  } catch (error) { return { blocked: [issue(error)] }; }
}

export async function verifyRetiringMx(ctx: CommandContext, p: TestInboundParams, source: Record<string, unknown>, descriptor: DnsPlanDescriptor) {
  const review = retirementReview.parse(source.review);
  const current = await observe(ctx, p, review.delivery);
  if (!current.route || current.journal?.stage === 'delete-submitted' || !same(current.review, review) || current.mxPresent === source.reconcile
    || !verifyTestInboundRemovalPayload(ctx, descriptor, review.original.review, review.nativeId, source.reconcile === true)) return stopInbound('The source, replacement or exact MX retirement changed after review.');
  if (!current.journal && !ctx.repos.environments.replacePlatformBindingsIfUnchanged(current.source, { ...current.source.platformBindings,
    testInboundRetirement: { stage: 'mx-approved', review } })) return stopInbound('The old test receiver changed before its MX approval could be saved.');
}

function finish(ctx: CommandContext, source: Environment, review: RetirementReview, applyRunId: string) {
  if (!testInboundDnsRetired(ctx, source)) return stopInbound('The old MX ownership receipt changed. Preserve the route deletion receipt.');
  const bindings = { ...source.platformBindings };
  delete bindings.testInboundRetirement;
  delete bindings.testInboundEmail;
  delete bindings['dnsEngine_test-inbound-email'];
  getDb().transaction(() => {
    if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(source, bindings)
      || !ctx.repos.runs.addReceipt(applyRunId, { step: 'test-inbound-retired', status: 'success', timestamp: new Date().toISOString(), result: { review } })) {
      return stopInbound('The original receipts changed before the verified retirement could be recorded.');
    }
  }).immediate();
  return { success: true, message: 'The old test MX and exact SendGrid route are absent. The retirement review retains the supporting records.' };
}

export async function applyTestInboundRetirement(ctx: CommandContext, p: TestInboundParams & { planId: string; confirmActions: string[] }) {
  const executor = new ConvergeExecutor(), loaded = executor.loadPlan(p.planId);
  if ('error' in loaded) return { success: false, error: loaded.error, receipts: [] };
  const metadata = loaded.document.actions[0]?.metadata;
  const review = retirementReview.parse(metadata?.review), step = retirementOperation.parse(metadata?.step);
  if (p.project.id !== review.original.review.projectId || loaded.run.projectId !== p.project.id || loaded.run.environmentId !== review.original.review.targetId
    || p.environmentName !== review.original.review.environment) return { success: false, error: 'The retirement belongs to another environment.', receipts: [] };
  return executor.execute({ planRunId: p.planId, currentSpecRevision: p.specRevision, confirmActions: p.confirmActions, handler: async (_action, { applyRunId }) => {
    try {
      const current = await observe(ctx, p, review.delivery);
      if (!same(current.review, review) || current.mxPresent || current.dnsPending || !testInboundDnsRetired(ctx, current.source)) return stopInbound('The reviewed mail routing changed.');
      if (step === 'record-absence') {
        if (current.route || current.journal?.stage !== 'delete-submitted') return stopInbound('The previous deletion is not confirmed absent.');
        return finish(ctx, current.source, review, applyRunId);
      }
      if (current.journal?.stage !== 'mx-approved' || !current.route) return stopInbound('Deletion already submitted or route changed.');
      // The API has no conditional DELETE. Recheck immediately before reserving the single submission.
      if (await current.adapter.readAccountId() !== review.accountId || !same(await readRoute(current.adapter, review.original.review.hostname), current.route)) {
        return stopInbound('The exact account or parse setting changed immediately before deletion. Re-plan before proceeding.');
      }
      const pending = { ...current.source.platformBindings, testInboundRetirement: { stage: 'delete-submitted', review } };
      if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(current.source, pending)) return stopInbound('The retirement changed before deletion was submitted.');
      const saved = ctx.repos.environments.findById(current.source.id);
      if (!saved || !same(saved.platformBindings, pending)) return stopInbound('The submitted deletion receipt could not be verified.');
      try { await current.adapter.retireTestInboundParseWebhook(review.original.review.hostname); }
      catch (error) {
        if (error instanceof SendGridApiError && [401, 403].includes(error.status)
          && ctx.repos.environments.replacePlatformBindingsIfUnchanged(saved, current.source.platformBindings)) return stopInbound('SendGrid rejected deletion. Check existing access and review again.');
        return stopInbound('SendGrid deletion has an unknown outcome. Re-plan to verify absence. Do not repeat deletion.');
      }
      if (await readRoute(current.adapter, review.original.review.hostname)) return stopInbound('SendGrid still lists the old route. Preserve the submitted receipt.');
      return finish(ctx, saved, review, applyRunId);
    } catch (error) { return { success: false, status: 'blocked', message: issue(error) }; }
  } });
}
