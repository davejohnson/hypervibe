const certificateCollections = ['dnsAuthorizations', 'certificates', 'certificateMaps'] as const;
const computeCollections = ['backendServices', 'urlMaps', 'targetHttpsProxies', 'addresses', 'forwardingRules'] as const;
const redirectCollections = ['urlMaps', 'targetHttpProxies', 'forwardingRules'] as const;
type RedirectResource = typeof redirectCollections[number];
type FrontendResource = typeof certificateCollections[number] | typeof computeCollections[number] | 'certificateMapEntries' | 'networkEndpointGroups';

/** Reads the fixed Google resource graph for one global HTTPS endpoint. */
export class GoogleHttpsFrontendReader {
  constructor(private readonly project: string, private readonly region: string, private readonly name: string, private readonly accessToken: string) {}

  matchesCertificateResource(value: string, nativeProject: string, suffix: string) {
    return [this.project, nativeProject].some(project => {
      const resource = 'projects/' + project + '/locations/global/' + suffix;
      return value === resource || value === '//certificatemanager.googleapis.com/' + resource;
    });
  }

  async read(resource: FrontendResource): Promise<unknown> {
    return this.get(resource, this.name);
  }

  async readRedirect(resource: RedirectResource): Promise<unknown> {
    return this.get(resource, this.name + '-http');
  }

  private async get(resource: FrontendResource | RedirectResource, name: string): Promise<unknown> {
    const cert = 'https://certificatemanager.googleapis.com/v1/projects/' + this.project + '/locations/global/';
    const compute = 'https://compute.googleapis.com/compute/v1/projects/' + this.project + '/';
    let url: string;
    switch (resource) {
      case 'certificateMapEntries': url = cert + 'certificateMaps/' + name + '/certificateMapEntries/' + name; break;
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
