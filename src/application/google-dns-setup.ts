import { buildGcpPreparationConfiguration } from '../adapters/providers/gcp/tofu/gcp-setup.backend.js';
import type { SetupAuthorization } from '../domain/plan/setup-authorization.js';
import { getGcpProjectSetupContribution, runGcpProjectSetup } from '../domain/services/gcp-project-setup.service.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { productionSource } from '../lib/production-source.js';
import { inspectGoogleDnsZone, outsideGoogleDns } from '../adapters/dns-observation/discover-zone.js';
import { publicZone, zoneRecordAccess } from '../adapters/providers/gcp/tofu/public-zone.js';
import { gcpBootstrapServiceAccountEmail } from '../adapters/providers/gcp/gcp-identities.js';
import { googleSetupOperator } from './cloud-login.js';
import type { CommandContext } from './context.js';
import { HvError } from './results.js';

const service = 'dns.googleapis.com';

async function dnsOperator(ctx: CommandContext, project: string, environment: string) {
  const operator = await googleSetupOperator(ctx, project, environment, service);
  const { client, projectId, verifyTarget } = operator;
  const observeApiEnabled = async () => {
    const state = await client.getServiceState(projectId, service);
    verifyTarget();
    if (state !== 'ENABLED' && state !== 'DISABLED') throw new HvError('PROVIDER_ERROR', 'Google could not confirm whether Cloud DNS is enabled.');
    return state === 'ENABLED';
  };
  return { ...operator, observeApiEnabled };
}

/** Turning on the API does not authorize zone creation, adoption or record changes. */
export async function prepareGoogleDnsApi(ctx: CommandContext, project: string, environment: string, authorization: SetupAuthorization) {
  const { identity, setup, projectId, deploy, observeApiEnabled } = await dnsOperator(ctx, project, environment);
  if (authorization.mode === 'preview' && await observeApiEnabled()) return { projectId, enabled: true as const };
  const configuration = buildGcpPreparationConfiguration({ gcpProjectId: projectId, deployServiceAccountEmail: deploy,
    enableApis: [service], grantRoles: [], runtimeGrantRoles: [], runtimeServiceAccountGrantRoles: [] });
  const result = await runGcpProjectSetup({
    ...setup,
    contribution: { id: 'dns-api', configuration },
    authenticationScope: canonicalJsonSha256(identity),
    authorization, observeApiEnabled,
  });
  if (!result.success) throw new HvError('PROVIDER_ERROR', result.error ?? 'Cloud DNS setup failed.');
  if (authorization.mode === 'preview') {
    if (!result.actions?.some(action => action.type !== 'noop')) {
      if (await observeApiEnabled()) return { projectId, enabled: true as const };
      throw new HvError('PROVIDER_ERROR', 'The plan has no changes but Google still reports Cloud DNS is off. Check this project again.');
    }
    if (!result.planId) throw new HvError('PROVIDER_ERROR', 'Cloud DNS setup did not return a saved review.');
    const message = 'Turn on Cloud DNS in ' + projectId + '? This creates no zones and leaves live DNS and permissions unchanged.';
    return { projectId, cloudTarget: { provider: 'gcp' as const, projectId }, message, planId: result.planId, htmlPath: result.htmlPath, actions: result.actions };
  }
  return { projectId, enabled: true as const };
}

async function dnsZoneTarget(ctx: CommandContext, project: string, environment: string) {
  const { identity, setup, projectId, token, declared, deploy, observeApiEnabled, verifyTarget } = await dnsOperator(ctx, project, environment);
  const domain = declared.googleDnsZone;
  if (!domain) throw new HvError('VALIDATION', 'Set googleDnsZone in this Google environment before requesting a DNS zone.');
  if (!await observeApiEnabled()) throw new HvError('VALIDATION', 'Enable Cloud DNS in this project first.');
  const source = productionSource.getStore();
  const observe = async () => {
    const result = await inspectGoogleDnsZone(projectId, domain, token).catch(() => {
      throw new HvError('PROVIDER_ERROR', 'Google could not verify the current DNS zones. Check the project and account.');
    });
    if (result.status === 'blocked') throw new HvError('VALIDATION', result.message);
    if (verifyTarget().declared?.googleDnsZone !== domain) throw new HvError('VALIDATION', 'The selected domain changed.');
    return result;
  };
  return { identity, setup, projectId, deploy, domain, source, observe };
}

