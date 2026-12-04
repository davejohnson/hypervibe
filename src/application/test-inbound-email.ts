import { isDeepStrictEqual } from 'node:util';
import { SendGridApiError } from '../adapters/providers/sendgrid/sendgrid.adapter.js';
import { dnsRecordAddress } from '../adapters/dns/tofu/dns-engine.backend.js';
import { ConvergeExecutor, type PlanRunDocument } from '../domain/plan/converge.executor.js';
import { TEST_INBOUND_MX, TEST_INBOUND_OWNER, externalRouteMxReason, inboundCreateAction, testInboundReview, type TestInboundReview } from '../domain/plan/test-inbound-email.js';
import { engineSegmentOf } from '../domain/ports/infrastructure-engine.port.js';
import { observeTestInbound, InboundObservationError, stopInbound, type TestInboundParams } from './test-inbound-email-observation.js';
import { hasOwnedDnsRecords, prepareDnsEnginePlan, verifyTestInboundDnsPayload, type DnsPlanDescriptor } from './dns-engine.js';
import { persistDnsPlanRun } from './dns-hosting.js';
import type { CommandContext } from './context.js';

function problem(error: unknown) {
  return error instanceof InboundObservationError ? error.message : 'The public service, recorded ownership or provider observations could not be verified. Preserve the current routing.';
}
function mx(review: TestInboundReview) {
  return { key: 'inbound_mx', type: 'MX' as const, name: review.hostname, values: [TEST_INBOUND_MX], ttl: 300 };
}

export async function testInboundStatus(ctx: CommandContext, params: TestInboundParams) {
  if (!params.spec.environments[params.environmentName]?.inboundTestEmail) return undefined;
  try {
    const { review, receipt, ownedMx, published, publicReady } = await observeTestInbound(ctx, params);
    const state = !receipt ? 'route_missing' : !published || !ownedMx ? 'mx_unconfirmed' : !publicReady ? 'dns_propagation' : 'configured';
    return { hostname: review.hostname, callback: review.callback, state, applicationDelivery: 'unverified',
      ...(receipt && { routeProvenance: receipt.state === 'submitted' ? 'externally_observed' : 'creation_acknowledged',
        mxOwnership: published ? 'confirmed' : 'unconfirmed',
        ...(receipt.state === 'submitted' && !published && { reason: 'The externally managed SendGrid route matches the reviewed callback and mail settings. Run the test inbox plan to check its MX.' }) }) };
  } catch (error) { return { state: 'unverified', reason: problem(error), applicationDelivery: 'unverified' }; }
}

export async function planTestInbound(ctx: CommandContext, params: TestInboundParams) {
  try {
    const { target, targetSpec, review, receipt, retryOf, dns, ownedMx, published, publicReady, mxId } = await observeTestInbound(ctx, params);
    if (!receipt) {
      const action = inboundCreateAction(review, retryOf);
      const doc: PlanRunDocument = { kind: 'hv_plan', scope: 'test-inbound-email', environmentName: target.name, specRevision: params.specRevision,
        actions: [action], observedFingerprint: null, lockEnvironmentIds: [review.sourceId] };
      const plan = ctx.repos.runs.create({ projectId: review.projectId, environmentId: target.id, type: 'plan', plan: doc });
      ctx.repos.runs.updateStatus(plan.id, 'succeeded');
      return { state: 'route_creation', planRunId: plan.id, environmentName: target.name, actions: [action], confirmActions: [action.id] };
    }
    const external = receipt.state === 'submitted';
    const provenance = external ? { routeProvenance: 'externally_observed' as const } : {};
    const source = { kind: TEST_INBOUND_OWNER, review, ...provenance };
    if (ownedMx && !hasOwnedDnsRecords(target, TEST_INBOUND_OWNER)) return { blocked: ['The MX exists without a creation receipt. This workflow cannot adopt it.'] };
    const prepared = await prepareDnsEnginePlan({ ctx, project: params.project, environment: target, environmentSpec: { ...targetSpec,
      domain: review.hostname, dns: { provider: 'cloudflare', zone: dns.zone, connectionScope: dns.connectionScope, policy: { proxy: 'off' } } },
      domain: review.hostname, owner: TEST_INBOUND_OWNER, records: [mx(review)] });
    if (prepared.blocked?.length) return { blocked: external
      ? ['The DNS engine could not verify a safe plan for this MX. Check the Cloudflare connection, record inventory and saved DNS ownership before planning again.']
      : prepared.blocked };
    if (prepared.ready) {
      if (!published || !ownedMx) return { blocked: ['The exact Cloudflare MX ownership has not converged. Recheck the saved DNS receipt.'] };
      return { state: publicReady ? 'configured' : 'dns_propagation', ...provenance, environmentName: target.name, actions: [], confirmActions: [] };
    }
    const desiredAddress = dnsRecordAddress(review.zone, { ...mx(review), key: TEST_INBOUND_OWNER + ':inbound_mx.0', authority: { kind: 'absent' } });
    const mutations = prepared.actions.filter(action => action.type !== 'noop');
    if (mxId && hasOwnedDnsRecords(target, TEST_INBOUND_OWNER) && mutations.length === 1 && mutations[0]?.metadata?.operation === 'dnsOwnershipReconcile'
      && prepared.descriptor && verifyTestInboundDnsPayload(ctx, prepared.descriptor, review, mx(review), mxId)) {
      mutations[0].requiresConfirm = true;
      mutations[0].reason = external ? externalRouteMxReason(review, true) : `Record the confirmed Cloudflare MX identity for ${review.hostname} after an interrupted apply. This step only updates the Hypervibe receipt.`;
      const resumed = persistDnsPlanRun(ctx, { project: params.project, environment: target, environmentName: target.name, specRevision: params.specRevision,
        prepared, source: { ...source, recoverId: mxId } });
      return 'blocked' in resumed ? resumed : { ...resumed, state: 'mx_recovery', ...provenance };
    }
    if (hasOwnedDnsRecords(target, TEST_INBOUND_OWNER)) return { blocked: ['A DNS change is pending or already owned. The provider and private engine state must identify its exact MX before recovery. Another creation is not authorized.'] };
    if (mutations.length !== 1 || mutations[0]?.type !== 'create' || mutations[0].requiresConfirm !== true
      || !isDeepStrictEqual(engineSegmentOf(mutations[0])?.addresses, [desiredAddress]) || !prepared.descriptor
      || !verifyTestInboundDnsPayload(ctx, prepared.descriptor, review, mx(review))) {
      return { blocked: ['The saved DNS plan does not exclusively create this new MX. Preserve existing records.'] };
    }
    mutations[0].reason = external ? externalRouteMxReason(review, false) : `Publish MX 10 mx.sendgrid.net for ${review.hostname} in Cloudflare zone ${review.zone.zoneName}. Mail to this test hostname will be delivered to ${review.callback}.`;
    const saved = persistDnsPlanRun(ctx, { project: params.project, environment: target, environmentName: target.name, specRevision: params.specRevision,
      prepared, source });
    return 'blocked' in saved ? saved : { ...saved, state: 'mx_creation', ...provenance };
  } catch (error) { return { blocked: [problem(error)] }; }
}

