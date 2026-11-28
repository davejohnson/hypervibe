import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import { parseHostingBindings } from '../domain/ports/hosting.port.js';
import { detectProviderName, fetchProviderLogs } from '../domain/services/provider-logs.service.js';

const eventPattern = /^hv\.trace ([a-f0-9-]{36}) (received|queued|worker-started|worker-failed|worker-completed|provider-accepted|provider-rejected|delivered|delivery-failed) ([1-9]\d{0,5})$/;
type TraceEvent = { service: string; at: string; stage: string; attempt: number };

/** Return only the marker's fixed vocabulary. Free-form logs never enter the trace. */
export async function traceRequest(project: Project, environment: Environment, reference: string) {
  const bindings = parseHostingBindings(environment);
  const provider = detectProviderName(project.defaultPlatform, bindings.provider);
  const events: TraceEvent[] = [];
  const coverage = [];
  for (const service of Object.keys(bindings.services ?? {}).sort()) {
    try {
      const { logs, window } = await fetchProviderLogs(provider, project, environment, service, 500);
      for (const log of logs) {
        const match = !log.truncated && eventPattern.exec(log.message);
        if (!match || match[1] !== reference || !Number.isFinite(Date.parse(log.timestamp))) continue;
        events.push({ service, at: new Date(log.timestamp).toISOString(), stage: match[2]!, attempt: Number(match[3]) });
      }
      coverage.push({ service, state: 'searched', entriesRead: logs.length, window });
    } catch {
      coverage.push({ service, state: 'unavailable' });
    }
  }
  events.sort((a, b) => a.at.localeCompare(b.at));
  const terminal = events.filter(e => e.stage === 'delivered' || e.stage === 'delivery-failed');
  const outcomes = new Set(terminal.map(e => e.stage));
  return { source: 'request', provider, environment: environment.name, reference, events, lastObserved: events.at(-1) ?? null,
    delivery: outcomes.size === 1 ? terminal[0]!.stage : 'unknown', coverage,
    evidence: 'App-reported events for this exact reference in up to 500 recent entries per bound service. Missing events and unlinked provider results are unknown.' };
}
