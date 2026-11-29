import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { parseHostingBindings } from '../domain/ports/hosting.port.js';
import { detectProviderName, fetchProviderLogs } from '../domain/services/provider-logs.service.js';
import { fetchSendGridTraceReceipt } from '../domain/services/sendgrid-ops.service.js';

const eventPattern = /^hv\.trace ([a-f0-9-]{36}) (received|queued|worker-started|worker-failed|worker-completed|provider-accepted|provider-rejected|delivered|delivery-failed) ([1-9]\d{0,5})$/;
const receiptPattern = /^hv\.trace ([a-f0-9-]{36}) sendgrid-receipt ([1-9]\d{0,5}) ([A-Za-z0-9_.=-]{1,512}) ([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
type TraceEvent = { service: string; at: string; stage: string; attempt: number };

/** Return only the marker's fixed vocabulary. Free-form logs never enter the trace. */
export async function traceRequest(project: Project, environment: Environment, reference: string, verifyReceipt = false) {
  const bindings = parseHostingBindings(environment);
  const provider = detectProviderName(project.defaultPlatform, bindings.provider);
  const events: TraceEvent[] = [];
  const coverage = [];
  const links = new Map<string, { messageId: string; nonce: string }>();
  for (const service of Object.keys(bindings.services ?? {}).sort()) {
    try {
      const { logs, window } = await fetchProviderLogs(provider, project, environment, service, 500);
      for (const log of logs) {
        if (log.truncated || !Number.isFinite(Date.parse(log.timestamp))) continue;
        const at = new Date(log.timestamp).toISOString();
        const match = eventPattern.exec(log.message);
        if (match?.[1] === reference) events.push({ service, at, stage: match[2]!, attempt: Number(match[3]) });
        const receipt = receiptPattern.exec(log.message);
        if (receipt?.[1] === reference) {
          const [, , attempt, messageId, nonce] = receipt;
          links.set(messageId + ' ' + nonce, { messageId: messageId!, nonce: nonce! });
          events.push({ service, at, stage: 'sendgrid-receipt', attempt: Number(attempt) });
        }
      }
      coverage.push({ service, state: 'searched', entriesRead: logs.length, window });
    } catch {
      coverage.push({ service, state: 'unavailable' });
    }
  }
  events.sort((a, b) => a.at.localeCompare(b.at));
  const terminal = events.filter(e => e.stage === 'delivered' || e.stage === 'delivery-failed');
  const outcomes = new Set(terminal.map(e => e.stage));
  const link = links.size === 1 ? links.values().next().value : undefined;
  const receipt = verifyReceipt && link && link.nonce !== reference
    ? await fetchSendGridTraceReceipt(project, environment, reference, link.messageId, link.nonce) : undefined;
  const receiptStatus = !verifyReceipt ? 'not_requested' : !links.size ? 'no_link' : links.size > 1 ? 'ambiguous' : receipt ? 'verified' : 'unverified';
  const lastAppEvent = events.at(-1);
  return { source: 'request', provider, environment: environment.name, reference, events,
    lastObserved: receipt && (!lastAppEvent || receipt.at >= lastAppEvent.at) ? receipt : lastAppEvent ?? null,
    appReportedDelivery: outcomes.size === 1 ? terminal[0]!.stage : 'unknown',
    delivery: receipt && receipt.stage !== 'provider-accepted' ? receipt.stage : 'unknown', receiptStatus, receipt: receipt ?? null, coverage,
    evidence: 'App events come from up to 500 recent entries per bound service. Provider delivery requires an independently read, matching receipt.' };
}