export async function prepareDnsRecordAccess(ctx: CommandContext, project: string, environment: string,
  authorization: SetupAuthorization, scope: string) {
  const { identity, setup, projectId, deploy, domain, source, observe } = await dnsZoneTarget(ctx, project, environment);
  const zone = publicZone(projectId, domain);
  if (scope !== domain || deploy !== gcpBootstrapServiceAccountEmail(projectId) ||
      !getGcpProjectSetupContribution(setup.projectId, projectId, zone.id)) {
    throw new HvError('VALIDATION', 'Select the original Google DNS zone and its project deployment account.');
  }
  const live = await observe();
  if (live.status !== 'found' || live.zoneId !== zone.resource.name) {
    throw new HvError('VALIDATION', 'Google could not confirm the original public zone.');
  }
  const nativeId = live.providerNativeId;
  const result = await runGcpProjectSetup({
    ...setup, authorization, contribution: zoneRecordAccess(projectId, domain),
    authenticationScope: canonicalJsonSha256({ ...identity, domain, nativeId, deploy, source: source ?? null }),
    dnsRecordAccess: { domain, nativeId, projectNumber: identity.project.slice('projects/'.length), observe },
  });
  if (!result.success) throw new HvError('PROVIDER_ERROR', result.error ?? 'DNS access setup failed.');
  const actions = result.actions?.filter(action => action.type !== 'noop');
  if (authorization.mode === 'preview' && actions?.length) {
    if (!result.planId) throw new HvError('PROVIDER_ERROR', 'Google DNS access needs a saved review.');
    const message = 'Allow ' + deploy + ' to read and change DNS records in ' + domain + '? This leaves traffic and nameservers unchanged.';
    return { projectId, cloudTarget: { provider: 'gcp' as const, projectId }, domain, message, planId: result.planId, htmlPath: result.htmlPath, actions };
  }
  return { projectId, domain, enabled: true as const };
}

export async function reviewDnsZone(ctx: CommandContext, project: string, environment: string, authorization: SetupAuthorization) {
  const { identity, setup, projectId, domain, source, observe } = await dnsZoneTarget(ctx, project, environment);
  const { id, configuration, resource } = publicZone(projectId, domain);
  const previous = getGcpProjectSetupContribution(setup.projectId, projectId, id);
  const live = await observe();
  if (live.status === 'found' && (!previous || live.zoneId !== resource.name)) {
    throw new HvError('VALIDATION', 'A DNS zone already exists for this domain. Check it before selecting it for records.');
  }
  const delegation = live.status === 'found' && authorization.mode === 'preview' ? undefined : await outsideGoogleDns(domain).catch(() => {
    throw new HvError('VALIDATION', 'Verify that another DNS provider still serves this domain before creating an empty Google zone.');
  });
  const result = await runGcpProjectSetup({
    ...setup, authorization, contribution: { id, configuration },
    authenticationScope: canonicalJsonSha256({ ...identity, domain, delegation, source: source ?? null }),
    publicZoneReview: { domain, projectNumber: identity.project.slice('projects/'.length), observe: async () => {
      const zone = await observe();
      if (zone.status === 'absent' && canonicalJsonSha256(await outsideGoogleDns(domain)) !== canonicalJsonSha256(delegation)) {
        throw new HvError('VALIDATION', 'The public nameservers changed. Review this domain again.');
      }
      return zone;
    } },
  });
  if (!result.success) throw new HvError('PROVIDER_ERROR', result.error ?? 'DNS setup failed.');
  const actions = (result.actions ?? []).filter(a => a.type !== 'noop').map(({ metadata: _metadata, ...action }) => action);
  const target = { scope: 'dns-zone', environment, projectId, domain, actions };
  if (authorization.mode === 'preview' && result.planId && actions.length) {
    return { ...target, planId: result.planId, htmlPath: result.htmlPath };
  }
  const checked = await observe();
  if (checked.status !== 'found' || checked.zoneId !== resource.name) throw new HvError('PROVIDER_ERROR', 'Google did not confirm the requested zone.');
  return { ...target, status: 'verified', zoneId: checked.zoneId, nameservers: checked.nameservers, delegation: checked.delegation };
}
