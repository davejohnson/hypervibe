import { z } from 'zod';
import { canonicalJsonSha256 } from '../../../../lib/canonical-json.js';
import type { EngineConfiguration } from '../../../../domain/ports/infrastructure-engine.port.js';
import { bootstrappedProjectNumber } from './project-state-recovery.js';
import { gcpBootstrapServiceAccountEmail } from '../gcp-identities.js';

const type = 'google_dns_managed_zone';
const google = 'registry.opentofu.org/hashicorp/google';

export function publicZone(project: string, domain: string) {
  const key = 'hv-' + canonicalJsonSha256(domain).slice(0, 24);
  const address = type + '.' + key;
  const resource = { project, name: key, dns_name: domain + '.', visibility: 'public', force_destroy: false,
    description: 'Public DNS for ' + domain, deletion_policy: 'PREVENT' };
  const configuration: EngineConfiguration = {
    files: {
      'provider.tf.json': { provider: { google: [{ project }], 'google-beta': [{ project }] } },
      'project-setup.tf.json': { resource: { [type]: { [key]: { ...resource, lifecycle: { prevent_destroy: true } } } } },
    },
    resources: { [address]: { actionId: 'project-setup:' + address, kind: 'project', name: domain, billable: true, requiresConfirm: true } },
  };
  return { id: 'dns-zone-' + key, configuration, address, resource };
}

/** Define the role in the project but bind it only on this zone. The deployer cannot change IAM or delete the zone. */
export function zoneRecordAccess(project: string, domain: string) {
  const { resource, configuration } = publicZone(project, domain);
  const deploy = gcpBootstrapServiceAccountEmail(project);
  const key = resource.name;
  const roleId = 'hypervibeDns_' + key.slice(3);
  const roleAddress = 'google_project_iam_custom_role.' + key;
  const grantAddress = 'google_dns_managed_zone_iam_member.' + key;
  const permissions = ['dns.changes.create', 'dns.changes.get', 'dns.managedZones.get', 'dns.resourceRecordSets.create',
    'dns.resourceRecordSets.delete', 'dns.resourceRecordSets.get', 'dns.resourceRecordSets.list', 'dns.resourceRecordSets.update'];
  const access: EngineConfiguration = {
    files: { ...configuration.files, 'project-setup.tf.json': { resource: {
      google_project_iam_custom_role: { [key]: { project, role_id: roleId, title: 'Hypervibe DNS records ' + key.slice(3), permissions } },
      google_dns_managed_zone_iam_member: { [key]: { project, managed_zone: key, role: 'projects/' + project + '/roles/' + roleId,
        member: 'serviceAccount:' + deploy, depends_on: [roleAddress] } },
    } } },
    resources: {
      [roleAddress]: { actionId: 'project-setup:' + roleAddress, kind: 'project', name: 'DNS record permissions for ' + domain, requiresConfirm: true },
      [grantAddress]: { actionId: 'project-setup:' + grantAddress, kind: 'project', name: deploy + ' can manage records in ' + domain, requiresConfirm: true },
    },
  };
  return { id: 'dns-records-' + key, configuration: access };
}

export interface PublicZoneReview {
  domain: string;
  projectNumber: string;
  /** Read the selected account's exact live zone, failing on ambiguity. */
  observe: () => Promise<{ status: 'absent' } | { status: 'found'; zoneId: string; providerNativeId: string }>;
}

const row = z.object({ address: z.string(), type: z.string(), mode: z.string(), name: z.string(), provider_name: z.string(),
  index: z.never().optional(), deposed_key: z.never().optional(), deposed: z.never().optional(), tainted: z.literal(false).optional() });

function zoneFields(zone: ReturnType<typeof publicZone>) {
  const { project, name, dns_name } = zone.resource;
  return z.object({ project: z.literal(project), name: z.literal(name), dns_name: z.literal(dns_name),
    visibility: z.literal('public'), force_destroy: z.literal(false), deletion_policy: z.literal('PREVENT') });
}

/** Check the displayed native plan and its saved copy. No import, move or sibling operation is authorized. */
export function onlyPublicZoneCreate(raw: unknown, zone: ReturnType<typeof publicZone>) {
  const unchanged = z.object({ previous_address: z.never().optional(), address: z.string().refine(value => value !== zone.address),
    change: z.object({ actions: z.tuple([z.literal('no-op')]), importing: z.never().optional() }) });
  const create = row.extend({ mode: z.literal('managed'), type: z.literal(type), provider_name: z.literal(google),
    address: z.literal(zone.address), name: z.literal(zone.resource.name), previous_address: z.never().optional(),
    change: z.object({ actions: z.tuple([z.literal('create')]), before: z.null(), after: zoneFields(zone), importing: z.never().optional() }) });
  const plan = z.object({ resource_changes: z.array(z.union([unchanged, create])) }).safeParse(raw);
  return plan.success && plan.data.resource_changes.filter(item => item.address === zone.address).length === 1;
}

/** The project and the immutable numeric zone ID must match both Google and the saved state. */
export function publicZoneState(raw: unknown, zone: ReturnType<typeof publicZone>, number: string, nativeId?: string) {
  const { project, name } = zone.resource;
  if (bootstrappedProjectNumber(raw, project) !== number) return false;
  const state = z.object({ values: z.object({ root_module: z.object({ resources: z.array(z.object({
    address: z.string(), values: z.unknown(),
  }).passthrough()) }) }) }).safeParse(raw);
  if (!state.success) return false;
  const matches = state.data.values.root_module.resources.filter(r => r.address === zone.address);
  if (!nativeId) return matches.length === 0;
  return matches.length === 1 && row.extend({ mode: z.literal('managed'), type: z.literal(type), provider_name: z.literal(google),
    name: z.literal(name), values: zoneFields(zone).extend({ id: z.literal('projects/' + project + '/managedZones/' + name),
      managed_zone_id: z.literal(nativeId) }) }).safeParse(matches[0]).success;
}
