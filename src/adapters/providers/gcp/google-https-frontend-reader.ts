import { readGcpProjectNumber } from './gcp-data.client.js';

const certificateCollections = ['dnsAuthorizations', 'certificates', 'certificateMaps'] as const;
const computeCollections = ['backendServices', 'urlMaps', 'targetHttpsProxies', 'addresses', 'forwardingRules'] as const;
const redirectCollections = ['urlMaps', 'targetHttpProxies', 'forwardingRules'] as const;
type RedirectResource = typeof redirectCollections[number];
type FrontendResource = typeof certificateCollections[number] | typeof computeCollections[number] | 'certificateMapEntries' | 'networkEndpointGroups' | 'securityPolicies';

/** Reads the fixed Google resource graph for one global HTTPS endpoint. */
export class GoogleHttpsFrontendReader {
  constructor(private readonly project: string, private readonly region: string, private readonly name: string, private readonly accessToken: string) {}

  private projectNumber?: Promise<string | undefined>;

  async matchesCertificateResource(value: string, suffix: string): Promise<boolean> {
    const name = value.replace(/^\/\/certificatemanager\.googleapis\.com\//, '');
    const project = /^projects\/([^/]+)\//.exec(name)?.[1];
    if (!project || name !== 'projects/' + project + '/locations/global/' + suffix) return false;
    if (project === this.project) return true;
    if (!/^[1-9][0-9]*$/.test(project)) return false;
    this.projectNumber ??= readGcpProjectNumber(this.accessToken, this.project);
    const number = await this.projectNumber;
    if (!number) throw new Error('Google Cloud Resource Manager could not verify the project number for ' + this.project + '. Preserve the current DNS. Check project access and retry the preview.');
    return project === number;
  }

  async requireArmorAccess(): Promise<void> {
    const permissions = ['compute.securityPolicies.create', 'compute.securityPolicies.get', 'compute.securityPolicies.update',
      'compute.securityPolicies.use', 'compute.securityPolicies.delete', 'compute.backendServices.setSecurityPolicy'];
    const response = await fetch('https://cloudresourcemanager.googleapis.com/v3/projects/' + this.project + ':testIamPermissions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + this.accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions }), redirect: 'error', signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error('Cannot verify Cloud Armor permissions. Check the deployment account before planning.');
    const granted = (await response.json() as { permissions?: unknown }).permissions;
    const missing = permissions.filter(p => !Array.isArray(granted) || !granted.includes(p));
    if (missing.length) throw new Error('Review the deployment account’s Cloud Armor access in ' + this.project + '. Missing ' + missing.join(', ') + '.');
  }

  async read(resource: FrontendResource, name = this.name): Promise<unknown> {
    return this.get(resource, name);
  }

  async readRedirect(resource: RedirectResource): Promise<unknown> {
    return this.get(resource, this.name + '-http');
  }

  private async get(resource: FrontendResource | RedirectResource, name: string): Promise<unknown> {
    const cert = 'https://certificatemanager.googleapis.com/v1/projects/' + this.project + '/locations/global/';
    const compute = 'https://compute.googleapis.com/compute/v1/projects/' + this.project + '/';
    let url: string;
    switch (resource) {
      case 'certificateMapEntries': url = cert + 'certificateMaps/' + this.name + '/certificateMapEntries/' + name; break;
      case 'networkEndpointGroups': url = compute + 'regions/' + this.region + '/networkEndpointGroups/' + name; break;
      case 'dnsAuthorizations': case 'certificates': case 'certificateMaps': url = cert + resource + '/' + name; break;
      default: url = compute + 'global/' + resource + '/' + name;
    }
    const response = await fetch(new URL(url), { headers: { Authorization: 'Bearer ' + this.accessToken }, redirect: 'error', signal: AbortSignal.timeout(12_000) });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error('The selected Google frontend could not be read (HTTP ' + response.status + '). Check its reviewed project access.');
    return await response.json() as unknown;
  }

  async allAbsent(includeRedirect: boolean): Promise<boolean> {
    const resources: FrontendResource[] = [...certificateCollections, ...computeCollections, 'certificateMapEntries', 'networkEndpointGroups'];
    return (await Promise.all([...resources.map(resource => this.read(resource)), ...(includeRedirect ? redirectCollections.map(resource => this.readRedirect(resource)) : [])])).every(value => value === undefined);
  }
}
