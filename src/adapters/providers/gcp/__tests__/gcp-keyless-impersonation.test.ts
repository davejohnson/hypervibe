import { createSign, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudRunAdapter } from '../cloudrun.adapter.js';
import { CloudSqlAdapter } from '../cloudsql.adapter.js';
import { explainGcpBootstrapError, GcpBootstrapClient } from '../gcp-bootstrap.client.js';
import { signedObjectUrl, signedObjectUrlWithIam } from '../gcp-data.client.js';
import { parseImpersonationCredential } from '../gcp-project-operator.js';
import { buildGcpBootstrapConfiguration } from '../tofu/gcp-setup.backend.js';
import * as cloudPrepareExecute from '../../../../domain/services/cloud-prepare.execute.js';

const PROJECT_ID = 'lspc-staging';
const DEPLOY_EMAIL = `hypervibe-deploy@${PROJECT_ID}.iam.gserviceaccount.com`;
const RUNTIME_EMAIL = `hypervibe-runtime@${PROJECT_ID}.iam.gserviceaccount.com`;
const UNIQUE_ID = '112233445566778899001';

function keylessCredentialsJson(): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: PROJECT_ID,
    client_email: DEPLOY_EMAIL,
    auth_mode: 'impersonation',
    service_account_unique_id: UNIQUE_ID,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GCP keyless service-account impersonation', () => {
  it('validates exact impersonation credentials and rejects mixed or malformed shapes', () => {
    expect(parseImpersonationCredential(JSON.parse(keylessCredentialsJson()))).toEqual({
      type: 'service_account',
      project_id: PROJECT_ID,
      client_email: DEPLOY_EMAIL,
      auth_mode: 'impersonation',
      service_account_unique_id: UNIQUE_ID,
    });
    expect(parseImpersonationCredential({
      ...JSON.parse(keylessCredentialsJson()),
      private_key: 'should-not-exist',
    })).toBeNull();
    expect(parseImpersonationCredential({
      ...JSON.parse(keylessCredentialsJson()),
      client_email: 'hypervibe-deploy@other-project.iam.gserviceaccount.com',
    })).toBeNull();
    expect(parseImpersonationCredential({
      ...JSON.parse(keylessCredentialsJson()),
      service_account_unique_id: 'not-numeric',
    })).toBeNull();
  });

  it('reads verified operator email from userinfo and explains org key-creation policy blocks', async () => {
    const verifiedClient = new GcpBootstrapClient({
      accessToken: 'adc-token',
      fetch: vi.fn(async (url) => {
        expect(String(url)).toBe('https://www.googleapis.com/oauth2/v2/userinfo');
        return Response.json({ email: 'dave@landseaproperty.com', verified_email: true });
      }),
      sleep: async () => {},
    });
    expect(await verifiedClient.getAuthenticatedUserEmail()).toBe('dave@landseaproperty.com');

    const unverifiedClient = new GcpBootstrapClient({
      accessToken: 'adc-token',
      fetch: vi.fn(async () => Response.json({ email: 'dave@landseaproperty.com', verified_email: false })),
      sleep: async () => {},
    });
    expect(await unverifiedClient.getAuthenticatedUserEmail()).toBeNull();

    const failedClient = new GcpBootstrapClient({
      accessToken: 'adc-token',
      fetch: vi.fn(async () => new Response('unauthorized', { status: 401 })),
      sleep: async () => {},
    });
    expect(await failedClient.getAuthenticatedUserEmail()).toBeNull();

    expect(explainGcpBootstrapError('service account key creation', {
      error: {
        status: 'FAILED_PRECONDITION',
        message: 'Key creation is not allowed on this service account. Constraint constraints/iam.disableServiceAccountKeyCreation violated.',
      },
    })).toContain('iam.disableServiceAccountKeyCreation');
  });

  it('includes iamcredentials API and token-creator bindings in keyless bootstrap configuration', () => {
    const config = buildGcpBootstrapConfiguration({
      projectId: PROJECT_ID,
      displayName: 'LSPC Staging',
      billingAccountName: 'billingAccounts/01C157-D7BFC0-8CCA62',
      deployServiceAccountEmail: DEPLOY_EMAIL,
      runtimeServiceAccountEmail: RUNTIME_EMAIL,
      region: 'northamerica-northeast2',
      orgId: '95406390600',
      operatorMember: 'user:dave@landseaproperty.com',
    });
    const setupFile = config.files['project-setup.tf.json'] as {
      resource: {
        google_project_service: Record<string, { service: string }>;
        google_service_account_iam_member: Record<string, { service_account_id: string; member: string; role: string }>;
      };
    };
    const services = Object.values(setupFile.resource.google_project_service).map((s) => s.service);
    expect(services).toContain('iamcredentials.googleapis.com');

    const grants = Object.values(setupFile.resource.google_service_account_iam_member);
    expect(grants).toContainEqual(expect.objectContaining({
      service_account_id: `projects/${PROJECT_ID}/serviceAccounts/${DEPLOY_EMAIL}`,
      member: 'user:dave@landseaproperty.com',
      role: 'roles/iam.serviceAccountTokenCreator',
    }));
    expect(grants).toContainEqual(expect.objectContaining({
      service_account_id: `projects/${PROJECT_ID}/serviceAccounts/${DEPLOY_EMAIL}`,
      member: `serviceAccount:${DEPLOY_EMAIL}`,
      role: 'roles/iam.serviceAccountTokenCreator',
    }));
  });

  it('connects and verifies CloudRunAdapter using keyless impersonation and hydrates operatorToken', async () => {
    vi.spyOn(cloudPrepareExecute, 'getDefaultAdminAccessToken').mockResolvedValue('personal-adc-token');
    const expireTime = new Date(Date.now() + 3600_000).toISOString();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${UNIQUE_ID}:generateAccessToken`) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer personal-adc-token');
        return Response.json({ accessToken: 'impersonated-run-token', expireTime });
      }
      if (url.startsWith(`https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/`)) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer impersonated-run-token');
        return Response.json({ services: [] });
      }
      if (url === 'https://logging.googleapis.com/v2/entries:list') {
        return Response.json({ entries: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const adapter = new CloudRunAdapter();
    await adapter.connect({
      projectId: PROJECT_ID,
      credentials: keylessCredentialsJson(),
      runtimeServiceAccountEmail: RUNTIME_EMAIL,
    });
    expect(adapter.usesProjectOperator).toBe(true);

    const verified = await adapter.verify();
    expect(verified).toEqual({ success: true, email: DEPLOY_EMAIL });
    expect(adapter.engineConnection().operatorToken).toBe('impersonated-run-token');
  });

  it('connects and verifies CloudSqlAdapter using keyless impersonation', async () => {
    vi.spyOn(cloudPrepareExecute, 'getDefaultAdminAccessToken').mockResolvedValue('personal-adc-token');
    const expireTime = new Date(Date.now() + 3600_000).toISOString();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${UNIQUE_ID}:generateAccessToken`) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer personal-adc-token');
        return Response.json({ accessToken: 'impersonated-sql-token', expireTime });
      }
      if (url === `https://sqladmin.googleapis.com/v1/projects/${PROJECT_ID}/instances?maxResults=1`) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer impersonated-sql-token');
        return Response.json({ items: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const adapter = new CloudSqlAdapter();
    await adapter.connect({
      projectId: PROJECT_ID,
      credentials: keylessCredentialsJson(),
      region: 'northamerica-northeast2',
    });

    expect(await adapter.verify()).toEqual({ success: true, email: DEPLOY_EMAIL });
  });

  it('produces identical V4 GCS signed URLs via IAM signBlob as local private-key signing', async () => {
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = key.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const now = new Date('2026-12-09T12:00:00Z');

    const localUrl = signedObjectUrl({
      clientEmail: DEPLOY_EMAIL,
      privateKey: privateKeyPem,
      bucket: `${PROJECT_ID}-hv-build-source`,
      object: 'migrations/staging-gcp/12345.dump',
      method: 'PUT',
      expiresSeconds: 3600,
      now,
    });

    const iamUrl = await signedObjectUrlWithIam({
      token: 'impersonated-deploy-token',
      clientEmail: DEPLOY_EMAIL,
      bucket: `${PROJECT_ID}-hv-build-source`,
      object: 'migrations/staging-gcp/12345.dump',
      method: 'PUT',
      expiresSeconds: 3600,
      now,
      fetchImpl: vi.fn(async (input: string | URL, init?: RequestInit) => {
        expect(String(input)).toBe(
          `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(DEPLOY_EMAIL)}:signBlob`
        );
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer impersonated-deploy-token');
        const { payload } = JSON.parse(String(init?.body)) as { payload: string };
        const toSign = Buffer.from(payload, 'base64').toString('utf8');
        const signedBlob = createSign('RSA-SHA256').update(toSign).sign(privateKeyPem).toString('base64');
        return Response.json({ keyId: 'google-managed-key', signedBlob });
      }),
    });

    expect(iamUrl).toBe(localUrl);
  });
});