export async function verifyTestInboundMx(ctx: CommandContext, params: TestInboundParams, source: Record<string, unknown>, descriptor: DnsPlanDescriptor) {
  const review = testInboundReview.parse(source.review);
  const recoverId = typeof source.recoverId === 'string' ? source.recoverId : undefined;
  if (!verifyTestInboundDnsPayload(ctx, descriptor, review, mx(review), recoverId)) return stopInbound('The saved DNS plan differs from the exact reviewed new MX.');
  const current = await observeTestInbound(ctx, params);
  const expectedReceipt = source.routeProvenance === 'externally_observed' ? 'submitted' : 'created';
  if (!isDeepStrictEqual(current.review, review) || current.receipt?.state !== expectedReceipt || current.mxId !== recoverId) return stopInbound('The callback, DNS absence or ownership differs from the reviewed MX creation.');
}

export async function applyTestInbound(ctx: CommandContext, p: TestInboundParams & { planId: string; confirmActions: string[] }) {
  const executor = new ConvergeExecutor();
  const loaded = executor.loadPlan(p.planId);
  if ('error' in loaded) return { success: false, error: loaded.error, receipts: [] };
  const actionMetadata = loaded.document.actions[0]?.metadata;
  const reviewed = testInboundReview.parse(actionMetadata?.review);
  if (p.project.id !== reviewed.projectId || loaded.run.projectId !== p.project.id || loaded.run.environmentId !== reviewed.targetId
    || p.environmentName !== reviewed.environment) return { success: false, error: 'The reviewed inbox belongs to a different environment.', receipts: [] };
  return executor.execute({ planRunId: p.planId, currentSpecRevision: p.specRevision, confirmActions: p.confirmActions, handler: async () => {
    try {
      const { target, review, receipt, retryOf, adapter } = await observeTestInbound(ctx, p);
      if (!isDeepStrictEqual(review, reviewed) || receipt || retryOf !== actionMetadata?.retryOf) return stopInbound('The mailbox identity or provider state changed since review. Run the test inbox plan again.');
      const pending = { ...target.platformBindings, testInboundEmail: { state: 'submitted', review, attemptPlanId: p.planId } };
      if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(target, pending)) return stopInbound('The pending creation could not be saved. No provider call was made.');
      const saved = ctx.repos.environments.findById(target.id);
      if (!saved || !isDeepStrictEqual(saved.platformBindings, pending)) return stopInbound('The new receipt could not be confirmed before submitting creation.');
      try { await adapter.createTestInboundParseWebhook(review.hostname, review.callback); }
      catch (error) {
        if (error instanceof SendGridApiError && [401, 403, 404].includes(error.status)
          && ctx.repos.environments.replacePlatformBindingsIfUnchanged(saved, target.platformBindings)) {
          return stopInbound('SendGrid rejected creation. Check the account’s existing access and re-plan.');
        }
        return stopInbound('SendGrid creation has no confirmed acknowledgement. Run the test inbox plan again to check the exact route and see whether its MX can be reviewed separately.');
      }
      if (!ctx.repos.environments.replacePlatformBindingsIfUnchanged(saved, { ...pending, testInboundEmail: { state: 'created', review } })) {
        return stopInbound('The creation acknowledgement could not be saved. Preserve the route and DNS.');
      }
      return { success: true, message: 'SendGrid acknowledged creation. Run the test inbox plan again to verify the route and review its new MX.' };
    } catch (error) { return { success: false, status: 'blocked', message: problem(error) }; }
  } });
}
