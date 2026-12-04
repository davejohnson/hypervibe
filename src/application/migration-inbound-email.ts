import { z } from 'zod';
import type { Project } from '../domain/entities/project.entity.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { EnvironmentSpec } from '../domain/spec/spec.schema.js';
import { dnsHostnameSchema } from '../domain/spec/dns.schema.js';
import { desiredDomainServiceName } from '../domain/services/domain-attach-policy.js';
import { observeEngineDomainOrigin } from '../domain/services/domain-target.service.js';
import { getProjectScopeHints } from '../domain/services/project-scope.js';
import { getSendGridAdapter } from '../domain/services/sendgrid-ops.service.js';
import { serviceBindingFor } from '../domain/services/spec.service.js';

const receiver = z.object({ hostname: dnsHostnameSchema, service: z.string().min(1),
  path: z.string().regex(/^\/(?!\/)[^\\?#\s]*$/u) });
export type MigrationInboundHandoff =
  | { state: 'blocked'; problem: string }
  | { state: 'public' | 'target'; hostname: string; verify: string };

/** A web route and a SendGrid Parse destination are separate. Read only the sender for this source mailbox. */
export async function migrationInboundHandoff(project: Project, source: Environment, sourceSpec: EnvironmentSpec,
  target: Environment, targetSpec: EnvironmentSpec, domain: string, web?: string): Promise<MigrationInboundHandoff | undefined> {
  if (sourceSpec.hosting.provider !== 'railway' || targetSpec.hosting.provider !== 'cloudrun') return;
  const recorded = z.object({ inbound: z.unknown().optional() }).safeParse(source.platformBindings.email);
  const retained = recorded.success ? recorded.data.inbound : undefined;
  const declared = sourceSpec.email.inbound;
  if (!declared && retained === undefined) return;
  const saved = retained === undefined ? undefined : receiver.safeParse(retained);
  if (saved && !saved.success) return { state: 'blocked', problem: 'The saved source Inbound Parse receipt is incomplete. Identify its exact mailbox and receiving service before continuing the cutover.' };
  const previous = saved?.data;
  if (previous && declared && previous.hostname !== declared.hostname.toLowerCase()) {
    return { state: 'blocked', problem: `The saved SendGrid mailbox @${previous.hostname} and the declared mailbox @${declared.hostname} differ. Reconcile both source routes before cutover.` };
  }
  const inbox = declared ?? previous!;
  const hostname = inbox.hostname.toLowerCase();
  const replacement = targetSpec.inboundTestEmail;
  const testHelp = replacement?.fromEnvironment === source.name
    ? ` If this mail is disposable, review hv_plan env="${target.name}" scope="test-inbound-email" for @${replacement.hostname}. Switch the consumers of @${hostname} and send and retrieve a test message through each changed workflow. Keep the original route available to anyone still using it. Hypervibe can create the replacement inbox. It currently has no reviewed operation to retire the old route.`
    : '';
  let actual: URL;
  try {
    const sendgrid = getSendGridAdapter([sourceSpec.domain ?? domain, ...getProjectScopeHints(project)]);
    if ('error' in sendgrid) throw new Error();
    actual = new URL((await sendgrid.adapter.getInboundParseWebhook(hostname)).url);
  } catch {
    return { state: 'blocked', problem: `Verify SendGrid read access and the current Inbound Parse destination for @${hostname} before cutover.` + testHelp };
  }
  const recipient = declared?.aliases[0] ? declared.aliases[0] + '@' + hostname : 'an existing recipient on ' + hostname;
  const deliveryCheck = `send a message to ${recipient} and verify that ${target.name} receives and processes it with the expected security settings.`;
  // Compare the complete callback, including its path. Never print sender URLs, which can carry credentials.
  const ownsDomain = desiredDomainServiceName(sourceSpec) === inbox.service;
  const destinationService = ownsDomain ? web : inbox.service;
  if (ownsDomain && web && actual.href === 'https://' + domain + inbox.path) return { state: 'public', hostname, verify:
    `Mail for @${hostname} uses ${domain} and shares its maintenance window. After forwarding starts, ${deliveryCheck}` };
  let sourceHost: string | undefined;
  try { sourceHost = new URL(String(serviceBindingFor(source, inbox.service)?.url)).hostname; } catch { /* Missing source binding. */ }
  if (actual.hostname !== sourceHost && destinationService && actual.protocol === 'https:' && !actual.username && !actual.password
    && !actual.search && !actual.hash && actual.pathname === inbox.path) {
    const google = await observeEngineDomainOrigin(project, target, targetSpec, domain, destinationService, true).catch(() => undefined);
    if (google?.state === 'ready' && google.target && actual.href === google.target.origin + inbox.path) return { state: 'target', hostname, verify: `To check the Google mailbox, ${deliveryCheck}` };
  }
  const problem = actual.hostname === sourceHost
    ? `SendGrid still delivers @${hostname} directly to the Railway service ${source.name}/${inbox.service}. Pausing it interrupts that mail.`
    : `The SendGrid destination for @${hostname} could not be matched to the receiving path on ${domain} or the verified Google service.`;
  const next = ownsDomain ? `Review hv_plan for ${source.name}. If it offers an update for @${hostname}, confirm it uses the receiving path on ${domain} and preserves the existing security settings.`
    : `Review the receiving service ${inbox.service} on ${target.name} and preserve the route's security settings when moving it.`;
  return { state: 'blocked', problem: [problem, next, 'Verify delivery through the app. Keep the source receiver available if a safe route change is unavailable.'].join(' ') + testHelp };
}
