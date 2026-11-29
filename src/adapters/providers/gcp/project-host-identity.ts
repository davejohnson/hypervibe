import { z } from 'zod';
import type { EngineAuthentication } from '../../../domain/ports/infrastructure-engine.port.js';
import { gcpCredentialsMatchProject } from '../../../domain/services/gcp-environment-target.js';
import { CloudRunAdapter } from './cloudrun.adapter.js';

interface ProjectHostEnrollment {
  cloudProjectId: string;
  cloudProjectNumber: string;
  hostServiceAccountEmail: string;
  runtimeServiceAccountEmail: string;
}

const credential = z.object({
  access_token: z.string().min(4).max(16384).regex(/^[A-Za-z0-9._~+/-]+=*$/),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(3600),
});

async function metadata(field: string): Promise<Response> {
  const response = await fetch('http://metadata.google.internal/computeMetadata/v1/' + field, {
    headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || response.headers.get('Metadata-Flavor') !== 'Google') {
    throw new Error('Google could not verify the project management identity.');
  }
  return response;
}

export async function computeProject(): Promise<{ id: string; number: string }> {
  const [id, number] = await Promise.all(['project/project-id', 'project/numeric-project-id']
    .map(async field => (await (await metadata(field)).text()).trim()));
  return { id: id!, number: number! };
}

/** A request-scoped credential from the enrolled Compute Engine host. */
export class ProjectHostGoogleIdentity extends CloudRunAdapter {
  #bearer: string;

  private constructor(readonly projectId: string, readonly runtimeServiceAccountEmail: string, bearer: string) {
    super();
    this.#bearer = bearer;
  }

  static async verify(scope: ProjectHostEnrollment): Promise<ProjectHostGoogleIdentity> {
    const { cloudProjectId, cloudProjectNumber, hostServiceAccountEmail, runtimeServiceAccountEmail } = scope;
    if (hostServiceAccountEmail === runtimeServiceAccountEmail || !/^[1-9]\d*$/.test(cloudProjectNumber) ||
        ![hostServiceAccountEmail, runtimeServiceAccountEmail].every(client_email =>
          gcpCredentialsMatchProject({ projectId: cloudProjectId, client_email }, cloudProjectId))) {
      throw new Error('Enroll separate management and runtime service accounts owned by the Google project.');
    }
    const [{ id, number }, email] = await Promise.all([
      computeProject(), metadata('instance/service-accounts/default/email').then(async response => (await response.text()).trim()),
    ]);
    if (id !== cloudProjectId || number !== cloudProjectNumber || email !== hostServiceAccountEmail) {
      throw new Error('The Google host or its attached service account differs from the enrolled identity.');
    }
    // Name the verified account so a changed default account cannot supply this request's token.
    const response = await metadata('instance/service-accounts/' + hostServiceAccountEmail + '/token');
    const token = credential.safeParse(await response.json().catch(() => null));
    if (!token.success) throw new Error('Google did not issue a temporary project management credential.');
    return new ProjectHostGoogleIdentity(cloudProjectId, runtimeServiceAccountEmail, token.data.access_token);
  }

  override async engineAccessToken(): Promise<string> {
    return this.#bearer;
  }

  engineAuthentication(): EngineAuthentication {
    return { env: { GOOGLE_OAUTH_ACCESS_TOKEN: this.#bearer, GOOGLE_PROJECT: this.projectId }, redact: [this.#bearer] };
  }
}
