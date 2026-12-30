import { googleTokenError } from './google-key-rejection.js';
import { RejectedCloudCredential } from '../../../domain/errors/rejected-cloud-credential.js';
import {
  classifyErrorToDiagnostic,
  classifyHttpFailure,
  classifyResponseBodyError,
  failureDiagnostic,
  FailureDiagnosticError,
  parseRetryAfterSeconds,
  redactDiagnostic,
  sanitizeProviderCode,
  type FailureDiagnostic,
} from '../../../domain/errors/failure-diagnostic.js';
import { redactSensitiveString } from '../../../utils/redact-sensitive-string.js';
import { cloudRunGet } from './gcp-cloud-run.client.js';
import { retainedGoogleWorkloadOwner, workerPoolEvidence } from './gcp-workload-owner.js';
import { readGcpProjectNumber } from './gcp-data.client.js';
import { googleOperatorToken, parseImpersonationCredential } from './gcp-project-operator.js';
import { getDefaultAdminAccessToken } from '../../../domain/services/cloud-prepare.execute.js';
import { z } from 'zod';
import type {
  IProviderAdapter,
  DeploymentMutationOptions,
  Receipt,
  JobResult,
  ProviderCapabilities,
  ProviderRuntimeIdentity,
} from '../../../domain/ports/provider.port.js';
import type { Environment } from '../../../domain/entities/environment.entity.js';
import { serviceWorkloadKind, type Service } from '../../../domain/entities/service.entity.js';
import { providerRegistry, type ProviderInspectionRequest, type ProviderRetainedResourceTarget } from '../../../domain/registry/provider.registry.js';
import { deleteSecret } from './gcp-secret-manager.client.js';
import { hostingWorkloadTarget, parseHostingBindings, type ParsedHostingBindings, type EnvironmentTaskOptions, type GetLogsOptions, type LogEntry } from '../../../domain/ports/hosting.port.js';
import { hashEnvValue, type ObservedService, type ObservedState } from '../../../domain/ports/observe.port.js';
import { generatedContainerDockerfile } from '../../../domain/services/generated-container.js';
import type {
  IWorkloadMaintenanceAdapter,
  MaintenanceWorkloadObservation,
  MaintenanceWorkloadSnapshot,
} from '../../../domain/ports/maintenance.port.js';
import type {
  IProviderDeploymentsAdapter,
  IProviderRuntimeLogsAdapter,
  ProviderDeployment,
  ProviderDeploymentsRequest,
  ProviderRuntimeLogsRequest,
  ProviderRuntimeLogsResult,
} from '../../../domain/ports/provider-logs.port.js';
import type {
  IProviderEnvironmentVariablesAdapter,
  ProviderEnvironmentVariablesRequest,
  ProviderEnvironmentVariablesResult,
} from '../../../domain/ports/provider-env-vars.port.js';
import { resourceName } from '../../../domain/services/resource-names.js';
import { redactExactValues } from '../../../utils/redact-exact-values.js';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import { verifyCloudBuildSource } from './cloud-build-source.js';
import {
  CLOUD_RUN_RELEASE_COMMAND_HASH_ANNOTATION,
  cloudRunMigrationJobName,
  cloudRunExecutionId,
} from './cloudrun-release-command.js';

// Credentials schema for self-registration
const CloudRunAuthenticationSchema = z.object({
  projectId: z.string().min(1, 'GCP Project ID is required'),
  credentials: z.string().min(1, 'Service account JSON is required'),
  runtimeServiceAccountEmail: z.string().trim().email('Runtime service account email must be valid').optional(),
}).strict().superRefine((value, context) => {
  if (
    value.runtimeServiceAccountEmail
    && !value.runtimeServiceAccountEmail.toLowerCase().endsWith(`@${value.projectId.toLowerCase()}.iam.gserviceaccount.com`)
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['runtimeServiceAccountEmail'],
      message: `Runtime service account must belong to connected GCP project ${value.projectId}`,
    });
  }
});

export const CloudRunCredentialsSchema = z.preprocess((input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const { region: _legacyRegion, ...authentication } = input as Record<string, unknown>;
  return authentication;
}, CloudRunAuthenticationSchema);

export type CloudRunCredentials = z.infer<typeof CloudRunCredentialsSchema>;

export class InvalidCloudRunCredentials extends Error {
  constructor() { super('The saved Google deployment account is unreadable. Reconnect Cloud Run and retry the preview.'); }
}

const DEFAULT_CLOUD_RUN_REGION = 'us-central1';
const CloudRunRegionSchema = z.string().trim().min(1, 'GCP region is required');
type ConnectedCloudRunCredentials = CloudRunCredentials & { region: string };

const workerPoolSchema = z.object({
  name: z.string(), uid: z.string().min(1), labels: z.record(z.string(), z.string()),
  deleteTime: z.never().optional(), reconciling: z.boolean().optional(),
  generation: z.string().optional(), observedGeneration: z.string().optional(),
  terminalCondition: z.object({ state: z.string() }).optional(),
  template: z.object({ serviceAccount: z.string().optional(), containers: z.tuple([z.object({
    env: z.array(z.object({ name: z.string().min(1), value: z.string().optional(), valueSource: z.unknown().optional() })).optional(),
  })]) }),
});

function verifiedWorkerPool(value: unknown, target: NonNullable<ParsedHostingBindings['services']>[string], fullName: string, service: string) {
  const pool = workerPoolSchema.safeParse(value);
  if (!pool.success || !retainedGoogleWorkloadOwner(target, pool.data, fullName, service)) return;
  const entries = pool.data.template.containers[0].env ?? [];
  if (new Set(entries.map(entry => entry.name)).size !== entries.length) return;
  return pool.data;
}

interface CloudRunService {
  name: string;
  uid: string;
  deleteTime?: string;
  generation: number | string;
  observedGeneration?: number | string;
  reconciling?: boolean;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  uri?: string;
  ingress?: string;
  latestReadyRevision?: string;
  trafficStatuses?: Array<{ revision?: string; percent?: number; tag?: string }>;
  scaling?: {
    scalingMode?: string;
    manualInstanceCount?: number;
    minInstanceCount?: number;
    maxInstanceCount?: number;
  };
  template?: {
    containers?: CloudRunContainer[];
    volumes?: Array<Record<string, unknown>>;
    serviceAccount?: string;
    serviceAccountName?: string;
    vpcAccess?: CloudRunVpcAccess;
    scaling?: {
      minInstanceCount?: number;
      maxInstanceCount?: number;
    };
    nodeSelector?: {
      accelerator?: string;
    };
  };
  spec?: {
    template?: {
      spec?: {
        containers?: CloudRunContainer[];
        volumes?: Array<Record<string, unknown>>;
        serviceAccountName?: string;
        vpcAccess?: CloudRunVpcAccess;
      };
    };
  };
  terminalCondition?: CloudRunCondition;
  conditions?: CloudRunCondition[];
}

interface CloudRunJob {
  name?: string;
  uid?: string;
  deleteTime?: string;
  etag?: string;
  generation?: string;
  observedGeneration?: string;
  reconciling?: boolean;
  labels?: Record<string, string>;
  template?: {
    template?: {
      containers?: CloudRunContainer[];
      volumes?: Array<Record<string, unknown>>;
      serviceAccount?: string;
      serviceAccountName?: string;
      resources?: Record<string, unknown>;
      vpcAccess?: CloudRunVpcAccess;
    };
  };
  terminalCondition?: CloudRunCondition;
  conditions?: CloudRunCondition[];
}


interface CloudRunVpcAccess {
  networkInterfaces?: Array<{
    network?: string;
    subnetwork?: string;
    tags?: string[];
  }>;
  egress?: string;
}

interface ResolvedCloudRunVpcAccess {
  /** True when cacheNetwork is explicitly set/null and this action owns convergence. */
  managed: boolean;
  /** Undefined means terminal absence; an object is the exact desired attachment. */
  desired?: {
    network: string;
    subnetwork: string;
    egress: string;
  };
  apiValue?: CloudRunVpcAccess;
}

interface CloudRunRevision {
  name?: string;
  createTime?: string;
  updateTime?: string;
  reconciling?: boolean;
  service?: string;
  logUri?: string;
  terminalCondition?: CloudRunCondition;
  conditions?: CloudRunCondition[];
}

interface CloudRunExecution {
  name?: string;
  job?: string;
  runningCount?: number;
  template?: { containers?: CloudRunContainer[] };
  createTime?: string;
  startTime?: string;
  completionTime?: string;
  completionStatus?: string;
  reconciling?: boolean;
  terminalCondition?: CloudRunCondition;
  conditions?: CloudRunCondition[];
}

interface CloudSchedulerJob {
  name?: string;
  description?: string;
  schedule?: string;
  timeZone?: string;
  state?: string;
  httpTarget?: {
    uri?: string;
    httpMethod?: string;
    body?: string;
    headers?: Record<string, string>;
    oauthToken?: { serviceAccountEmail?: string; scope?: string };
  };
  status?: {
    code?: number;
    message?: string;
  };
}

function verifiedSchedulerTarget(scheduler: CloudSchedulerJob | null, parent: string, schedulerName: string, jobName: string) {
  const uri = `https://run.googleapis.com/v2/${parent}/jobs/${jobName}:run`;
  return scheduler?.name === `${parent}/jobs/${schedulerName}`
    && scheduler.httpTarget?.uri === uri && scheduler.httpTarget.httpMethod === 'POST' ? uri : undefined;
}

interface CloudRunCondition {
  type?: string;
  state?: string;
  status?: string;
  reason?: string;
  message?: string;
}

interface CloudRunDomainMapping {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    labels?: Record<string, string>;
  };
  spec?: {
    routeName?: string;
    certificateMode?: string;
    forceOverride?: boolean;
  };
  status?: {
    mappedRouteName?: string;
    conditions?: CloudRunCondition[];
    resourceRecords?: Array<{
      name?: string;
      rrdata?: string;
      type?: string;
    }>;
  };
}

const CLOUD_RUN_DOMAIN_MAPPING_REGIONS = new Set([
  'asia-east1',
  'asia-northeast1',
  'asia-southeast1',
  'europe-north1',
  'europe-west1',
  'europe-west4',
  'us-central1',
  'us-east1',
  'us-east4',
  'us-west1',
]);

interface CloudRunContainer {
  name?: string;
  image?: string;
  env?: Array<Record<string, unknown>>;
  ports?: Array<Record<string, unknown>>;
  command?: string[];
  args?: string[];
  volumeMounts?: Array<Record<string, unknown>>;
  resources?: Record<string, unknown>;
  startupProbe?: { httpGet?: { path?: string } };
  livenessProbe?: { httpGet?: { path?: string } };
}

export interface CloudBuildResult {
  success: boolean;
  imageUri?: string;
  buildId?: string;
  logsUrl?: string;
  resolvedCommitSha?: string;
  error?: string;
}

interface CloudBuildStatus {
  id?: string;
  status?: string;
  statusDetail?: string;
  logsUrl?: string;
  logUrl?: string;
  failureInfo?: {
    type?: string;
    detail?: string;
  };
  steps?: Array<{
    id?: string;
    name?: string;
    status?: string;
    exitCode?: number;
    args?: string[];
  }>;
  results?: {
    images?: Array<{
      name?: string;
      digest?: string;
    }>;
  };
}

interface CloudBuildOperation {
  name?: string;
  done?: boolean;
  metadata?: {
    build?: CloudBuildStatus;
    buildId?: string;
  };
  response?: CloudBuildStatus;
  error?: {
    code?: number;
    status?: string;
    message?: string;
  };
}

interface CloudRunOperation {
  name?: string;
  done?: boolean;
  error?: {
    code?: number;
    status?: string;
    message?: string;
  };
  response?: CloudRunExecution;
}

interface ArtifactRepository {
  name: string;
  format?: string;
  description?: string;
  createTime?: string;
  updateTime?: string;
  sizeBytes?: string;
  mode?: string;
  labels?: Record<string, string>;
}

interface ArtifactRegistryOperation {
  name?: string;
  done?: boolean;
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

interface SecretManagerSecret {
  name?: string;
  createTime?: string;
  labels?: Record<string, string>;
}

interface SecretManagerSecretList {
  secrets?: SecretManagerSecret[];
  nextPageToken?: string;
}

interface ArtifactRepositoryList {
  repositories?: ArtifactRepository[];
  nextPageToken?: string;
}

interface ArtifactLocation {
  name?: string;
}

interface ArtifactLocationList {
  locations?: ArtifactLocation[];
  nextPageToken?: string;
}

interface IamBinding {
  role?: string;
  members?: string[];
  condition?: Record<string, unknown>;
}

interface IamPolicy {
  version?: number;
  etag?: string;
  bindings?: IamBinding[];
}

interface CloudLoggingEntry {
  httpRequest?: { requestMethod?: unknown; status?: unknown; requestSize?: unknown; responseSize?: unknown; latency?: unknown };
  timestamp?: string;
  receiveTimestamp?: string;
  severity?: string;
  textPayload?: string;
  jsonPayload?: Record<string, unknown>;
  protoPayload?: Record<string, unknown>;
  resource?: {
    type?: string;
    labels?: Record<string, string>;
  };
  labels?: Record<string, string>;
}

interface ServiceAccountCredentials {
  client_email: string;
  private_key?: string;
  auth_mode?: 'impersonation';
  service_account_unique_id?: string;
}

export class CloudRunAdapter implements
  IProviderAdapter,
  IWorkloadMaintenanceAdapter,
  IProviderRuntimeLogsAdapter,
  IProviderDeploymentsAdapter,
  IProviderEnvironmentVariablesAdapter {
  readonly name = 'cloudrun';

  readonly capabilities: ProviderCapabilities = {
    supportedBuilders: ['dockerfile'],
    supportedComponents: [], // Cloud SQL is separate
    supportsAutoWiring: false, // Manual connection needed
    supportsHealthChecks: true,
    supportsCronSchedule: false,
    supportsReleaseCommand: false,
    supportsMultiEnvironment: false, // Separate services per env
    managedTls: true,
    supportsObserve: true,
    supportsOneOffTasks: false,
    supportsDeferredDeploy: false,
    credentialUpdateActivation: 'provider-rollout',
    credentialValueEvidence: 'readback',
    supportsDeferredCronActivation: false,
    supportsMaintenance: false,
  };

  private credentials: ConnectedCloudRunCredentials | null = null;
  private serviceAccountCreds: ServiceAccountCredentials | null = null;
  private accessToken: string | null = null;
  private tokenExpiry: Date | null = null;
  private onCredentialRejected?: () => boolean;
  private operatorToken?: (scope: string) => Promise<{token: string; expiresAt: number}>;

  get usesProjectOperator(): boolean {
    return this.operatorToken !== undefined;
  }

  async connectProjectOperator(projectId: string, region: string, deployment: string, runtime: string,
    token: (scope: string) => Promise<{token: string; expiresAt: number}>): Promise<void> {
    const credentials = JSON.stringify({ type: 'service_account', project_id: projectId, client_email: deployment });
    await this.connect({ projectId, region, credentials, runtimeServiceAccountEmail: runtime });
    this.operatorToken = token;
    await this.getAccessToken();
  }

  async connect(credentials: unknown, onCredentialRejected?: () => boolean): Promise<void> {
    this.onCredentialRejected = onCredentialRejected;
    this.operatorToken = undefined;
    this.accessToken = null;
    this.tokenExpiry = null;
    const parsed = CloudRunCredentialsSchema.parse(credentials);
    const legacyRegion = credentials && typeof credentials === 'object' && typeof (credentials as Record<string, unknown>).region === 'string'
      ? (credentials as Record<string, string>).region
      : DEFAULT_CLOUD_RUN_REGION;
    this.credentials = { ...parsed, region: CloudRunRegionSchema.parse(legacyRegion) };
    try {
      this.serviceAccountCreds = JSON.parse(this.credentials.credentials);
    } catch {
      throw new InvalidCloudRunCredentials();
    }
    if (!this.serviceAccountCreds || typeof this.serviceAccountCreds !== 'object' || Array.isArray(this.serviceAccountCreds)) {
      throw new InvalidCloudRunCredentials();
    }
    const impersonation = parseImpersonationCredential(this.serviceAccountCreds);
    if (impersonation && impersonation.project_id === this.credentials.projectId) {
      this.operatorToken = async (scope) => googleOperatorToken(
        { deployment: { email: impersonation.client_email, id: impersonation.service_account_unique_id } },
        await getDefaultAdminAccessToken(),
        scope
      );
    }
  }

  /**
   * OpenTofu engine integration only: the connection's deployment credential
   * for the engine process environment. Callers must redact it from every output.
   */
  engineConnection(): { projectId: string; credentials: string; operatorToken?: string; runtimeServiceAccountEmail?: string } {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const { projectId, credentials, runtimeServiceAccountEmail } = this.credentials;
    return { projectId, credentials, ...(this.operatorToken && this.accessToken && { operatorToken: this.accessToken }), ...(runtimeServiceAccountEmail ? { runtimeServiceAccountEmail } : {}) };
  }

  /** OpenTofu engine integration only: short-lived token for retained operational calls. */
  async engineAccessToken(): Promise<string> {
    return this.getAccessToken();
  }

  /**
   * Mints a short-lived Google OIDC identity token scoped to `audience` for
   * authenticated health probes against private (`public: false`) Cloud Run services.
   */
  async engineIdToken(audience: string): Promise<string> {
    const onCredentialRejected = this.onCredentialRejected;
    if (this.operatorToken) {
      const email = this.engineDeploymentIdentity();
      const accessToken = await this.getAccessToken();
      const response = await fetchWithRetry(
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(email)}:generateIdToken`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ audience, includeEmail: true }),
        },
        4,
        true,
      );
      if (!response.ok) {
        throw new Error(`could not mint OIDC identity token for private health check (HTTP ${response.status}).`);
      }
      const token = ((await response.json()) as { token?: string }).token;
      if (!token) throw new Error('IAM Credentials returned no OIDC identity token for private health check.');
      return token;
    }
    if (!this.serviceAccountCreds?.private_key) {
      throw new Error('no service account credentials are available to mint an OIDC identity token.');
    }
    const now = Math.floor(Date.now() / 1000);
    const jwt = await this.createJwt({ alg: 'RS256', typ: 'JWT' }, {
      iss: this.serviceAccountCreds.client_email,
      sub: this.serviceAccountCreds.client_email,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 600,
      target_audience: audience,
    }, this.serviceAccountCreds.private_key);
    const response = await fetchWithRetry('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    }, 4, true);
    if (!response.ok) {
      const err = await googleTokenError(response, onCredentialRejected);
      throw new Error(`could not mint OIDC identity token: ${err.message}`);
    }
    const idToken = ((await response.json()) as { id_token?: string }).id_token;
    if (!idToken) throw new Error('Google OAuth returned no OIDC identity token for private health check.');
    return idToken;
  }

  /**
   * OpenTofu engine integration only: a short-lived token limited to Google
   * Site Verification, used to prove domain ownership as the deployment identity.
   */
  async siteVerificationAccessToken(): Promise<string> {
    const onCredentialRejected = this.onCredentialRejected;
    if (this.operatorToken) return (await this.operatorToken('https://www.googleapis.com/auth/siteverification')).token;
    if (!this.serviceAccountCreds?.private_key) throw new Error('No service account credentials');
    const now = Math.floor(Date.now() / 1000);
    const jwt = await this.createJwt({ alg: 'RS256', typ: 'JWT' }, {
      iss: this.serviceAccountCreds.client_email,
      sub: this.serviceAccountCreds.client_email,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 600,
      scope: 'https://www.googleapis.com/auth/siteverification',
    }, this.serviceAccountCreds.private_key);
    const response = await fetchWithRetry('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    }, 4, true);
    if (!response.ok) throw await googleTokenError(response, onCredentialRejected);
    return ((await response.json()) as { access_token: string }).access_token;
  }

  /** The deployment identity's email, which becomes the verified domain owner. */
  engineDeploymentIdentity(): string {
    if (!this.serviceAccountCreds) throw new Error('No service account credentials');
    return this.serviceAccountCreds.client_email;
  }

  /**
   * Builds from an exact commit archive, packaged locally or fetched through a
   * verified repository connection. Builds need no git credentials. It uploads
   * to the project's private build-source bucket prepared during GCP setup.
   */
  async buildReleaseImageFromArchive(
    service: Service,
    environment: Environment,
    /** packageTokenVersion: full Secret Manager version name of a private-package token, mounted only during the build. */
    source: { archive: Buffer; commitSha: string; bucket: string; packageTokenVersion?: string; sourceDirectory?: string }
  ): Promise<CloudBuildResult> {
    if (!this.credentials) return { success: false, error: 'Not connected. Call connect() first.' };
    if (source.sourceDirectory && (!/^[A-Za-z0-9_.-]+$/.test(source.sourceDirectory) || ['.', '..'].includes(source.sourceDirectory))) {
      return { success: false, error: 'The source archive has an invalid build directory.' };
    }
    try {
      const token = await this.getAccessToken();
      const { projectId, region } = this.credentials;
      const repository = 'hypervibe';
      await this.verifyArtifactRepository(repository, token);
      const object = `source/${environment.name}/${service.name}/${source.commitSha}-${Date.now()}.tar.gz`;
      const upload = await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(source.bucket)}/o?uploadType=media&name=${encodeURIComponent(object)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/gzip' },
        body: new Uint8Array(source.archive),
      });
      if (upload.status === 403 || upload.status === 404) {
        return { success: false, error: 'The private build-source bucket is not ready. Re-run GCP setup (hv_connections action="prepare" for cloudrun), then retry.' };
      }
      if (!upload.ok) return { success: false, error: `Uploading the source archive failed (HTTP ${upload.status}).` };
      const imageName = this.sanitizeName(`${environment.name}-${service.name}`);
      const imageUri = `${region}-docker.pkg.dev/${projectId}/${repository}/${imageName}:${source.commitSha.slice(0, 12)}-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
      const build = await this.submitCloudBuild({
        token, service, imageUri,
        storageSource: { bucket: source.bucket, object },
        ...(source.sourceDirectory ? { sourceDirectory: source.sourceDirectory } : {}),
        ...(source.packageTokenVersion ? { packageTokenVersion: source.packageTokenVersion } : {}),
      });
      return { success: true, imageUri: build.imageUri, buildId: build.id, logsUrl: build.logsUrl, resolvedCommitSha: source.commitSha };
    } catch (error) {
      return { success: false, error: this.formatError(error) };
    }
  }

  async verifyReleaseImage(service: Service, environment: Environment, image: string,
    source: { archive: Buffer; commitSha: string; bucket: string; sourceDirectory?: string; startedAt: number; beforeCommand: number }): Promise<void> {
    if (!this.credentials) throw new Error('The Cloud Run connection is unavailable.');
    const { projectId, region } = this.credentials;
    const name = this.sanitizeName(`${environment.name}-${service.name}`);
    await verifyCloudBuildSource(await this.engineAccessToken(), {
      projectId, image, repository: `${region}-docker.pkg.dev/${projectId}/hypervibe/${name}`,
      objectPrefix: `source/${environment.name}/${service.name}/${source.commitSha}-`,
      archive: source.archive, commitSha: source.commitSha, bucket: source.bucket,
      directory: source.sourceDirectory, startedAt: source.startedAt, beforeCommand: source.beforeCommand,
      script: tag => this.cloudBuildScript(service, tag),
    });
  }

  async resolveRuntimeIdentity(environment: Environment, service: Pick<Service, 'name' | 'buildConfig'>): Promise<ProviderRuntimeIdentity> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const { projectId, region } = this.credentials;
    if (environment.platformBindings.projectId !== projectId
      || environment.platformBindings.environmentId !== region
      || (environment.platformBindings.region && environment.platformBindings.region !== region)) {
      throw new Error('Cloud Run workload runtime identity requires the exact bound project and region scope.');
    }
    const principal = this.requiredRuntimeServiceAccountEmail('workload storage access');
    if (principal === this.serviceAccountCreds?.client_email) {
      throw new Error('Cloud Run workload runtime identity cannot be the deployment identity.');
    }
    const bindings = parseHostingBindings(environment);
    const isJob = serviceWorkloadKind(service) === 'cron';
    const binding = bindings.services?.[service.name];
    const target = hostingWorkloadTarget(binding);
    if (target?.kind === 'workerPools') {
      const pool = await this.readBoundWorkerPool(bindings, service.name, await this.getAccessToken());
      if (pool.template.serviceAccount !== principal) throw new Error('The worker pool uses a different runtime identity.');
      return { provider: 'gcp', principal, scope: { projectId }, source: 'observed' };
    }
    const boundId = target?.kind === (isJob ? 'jobs' : 'services') ? target.resource : undefined;
    if (binding && !boundId) throw new Error('Cloud Run workload binding has no matching runtime resource identity.');
    const name = this.workloadResourceName(environment, service.name, boundId);
    if (!/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
      throw new Error('Cloud Run workload binding has an invalid runtime resource name.');
    }
    const resourceName = `projects/${projectId}/locations/${region}/${isJob ? 'jobs' : 'services'}/${name}`;
    const current = isJob
      ? await this.getCloudRunJob(name, await this.getAccessToken())
      : await this.getService(name);
    if (!current) {
      if (boundId) throw new Error('Bound Cloud Run workload is missing; runtime identity remains unknown.');
      return { provider: 'gcp', principal, scope: { projectId }, source: 'configured' };
    }
    if (!boundId) throw new Error('Unbound Cloud Run workload already exists; explicit adoption is required before runtime access.');
    const observedPrincipal = isJob
      ? this.jobRuntimeIdentity(current as CloudRunJob)
      : this.serviceRuntimeIdentity(current as CloudRunService);
    if (current.name !== resourceName || observedPrincipal !== principal) {
      throw new Error('Observed Cloud Run workload resource or runtime identity does not match the selected destination.');
    }
    return { provider: 'gcp', principal, scope: { projectId }, source: 'observed' };
  }

  configureTarget(target: { region?: string }): void {
    if (!target.region) return;
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    this.credentials = {
      ...this.credentials,
      region: CloudRunRegionSchema.parse(target.region),
    };
  }

  async verify(): Promise<{ success: boolean; error?: string; email?: string; warning?: string; diagnostic?: FailureDiagnostic }> {
    if (!this.credentials || !this.serviceAccountCreds) {
      return { success: false, error: 'Not connected. Call connect() first.' };
    }

    try {
      const token = await this.getAccessToken();

      // A token exchange succeeds even for a service account with zero roles;
      // probe the Cloud Run Admin API since deploys are impossible without it.
      const { projectId, region } = this.credentials;
      const runResponse = await fetch(
        `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services?pageSize=1`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!runResponse.ok) {
        const text = await runResponse.text();
        const providerCode = this.parseGoogleApiErrorCode(text);
        const retryAfterSeconds = parseRetryAfterSeconds(runResponse.headers?.get?.('retry-after'));
        const diagnostic = this.scrubDiagnostic(failureDiagnostic({
          category: classifyHttpFailure(runResponse.status),
          provider: 'cloudrun',
          operation: 'verify',
          httpStatus: runResponse.status,
          ...(providerCode ? { providerCode } : {}),
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        }), [token]);
        if (runResponse.status === 403) {
          return {
            success: false,
            error: [
              'Cloud Run Admin API probe failed with 403.',
              `Review and apply the GCP setup plan to grant roles/run.admin deployment access for serviceAccount:${this.serviceAccountCreds.client_email} on project ${projectId}.`,
              `Original error: ${text}`,
            ].join(' '),
            diagnostic,
          };
        }
        return {
          success: false,
          error: `Cloud Run Admin API probe failed: ${runResponse.status} ${text}`,
          diagnostic,
        };
      }

      const loggingAccess = await this.verifyCloudLoggingAccess(token);
      if (!loggingAccess.success) {
        return {
          success: true,
          email: this.serviceAccountCreds.client_email,
          warning: loggingAccess.error,
        };
      }
      return {
        success: true,
        email: this.serviceAccountCreds.client_email,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: message,
        diagnostic: classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'verify' }),
      };
    }
  }

  async disconnect(): Promise<void> {
    this.credentials = null;
    this.serviceAccountCreds = null;
    this.operatorToken = undefined;
    this.accessToken = null;
    this.tokenExpiry = null;
  }

  async repairLoggingAccess(): Promise<Receipt> {
    return {
      success: false,
      message: 'Cloud Logging access changes require an infrastructure plan.',
      error: 'Review and apply the GCP setup plan with hv_connections action="prepare". Logging diagnostics do not change project IAM or enable APIs.',
      data: { applied: 0, skipped: 1, mutationAttempted: false, code: 'ENGINE_PLAN_REQUIRED' },
    };
  }

  async getDeployStatus(
    environment: Environment,
    deploymentId: string
  ): Promise<{ status: string; url?: string; reason?: string; diagnostic?: FailureDiagnostic }> {
    if (!this.credentials) {
      return {
        status: 'unknown',
        reason: 'Cloud Run deployment observation requires a verified connection.',
      };
    }

    try {
      const bindings = parseHostingBindings(environment);
      const boundRegion = bindings.environmentId;
      if (boundRegion) {
        this.configureTarget({ region: boundRegion });
      }
      const token = await this.getAccessToken();
      const matches = Object.values(bindings.services ?? {}).filter((binding) => (
        binding.serviceId === deploymentId
        || binding.jobName === deploymentId
        || binding.schedulerJobName === deploymentId
      ));
      const targetBinding = matches[0];
      if (matches.length > 1 || targetBinding?.releaseIdentityUnknown || (bindings.projectId && bindings.projectId !== this.credentials.projectId)) {
        return { status: 'unknown', reason: 'The original Cloud Run workload cannot be identified.' };
      }
      // Background workers run as worker pools: no URL, readiness from the pool's own condition.
      const pools = Object.entries(bindings.services ?? {}).filter(([, binding]) => binding.workerPoolName === deploymentId);
      const workerPool = pools[0];
      if (workerPool) {
        if (targetBinding || pools.length > 1 || hostingWorkloadTarget(workerPool[1])?.kind !== 'workerPools') {
          return { status: 'unknown', reason: 'The deployment name refers to multiple Cloud Run resources.' };
        }
        const { projectId, region } = this.credentials;
        if (!boundRegion || projectId !== bindings.projectId) return { status: 'unknown', reason: 'The worker pool project or region is unverified.' };
        const pool = await cloudRunGet(token, projectId, region, deploymentId, 'workerPools');
        if (pool.state === 'absent') return { status: 'unknown', reason: `Cloud Run worker pool ${deploymentId} is absent in region ${region}.` };
        if (pool.state === 'unknown') {
          return {
            status: 'unknown',
            reason: pool.reason,
            ...(pool.diagnostic ? { diagnostic: this.scrubDiagnostic(pool.diagnostic, [token]) } : {}),
          };
        }
        const fullName = `projects/${projectId}/locations/${region}/workerPools/${deploymentId}`;
        const { status } = workerPoolEvidence(workerPool[1], pool.value, fullName, workerPool[0]);
        if (status === 'unknown') return { status, reason: 'The worker pool identity is unverified.' };
        if (status === 'failed') return { status, reason: pool.value.terminalCondition?.message ?? `Worker pool ${deploymentId} failed to start.` };
        return { status };
      }
      const resourceType = targetBinding?.resourceType;
      const workloadKind = targetBinding?.workloadKind;
      const scheduledTarget = resourceType === 'scheduledJob' || workloadKind === 'cron';
      const jobTarget = scheduledTarget
        || resourceType === 'taskJob'
        || Boolean(targetBinding?.jobName && !targetBinding.serviceId && !targetBinding.schedulerJobName);
      const serviceTarget = resourceType === 'service'
        || workloadKind === 'web'
        || workloadKind === 'worker';

      const schedulerStatus = (schedulerJob: CloudSchedulerJob, schedulerJobName: string) => {
        const state = (schedulerJob.state ?? '').toUpperCase();
        if (['ENABLED', 'PAUSED'].includes(state)) {
          return { status: 'deployed' };
        }
        if (state === 'UPDATE_FAILED') {
          return {
            status: 'failed',
            ...(schedulerJob.status?.message ? { reason: schedulerJob.status.message } : {}),
          };
        }
        return {
          status: state ? state.toLowerCase() : 'deploying',
          reason: state
            ? `Cloud Scheduler job ${schedulerJobName} is ${state.toLowerCase()}.`
            : `Cloud Scheduler job ${schedulerJobName} did not report a state.`,
        };
      };

      if (scheduledTarget) {
        const schedulerJobName = targetBinding?.schedulerJobName ?? deploymentId;
        const schedulerJob = await this.getCloudSchedulerJob(schedulerJobName, token);
        const schedule = schedulerJob
          ? schedulerStatus(schedulerJob, schedulerJobName)
          : {
            status: 'unknown',
            reason: `Cloud Scheduler job ${schedulerJobName} is absent in region ${this.credentials.region}.`,
          };
        if (!targetBinding?.resourceUid || schedule.status !== 'deployed') return schedule;
        if (!targetBinding.jobName) return { status: 'unknown', reason: 'The original Cloud Run job name is missing.' };
      }

      if (jobTarget) {
        const jobName = targetBinding?.jobName ?? deploymentId;
        const job = await this.getCloudRunJob(jobName, token);
        if (!job) {
          return {
            status: 'unknown',
            reason: `Cloud Run job ${jobName} is absent in region ${this.credentials.region}.`,
          };
        }
        if (!this.matchesDeployment(job, 'jobs', jobName, targetBinding?.resourceUid)) {
          return {
            status: 'unknown',
            reason: `Cloud Run job ${jobName} does not match its recorded resource identity.`,
          };
        }
        const readiness = this.cloudRunReadiness(job);
        if (readiness.ready) {
          return { status: 'deployed' };
        }
        if (readiness.error) {
          return { status: 'failed', reason: readiness.error };
        }
        return { status: 'deploying' };
      }

      const service = await this.getCloudRunService(deploymentId, token);
      if (service) {
        if (!this.matchesDeployment(service, 'services', deploymentId, targetBinding?.resourceUid)) {
          return { status: 'unknown', reason: `Cloud Run service ${deploymentId} does not match its recorded resource identity.` };
        }
        const readiness = this.cloudRunReadiness(service, Boolean(targetBinding?.resourceUid));
        const status = readiness.ready ? 'deployed' : readiness.error ? 'failed' : 'deploying';

        return {
          status,
          url: service.uri,
          ...(readiness.error ? { reason: readiness.error } : {}),
        };
      }
      if (serviceTarget || targetBinding?.resourceUid) {
        return {
          status: 'unknown',
          reason: `Cloud Run service ${deploymentId} is absent in region ${this.credentials.region}.`,
        };
      }

      // Legacy bindings may not identify the resource type. Probe remaining
      // Cloud Run shapes only after the service lookup confirms absence.
      const job = await this.getCloudRunJob(deploymentId, token);
      const jobReadiness = this.cloudRunReadiness(job);
      if (jobReadiness.ready) return { status: 'deployed' };
      if (jobReadiness.error) return { status: 'failed', reason: jobReadiness.error };
      const schedulerJob = await this.getCloudSchedulerJob(deploymentId, token);
      if (schedulerJob) return schedulerStatus(schedulerJob, deploymentId);

      return {
        status: 'unknown',
        reason: `Cloud Run found no service, job, or scheduler named ${deploymentId} in region ${this.credentials.region}.`,
      };
    } catch (error) {
      return {
        status: 'unknown',
        reason: `Cloud Run deployment observation failed for ${deploymentId}: ${this.formatError(error)}`,
        diagnostic: classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'read_deployment' }),
      };
    }
  }

  async runJob(
    _environment: Environment,
    _service: Service,
    _command: string,
    options?: EnvironmentTaskOptions
  ): Promise<JobResult> {
    if (options?.managedRecoveryTask) return {
      jobId: '', status: 'failed', receipt: { success: false,
        message: 'The Cloud Run adapter does not implement managed recovery tasks.',
        data: { applied: 0, skipped: 1, mutationAttempted: false } },
    };
    return {
      jobId: '', status: 'failed', receipt: {
        success: false,
        message: 'Arbitrary Cloud Run environment tasks are not supported by the infrastructure engine.',
        error: 'For deployment migrations, declare releaseCommand in hv_spec, review hv_plan, and approve hv_apply. Hypervibe executes that command using the job created by the approved infrastructure plan.',
        data: { applied: 0, skipped: 1, mutationAttempted: false, code: 'ENGINE_TASK_UNSUPPORTED' },
      },
    };
  }

  async readReleaseCommandLogs(request: Omit<ProviderRuntimeLogsRequest, 'serviceName'> & { execution?: string }): Promise<ProviderRuntimeLogsResult> {
    const bindings = parseHostingBindings(request.environment);
    const engine = bindings.engine as { kind?: string; releaseJob?: unknown } | undefined;
    const job = engine?.releaseJob;
    if (engine?.kind !== 'opentofu' || typeof job !== 'string' || !job.trim()) {
      throw new Error('This environment has no bound release command job.');
    }
    const region = bindings.environmentId;
    if (!this.credentials || !region || bindings.projectId !== this.credentials.projectId) {
      throw new Error('The release command job needs a matching Google Cloud project and a bound region.');
    }
    const jobResource = `projects/${bindings.projectId}/locations/${region}/jobs/${job}`;
    const executionId = cloudRunExecutionId(jobResource, request.execution);
    if (request.execution !== undefined && !executionId) {
      throw new Error('The requested execution does not belong to the bound release command job.');
    }
    const sensitive = [this.credentials.credentials, this.serviceAccountCreds?.private_key ?? ''];
    try {
      const token = await this.getAccessToken();
      sensitive.push(token);
      // Application output can describe a failure at DEFAULT severity. The shared reader
      // applies errorsOnly to this bounded set after reading both stdout and stderr.
      const entries = await this.queryCloudLogging({
        token, region, executionId, targetKind: 'job', targetName: job, limit: request.limit,
      });
      const logs = entries.map((entry) => {
        const resource = entry.resource;
        if (resource?.type !== 'cloud_run_job' || resource.labels?.job_name !== job
          || resource.labels.project_id !== bindings.projectId || resource.labels.location !== region
          || (executionId && entry.labels?.['run.googleapis.com/execution_name'] !== executionId)) {
          throw new Error('Cloud Logging returned an entry outside the requested release execution or job.');
        }
        const log = this.toLogEntry(entry);
        return { timestamp: log.timestamp.toISOString(), severity: log.severity, message: redactExactValues(log.message, sensitive) };
      });
      return { logs };
    } catch (error) {
      if (error instanceof RejectedCloudCredential) throw error;
      const redacted = redactExactValues(error instanceof Error ? error.message : String(error), sensitive);
      throw new FailureDiagnosticError(
        this.scrubDiagnostic(classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'read_logs' }), sensitive),
        redacted
      );
    }
  }

  async readProviderLogs(request: ProviderRuntimeLogsRequest): Promise<ProviderRuntimeLogsResult> {
    const bindings = parseHostingBindings(request.environment);
    const serviceBinding = bindings.services?.[request.serviceName];
    if (!serviceBinding) {
      throw new Error(`Environment/service not fully bound to ${this.name}`);
    }
    const logs = await this.getLogs(request.environment, request.serviceName, {
      limit: request.limit,
      errorsOnly: request.errorsOnly,
      ...(request.window && { since: new Date(request.window.since), until: new Date(request.window.until) }),
    });
    const deploymentId = hostingWorkloadTarget(serviceBinding)?.resource;
    const status = deploymentId
      ? await this.getDeployStatus(request.environment, deploymentId)
      : undefined;
    return {
      deploymentStatus: status?.status ?? 'unknown',
      deploymentId,
      ...(request.window && { window: request.window }),
      logs: logs.map((log) => ({
        timestamp: log.timestamp.toISOString(),
        severity: log.severity || 'info',
        message: log.message,
      })),
    };
  }

  async listProviderDeployments(request: ProviderDeploymentsRequest): Promise<ProviderDeployment[]> {
    const bindings = parseHostingBindings(request.environment);
    if (request.serviceName && !bindings.services?.[request.serviceName]) {
      throw new Error(`Environment/service not fully bound to ${this.name}`);
    }
    return this.listDeployments(request.environment, request.serviceName, request.limit);
  }

  async getLogs(
    environment: Environment,
    serviceName: string,
    options?: GetLogsOptions & { until?: Date }
  ): Promise<LogEntry[]> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const token = await this.getAccessToken();
    const bindings = parseHostingBindings(environment);
    const serviceBinding = bindings.services?.[serviceName];
    // Logs live in the environment's own region, which may differ from the connection default.
    if (bindings.environmentId) this.configureTarget({ region: bindings.environmentId });
    const target = hostingWorkloadTarget(serviceBinding);
    if (serviceBinding?.workerPoolName && !target) throw new Error('The worker has conflicting Cloud Run bindings.');
    const targetName = target?.resource ?? serviceName;
    if (options?.until && (bindings.projectId !== this.credentials.projectId || !bindings.environmentId
      || !target)) {
      throw new Error('Historical logs need the bound Google project, region and workload.');
    }
    const isJob = serviceBinding?.resourceType === 'scheduledJob' || Boolean(serviceBinding?.jobName);
    const logs = await this.queryCloudLogging({
      token,
      targetName,
      targetKind: target?.kind === 'workerPools' ? 'workerPool' : isJob ? 'job' : 'service',
      limit: options?.limit ?? 100,
      since: options?.since,
      until: options?.until,
      errorsOnly: options?.errorsOnly,
    });
    return logs.map((entry) => this.toLogEntry(entry));
  }

  async getServiceVariables(
    environment: Environment,
    serviceName: string
  ): Promise<Record<string, string>> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const token = await this.getAccessToken();
    const bindings = parseHostingBindings(environment);
    const serviceBinding = bindings.services?.[serviceName];
    const target = hostingWorkloadTarget(serviceBinding);
    const targetName = target?.resource;
    if (!targetName) {
      throw new Error(`Service ${serviceName} is not bound to Cloud Run`);
    }

    const isJob = serviceBinding?.resourceType === 'scheduledJob' || Boolean(serviceBinding?.jobName);
    const container = target?.kind === 'workerPools'
      ? (await this.readBoundWorkerPool(bindings, serviceName, token)).template.containers[0]
      : isJob
      ? this.primaryJobContainer(await this.getCloudRunJob(targetName, token))
      : this.primaryContainer(await this.getCloudRunService(targetName, token));
    const vars: Record<string, string> = {};
    for (const entry of container?.env ?? []) {
      if (typeof entry.name === 'string' && typeof entry.value === 'string') {
        vars[entry.name] = entry.value;
      }
    }
    return vars;
  }

  private async readBoundWorkerPool(bindings: ParsedHostingBindings, service: string, token: string) {
    const target = bindings.services?.[service];
    const native = hostingWorkloadTarget(target);
    if (!this.credentials || bindings.provider !== this.name || bindings.projectId !== this.credentials.projectId
      || bindings.environmentId !== this.credentials.region || native?.kind !== 'workerPools' || !target?.resourceUid) {
      throw new Error('The exact worker pool binding is missing.');
    }
    const { projectId, region } = this.credentials;
    const live = await cloudRunGet(token, projectId, region, native.resource, native.kind);
    const fullName = `projects/${projectId}/locations/${region}/workerPools/${native.resource}`;
    const pool = live.state === 'present' && verifiedWorkerPool(live.value, target, fullName, service);
    if (!pool) throw new Error('The exact worker pool could not be verified.');
    return pool;
  }

  async readProviderEnvironmentVariables(request: ProviderEnvironmentVariablesRequest): Promise<ProviderEnvironmentVariablesResult> {
    try {
      if (!this.credentials) throw new Error();
      const binding = parseHostingBindings(request.environment);
      const target = binding.services?.[request.service.name];
      const native = hostingWorkloadTarget(target);
      const id = native?.resource;
      if (binding.provider !== this.name || binding.projectId !== this.credentials.projectId || binding.environmentId !== this.credentials.region
        || !id || !/^[a-z][a-z0-9-]*$/.test(id) || !target?.resourceUid) throw new Error();
      const token = await this.getAccessToken(); const job = native.kind === 'jobs';
      const current = native.kind === 'workerPools' ? await this.readBoundWorkerPool(binding, request.service.name, token)
        : job ? await this.getCloudRunJob(id, token) : await this.getCloudRunService(id, token);
      const expectedName = `projects/${binding.projectId}/locations/${this.credentials.region}/${native.kind}/${id}`;
      if (!current || current.name !== expectedName || current.uid !== target.resourceUid) throw new Error();
      const container = job ? this.primaryJobContainer(current as CloudRunJob) : this.primaryContainer(current as CloudRunService);
      const entries = container?.env ?? [];
      if (!container || !Array.isArray(entries) || entries.some(entry => typeof entry.name !== 'string') || new Set(entries.map(entry => entry.name)).size !== entries.length) throw new Error();
      const variables: Record<string, string> = {}; const unresolvedKeys: string[] = [];
      for (const entry of entries) {
        if (typeof entry.value === 'string' && !entry.valueSource) variables[String(entry.name)] = entry.value;
        else unresolvedKeys.push(String(entry.name));
      }
      return { success: true, variables, ...(unresolvedKeys.length ? { unresolvedKeys: unresolvedKeys.sort() } : {}) };
    } catch { return { success: false, error: 'Exact Cloud Run workload configuration could not be verified.' }; }
  }

  async listDeployments(
    environment: Environment,
    serviceName?: string,
    limit = 10
  ): Promise<Array<{
    id: string;
    status: string;
    createdAt?: string;
    updatedAt?: string;
    url?: string;
    service?: string;
    type?: string;
    logUri?: string;
  }>> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const token = await this.getAccessToken();
    const bindings = parseHostingBindings(environment);
    if (bindings.environmentId) this.configureTarget({ region: bindings.environmentId });
    const serviceBindings = bindings.services ?? {};
    const targets = serviceName
      ? [[serviceName, serviceBindings[serviceName]] as const]
      : Object.entries(serviceBindings);
    const deployments: Array<{
      id: string;
      status: string;
      createdAt?: string;
      updatedAt?: string;
      url?: string;
      service?: string;
      type?: string;
      logUri?: string;
    }> = [];

    for (const [name, binding] of targets) {
      if (!binding) continue;
      const target = hostingWorkloadTarget(binding);
      if (!target) {
        if (binding.workerPoolName) throw new Error('The worker has conflicting Cloud Run bindings.');
        continue;
      }
      if (target.kind === 'workerPools') {
        const { status } = await this.getDeployStatus(environment, target.resource);
        deployments.push({ id: target.resource, status, service: name, type: 'workerPool' });
        continue;
      }
      if (binding.resourceType === 'scheduledJob' || target.kind === 'jobs') {
        const jobName = target.resource;
        if (binding.releaseIdentityUnknown || binding.resourceUid) {
          const job = await this.getCloudRunJob(jobName, token);
          if (binding.releaseIdentityUnknown || !job || !this.matchesDeployment(job, 'jobs', jobName, binding.resourceUid)) {
            throw new Error(`Cloud Run job ${jobName} does not match its recorded resource identity.`);
          }
        }
        const executions = await this.listCloudRunJobExecutions(jobName, token, limit);
        for (const execution of executions) {
          deployments.push({
            id: this.lastPathSegment(execution.name) ?? jobName,
            status: this.executionStatus(execution),
            createdAt: execution.startTime ?? execution.createTime,
            updatedAt: execution.completionTime,
            service: name,
            type: 'jobExecution',
          });
        }
        continue;
      }

      const serviceId = target.resource;
      const service = await this.getCloudRunService(serviceId, token);
      if (binding.releaseIdentityUnknown || (binding.resourceUid && !service)
        || (service && !this.matchesDeployment(service, 'services', serviceId, binding.resourceUid))) {
        throw new Error(`Cloud Run service ${serviceId} does not match its recorded resource identity.`);
      }
      const revisions = await this.listCloudRunRevisions(serviceId, token, limit);
      if (revisions.length === 0) {
        const readiness = this.cloudRunReadiness(service, Boolean(binding.resourceUid));
        deployments.push({
          id: serviceId,
          status: readiness.ready ? 'deployed' : readiness.error ? 'failed' : 'unknown',
          url: service?.uri ?? binding.url,
          service: name,
          type: 'service',
        });
        continue;
      }
      for (const revision of revisions) {
        const readiness = this.cloudRunReadiness({
          name: revision.name ?? serviceId,
          uid: '',
          generation: '',
          terminalCondition: revision.terminalCondition,
          conditions: revision.conditions,
          reconciling: revision.reconciling,
        });
        deployments.push({
          id: this.lastPathSegment(revision.name) ?? serviceId,
          status: readiness.ready ? 'deployed' : readiness.error ? 'failed' : 'deploying',
          createdAt: revision.createTime,
          updatedAt: revision.updateTime,
          url: service?.uri ?? binding.url,
          service: name,
          type: 'revision',
          logUri: revision.logUri,
        });
      }
    }

    deployments.sort((a, b) => {
      const at = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const bt = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return bt - at;
    });
    return deployments.slice(0, limit);
  }

  private async observedJobDeployment(job: CloudRunJob, token: string): Promise<Pick<ObservedService, 'deployment'>> {
    if (!job.name || !this.credentials) return {};
    const prefix = `projects/${this.credentials.projectId}/locations/${this.credentials.region}/jobs/`;
    if (!job.name.startsWith(prefix) || job.name.slice(prefix.length).includes('/')) return {};
    try {
      const executions = await this.listCloudRunJobExecutionsStrict(job.name.slice(prefix.length), token);
      const ids = new Set<string>();
      if (executions.some(execution => !execution.name?.startsWith(`${job.name}/executions/`)
        || execution.name.slice(`${job.name}/executions/`.length).includes('/') || execution.job !== job.name
        || !execution.createTime || !Number.isFinite(Date.parse(execution.createTime))
        || ids.has(execution.name) || !ids.add(execution.name))) return {};
      const latest = [...executions].sort((left, right) => Date.parse(right.createTime!) - Date.parse(left.createTime!))[0];
      if (!latest?.name) return {};
      const container = latest.template?.containers?.[0];
      const values = this.observedEnvFromContainer(container);
      return { deployment: { id: latest.name, createdAt: latest.createTime,
        status: this.executionStatus(latest),
        activeDeploymentIds: executions.filter(execution => (execution.runningCount ?? 0) > 0 || !execution.completionTime && this.executionStatus(execution) === 'running').map(execution => execution.name!).sort(),
        activeDeploymentCoverage: 'instances',
        envVarHashes: values.envVarHashes,
        configurationState: container && values.envVarKeys.every(key => Object.hasOwn(values.envVarHashes, key)) ? 'resolved' : 'unknown',
      } };
    } catch { return {}; }
  }

  private observedServiceDeployment(service: CloudRunService, ready: boolean): Pick<ObservedService, 'deployment'> {
    const prefix = `${service.name}/revisions/`;
    const revisionId = (id: unknown): string | undefined => typeof id === 'string' && id.length > 0
      ? id.startsWith(prefix) && !id.slice(prefix.length).includes('/') ? id
        : !id.includes('/') ? `${prefix}${id}` : undefined
      : undefined;
    const id = revisionId(service.latestReadyRevision);
    if (!id) return {};
    const traffic = service.trafficStatuses;
    const known = Array.isArray(traffic) && traffic.every(target => revisionId(target.revision)
      && (target.percent === undefined || Number.isInteger(target.percent) && target.percent >= 0 && target.percent <= 100));
    return { deployment: { id, status: ready ? 'ready' : 'unknown',
      ...(known ? { activeDeploymentIds: [...new Set(traffic!.filter(target => (target.percent ?? 0) > 0 || Boolean(target.tag)).map(target => revisionId(target.revision)!))].sort(), activeDeploymentCoverage: 'traffic' as const } : {}),
    } };
  }

  /** The broad and environment-scoped inventories must agree about worker identity and read failures. */
  private async workerPoolInventory(bindings: ParsedHostingBindings, token: string, environmentId?: string) {
    const services: ObservedService[] = [];
    const warnings: string[] = [];
    const entries = Object.entries(bindings.services ?? {}).filter(([, binding]) => binding.workerPoolName);
    // Legacy service-only environments predate worker pools and do not require list permission.
    if (!entries.length && !bindings.engine) return { services, warnings };
    if (!this.credentials || bindings.projectId !== this.credentials.projectId || bindings.environmentId !== this.credentials.region) {
      return { services, warnings: ['The worker pool project or region could not be verified.'] };
    }
    const { projectId, region } = this.credentials;
    const base = `projects/${projectId}/locations/${region}/workerPools`;
    let pools;
    try {
      pools = await this.listCloudRunResources<{ name: string; labels?: Record<string, string> }>(
        'https://run.googleapis.com/v2/' + base, 'workerPools', token);
    } catch {
      return { services, warnings: ['Cloud Run could not list worker pools. Check read access to this project and region.'] };
    }
    const byName = new Map(pools.map(pool => [pool.name, pool]));
    const seen = new Set<string>();
    for (const [name, binding] of entries) {
      const target = hostingWorkloadTarget(binding);
      const fullName = base + '/' + binding.workerPoolName;
      const pool = target?.kind === 'workerPools' && verifiedWorkerPool(byName.get(fullName), binding, fullName, name);
      if (!pool || seen.has(fullName)) {
        warnings.push(`Cloud Run could not verify the original worker pool for ${name}.`);
        continue;
      }
      seen.add(fullName);
      const { status } = workerPoolEvidence(binding, pool, fullName, name);
      services.push({
        name, externalId: target.resource, resourceUid: pool.uid, workloadKind: 'worker', customDomains: [], config: {},
        ...this.observedEnvFromContainer(pool.template.containers[0]),
        status: status === 'deployed' ? 'running' : status === 'failed' ? 'failed' : 'unknown',
      });
    }
    if (environmentId && pools.some(pool => pool.labels?.['hv-environment'] === environmentId.toLowerCase()
      && !entries.some(([, binding]) => pool.name === base + '/' + binding.workerPoolName))) {
      warnings.push('Cloud Run reports a worker pool for this environment without a matching saved identity.');
    }
    return { services, warnings };
  }

  async observe(environment: Environment): Promise<ObservedState> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const bindings = parseHostingBindings(environment);
    const observedAt = new Date().toISOString();

    if (!bindings.projectId) {
      return {
        provider: this.name,
        observedAt,
        projectExists: false,
        services: [],
        databases: [],
        partial: false,
        warnings: [],
      };
    }
    if (bindings.environmentId && bindings.environmentId !== this.credentials.region) {
      throw new Error(
        `Bound Cloud Run environment is in ${bindings.environmentId}, but desired hosting.region is ${this.credentials.region}. Region changes require an explicit teardown and recreate; Hypervibe will not create a cross-region replacement over existing bindings.`
      );
    }
    if (bindings.projectId !== this.credentials.projectId) {
      throw new Error(`Bound Cloud Run project ${bindings.projectId} does not match connected project ${this.credentials.projectId}. Reconnect the exact target before observing workloads.`);
    }

    const token = await this.getAccessToken();
    const prefix = this.environmentResourcePrefix(environment);
    const environmentLabel = this.labelValue(environment.name);
    const serviceBindings = bindings.services ?? {};
    const warnings: string[] = [];
    const services: ObservedService[] = [];
    let serviceObservationKnown = true;

    let domainMappings: CloudRunDomainMapping[] = [];
    let domainObservationKnown = true;
    if (this.domainMappingRegionSupported()) {
      try {
        domainMappings = await this.listCloudRunDomainMappings(token);
      } catch (error) {
        domainObservationKnown = false;
        warnings.push(`Failed to list Cloud Run domain mappings: ${this.formatError(error)}`);
      }
    }
    const mappingsByRoute = new Map<string, CloudRunDomainMapping[]>();
    for (const mapping of domainMappings) {
      const route = mapping.spec?.routeName ?? mapping.status?.mappedRouteName;
      if (!route) {
        throw new Error(`Cloud Run domain mapping ${mapping.metadata?.name ?? 'unknown'} did not expose its mapped route.`);
      }
      mappingsByRoute.set(route, [
        ...(mappingsByRoute.get(route) ?? []),
        mapping,
      ]);
    }

    const diagnostics: FailureDiagnostic[] = [];
    let liveServices: CloudRunService[] = [];
    try {
      liveServices = await this.listCloudRunServices(token);
    } catch (error) {
      serviceObservationKnown = false;
      warnings.push(`Failed to list Cloud Run services: ${error instanceof Error ? error.message : String(error)}`);
      diagnostics.push(this.scrubDiagnostic(classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'observe_hosting' }), [token]));
    }

    for (const liveService of liveServices) {
      const externalId = this.lastPathSegment(liveService.name);
      if (!externalId) continue;
      const bindingKey = Object.entries(serviceBindings)
        .find(([, binding]) => binding?.serviceId === externalId)?.[0];
      if (liveService.labels?.['infraprint-environment'] !== environmentLabel && !bindingKey) {
        continue;
      }

      const liveUid = typeof liveService.uid === 'string' && liveService.uid.trim().length > 0
        && liveService.uid === liveService.uid.trim() ? liveService.uid : undefined;
      const boundUid = bindingKey ? serviceBindings[bindingKey]?.resourceUid : undefined;
      const matchesOriginal = this.matchesDeployment(liveService, 'services', externalId, boundUid)
        && !(bindingKey && serviceBindings[bindingKey]?.releaseIdentityUnknown);
      const identityKnown = liveUid !== undefined && matchesOriginal;
      if (!identityKnown) {
        serviceObservationKnown = false;
        warnings.push(`Cloud Run workload ${externalId} has a missing or different provider lifetime identity.`);
      }
      const container = this.primaryContainer(liveService);
      const readiness = this.cloudRunReadiness(liveService, Boolean(boundUid));
      const startCommand = this.containerStartCommand(container);
      const healthCheckPath = container?.startupProbe?.httpGet?.path ?? container?.livenessProbe?.httpGet?.path;
      const releaseCommandHash = liveService.annotations?.[CLOUD_RUN_RELEASE_COMMAND_HASH_ANNOTATION];
      const cacheNetwork = this.normalizedVpcAccess(this.serviceVpcAccess(liveService));
      let publicAccess: boolean | undefined;
      try {
        publicAccess = await this.observePublicInvoker(externalId, token);
      } catch (error) {
        serviceObservationKnown = false;
        warnings.push(`Failed to read Cloud Run IAM policy for ${externalId}: ${this.formatError(error)}`);
        diagnostics.push(this.scrubDiagnostic(classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'observe_hosting' }), [token]));
      }
      const serviceMappings = mappingsByRoute.get(externalId) ?? [];
      services.push({
        name: this.observedServiceName(externalId, liveService.labels, bindingKey, prefix),
        externalId,
        ...(liveUid ? { resourceUid: liveUid } : {}),
        // Workers deploy with internal-only ingress; classify by it so the
        // diff can converge a manually flipped ingress back to the spec.
        workloadKind: liveService.ingress === 'INGRESS_TRAFFIC_INTERNAL_ONLY' ? 'worker' : 'web',
        ...(liveService.uri ? { url: liveService.uri } : {}),
        customDomains: serviceMappings.map((mapping) => mapping.metadata!.name!).sort(),
        ...(serviceMappings.length > 0
          ? {
              customDomainStatus: Object.fromEntries(serviceMappings.map((mapping) => [
                mapping.metadata!.name!,
                {
                  providerVerified: this.domainMappingReady(mapping),
                  certificateStatus: this.domainMappingCertificateStatus(mapping),
                  dnsConfigured: this.domainMappingReady(mapping),
                  dnsRecords: this.domainMappingDnsRecords(mapping, mapping.metadata!.name!),
                },
              ])),
            }
          : {}),
        config: {
          ...(startCommand ? { startCommand } : {}),
          ...(releaseCommandHash ? { releaseCommandHash } : {}),
          ...(healthCheckPath ? { healthCheckPath } : {}),
          ...(publicAccess === undefined ? {} : { public: publicAccess }),
          ...(cacheNetwork ? { cacheNetwork } : {}),
        },
        ...this.observedEnvFromContainer(container),
        ...(matchesOriginal ? this.observedServiceDeployment(liveService, readiness.ready) : {}),
        status: !identityKnown ? 'unknown' : readiness.ready ? 'running' : readiness.error ? 'failed' : 'unknown',
        maintenance: {
          state: !identityKnown ? 'unknown' : liveService.scaling?.scalingMode === 'MANUAL'
            && liveService.scaling.manualInstanceCount === 0
            ? 'suspended'
            : readiness.ready ? 'running' : 'unknown',
          providerState: {
            scaling: liveService.scaling ?? { scalingMode: 'AUTOMATIC' },
          },
        },
      });
    }

    let liveJobs: CloudRunJob[] = [];
    try {
      liveJobs = await this.listCloudRunJobs(token);
    } catch (error) {
      serviceObservationKnown = false;
      warnings.push(`Failed to list Cloud Run jobs: ${error instanceof Error ? error.message : String(error)}`);
      diagnostics.push(this.scrubDiagnostic(classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'observe_hosting' }), [token]));
    }

    for (const liveJob of liveJobs) {
      const externalId = this.lastPathSegment(liveJob.name);
      if (!externalId) continue;
      const bindingKey = Object.entries(serviceBindings)
        .find(([, binding]) => binding?.jobName === externalId)?.[0];
      if (liveJob.labels?.['infraprint-environment'] !== environmentLabel && !bindingKey) {
        continue;
      }

      const schedulerJobName = this.schedulerResourceName(
        externalId,
        bindingKey ? serviceBindings[bindingKey]?.schedulerJobName : undefined
      );
      let schedulerJob: CloudSchedulerJob | null = null;
      let schedulerObserved = false;
      try {
        schedulerJob = await this.getCloudSchedulerJob(schedulerJobName, token);
        schedulerObserved = true;
      } catch (error) {
        serviceObservationKnown = false;
        warnings.push(`Failed to read Cloud Scheduler job ${schedulerJobName}: ${error instanceof Error ? error.message : String(error)}`);
        diagnostics.push(this.scrubDiagnostic(classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'observe_hosting' }), [token]));
      }

      const container = this.primaryJobContainer(liveJob);
      const readiness = this.cloudRunReadiness(liveJob);
      const startCommand = this.containerStartCommand(container);
      const pendingActivation = bindingKey ? serviceBindings[bindingKey]?.scheduleActivation : undefined;
      const boundUid = bindingKey ? serviceBindings[bindingKey]?.resourceUid : undefined;
      const identityKnown = this.matchesDeployment(liveJob, 'jobs', externalId, boundUid)
        && !(bindingKey && serviceBindings[bindingKey]?.releaseIdentityUnknown);
      if (!identityKnown) {
        serviceObservationKnown = false;
        warnings.push(`Scheduled workload ${externalId} has a different provider lifetime identity.`);
      }
      const parent = `projects/${this.credentials.projectId}/locations/${this.credentials.region}`;
      const exactJob = liveJob.name === `${parent}/jobs/${externalId}`;
      const pendingIdentityMatches = pendingActivation?.jobName === externalId
        && pendingActivation?.jobUid === liveJob.uid
        && exactJob;
      if (pendingActivation && !pendingIdentityMatches) {
        serviceObservationKnown = false;
        warnings.push(`Scheduled workload ${externalId} no longer matches its pending activation identity or trigger state.`);
      }
      const scheduleActivationPending = Boolean(pendingActivation && pendingIdentityMatches && schedulerObserved);
      const cacheNetwork = this.normalizedVpcAccess(liveJob.template?.template?.vpcAccess);
      services.push({
        name: this.observedServiceName(externalId, liveJob.labels, bindingKey, prefix),
        externalId: bindingKey && serviceBindings[bindingKey]?.serviceId === externalId
          ? externalId : schedulerJob ? schedulerJobName : externalId,
        ...(scheduleActivationPending ? { scheduleActivationPending: true } : {}),
        workloadKind: 'cron',
        customDomains: [],
        config: {
          ...(startCommand ? { startCommand } : {}),
          ...(schedulerJob?.schedule ? { cronSchedule: schedulerJob.schedule } : {}),
          ...(cacheNetwork ? { cacheNetwork } : {}),
        },
        ...this.observedEnvFromContainer(container),
        ...(identityKnown ? await this.observedJobDeployment(liveJob, token) : {}),
        status: !identityKnown ? 'unknown' : scheduleActivationPending && !schedulerJob ? 'empty' : readiness.ready ? 'running' : readiness.error ? 'failed' : 'unknown',
        maintenance: {
          state: schedulerJob?.state === 'PAUSED'
            ? 'suspended'
            : schedulerJob?.state === 'ENABLED' ? 'running' : 'unknown',
          providerState: {
            schedulerState: schedulerJob?.state ?? 'unknown',
            schedulerTargetVerified: identityKnown && exactJob && (!pendingActivation || pendingIdentityMatches)
              && Boolean(verifiedSchedulerTarget(schedulerJob, parent, schedulerJobName, externalId)),
          },
        },
      });
    }

    const pools = await this.workerPoolInventory(bindings, token, environment.id);
    services.push(...pools.services);
    warnings.push(...pools.warnings);
    if (pools.warnings.length) serviceObservationKnown = false;
    return {
      provider: this.name,
      observedAt,
      projectExists: true,
      projectId: bindings.projectId,
      environmentId: bindings.environmentId ?? this.credentials.region,
      services,
      databases: [],
      completeness: {
        project: 'complete',
        environment: 'complete',
        services: domainObservationKnown && serviceObservationKnown ? 'complete' : 'unknown',
        databases: 'unknown',
        caches: 'unknown',
        storage: 'complete',
      },
      partial: warnings.length > 0,
      warnings,
      ...(diagnostics.length ? { diagnostics } : {}),
    };
  }

  async inspectEnvironmentResources(
    request: ProviderInspectionRequest
  ): Promise<Record<string, unknown>> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const boundRegion = typeof request.binding?.environmentId === 'string'
      ? request.binding.environmentId
      : undefined;
    if (boundRegion) this.configureTarget({ region: boundRegion });

    const token = await this.getAccessToken();
    const environmentLabel = request.environment
      ? this.labelValue(request.environment.name)
      : undefined;
    const bindings = parseHostingBindings({ platformBindings: request.binding ?? {} });
    const serviceBindings = bindings.services ?? {};
    const boundIds = new Set(Object.values(serviceBindings).flatMap((binding) => [
      typeof binding.serviceId === 'string' ? binding.serviceId : undefined,
      typeof binding.jobName === 'string' ? binding.jobName : undefined,
      typeof binding.schedulerJobName === 'string' ? binding.schedulerJobName : undefined,
    ].filter((value): value is string => Boolean(value))));
    const deterministicNames = new Map<string, { name: string; resourceType: 'service' | 'scheduledJob' | 'taskJob' }>();
    if (request.environment) {
      const boundProjectId = typeof request.binding?.projectId === 'string'
        ? request.binding.projectId
        : this.credentials.projectId;
      const prefix = this.environmentResourcePrefix(request.environment, boundProjectId);
      for (const serviceName of request.serviceNames ?? []) {
        for (const providerName of [
          this.workloadResourceName({ ...request.environment, platformBindings: { projectId: boundProjectId } }, serviceName),
          this.stableResourceName(`${prefix}-${serviceName}`),
        ]) {
          deterministicNames.set(providerName, { name: serviceName, resourceType: 'service' });
          deterministicNames.set(this.schedulerResourceName(providerName), { name: serviceName, resourceType: 'scheduledJob' });
          deterministicNames.set(this.migrationJobName(providerName), { name: `${serviceName}-migration`, resourceType: 'taskJob' });
        }
      }
    }
    const [liveServices, liveJobs] = await Promise.all([
      this.listCloudRunServices(token),
      this.listCloudRunJobs(token),
    ]);
    const warnings: string[] = [];
    const resources: Array<Record<string, unknown>> = [];

    for (const liveService of liveServices) {
      const id = this.lastPathSegment(liveService.name);
      if (!id) continue;
      const managedEnvironment = liveService.labels?.['infraprint-environment'];
      const deterministicService = deterministicNames.get(id);
      resources.push({
        id,
        name: liveService.labels?.['infraprint-service'] ?? deterministicService?.name ?? id,
        workloadKind: liveService.ingress === 'INGRESS_TRAFFIC_INTERNAL_ONLY' ? 'worker' : 'web',
        resourceType: 'service',
        managedByHypervibe: Boolean(managedEnvironment || deterministicService),
        managedEnvironment: managedEnvironment ?? null,
        matchesEnvironment: Boolean(
          boundIds.has(id)
          || Boolean(deterministicService)
          || (environmentLabel && managedEnvironment === environmentLabel)
        ),
        ...(liveService.uri ? { url: liveService.uri } : {}),
      });
    }

    for (const liveJob of liveJobs) {
      const jobName = this.lastPathSegment(liveJob.name);
      if (!jobName) continue;
      const boundJob = Object.values(serviceBindings).find((binding) => binding.jobName === jobName);
      const schedulerJobName = this.schedulerResourceName(
        jobName,
        typeof boundJob?.schedulerJobName === 'string' ? boundJob.schedulerJobName : undefined
      );
      let schedulerJob: CloudSchedulerJob | null = null;
      try {
        schedulerJob = await this.getCloudSchedulerJob(schedulerJobName, token);
      } catch (error) {
        warnings.push(`Failed to inspect Cloud Scheduler job ${schedulerJobName}: ${this.formatError(error)}`);
      }
      const managedEnvironment = liveJob.labels?.['infraprint-environment'];
      const deterministicService = deterministicNames.get(jobName)
        ?? deterministicNames.get(schedulerJobName);
      resources.push({
        id: schedulerJob ? schedulerJobName : jobName,
        name: liveJob.labels?.['infraprint-service'] ?? deterministicService?.name ?? jobName,
        workloadKind: 'cron',
        resourceType: deterministicService?.resourceType ?? 'scheduledJob',
        jobName,
        schedulerJobName: schedulerJob ? schedulerJobName : null,
        schedulerState: schedulerJob?.state ?? null,
        managedByHypervibe: Boolean(managedEnvironment || deterministicService),
        managedEnvironment: managedEnvironment ?? null,
        matchesEnvironment: Boolean(
          boundIds.has(jobName)
          || boundIds.has(schedulerJobName)
          || Boolean(deterministicService)
          || (environmentLabel && managedEnvironment === environmentLabel)
        ),
      });
    }

    const schedulerKnown = warnings.length === 0;
    const pools = await this.workerPoolInventory(bindings, token, request.environment?.id);
    warnings.push(...pools.warnings);
    for (const pool of pools.services) {
      resources.push({ name: pool.name, id: pool.externalId, workloadKind: pool.workloadKind, resourceType: 'workerPool',
        matchesEnvironment: true, managedByHypervibe: true });
    }
    const matched = resources.filter((resource) => resource.matchesEnvironment === true);
    const selected = matched.slice(0, request.limit);
    const otherResources = resources
      .filter((resource) => resource.matchesEnvironment !== true)
      .slice(0, request.limit)
      .map(({ matchesEnvironment: _matchesEnvironment, ...resource }) => resource);
    return {
      observation: selected.length > 0 ? 'present' : pools.warnings.length ? 'unknown' : 'absent',
      resource: 'environment',
      project: { id: this.credentials.projectId },
      environment: {
        name: request.environment?.name,
        region: this.credentials.region,
      },
      services: selected,
      otherResources,
      completeness: {
        services: pools.warnings.length || selected.length < matched.length ? 'unknown' : 'complete',
        scheduler: schedulerKnown ? 'complete' : 'unknown',
      },
      partial: selected.length < matched.length || otherResources.length < resources.length - matched.length || warnings.length > 0,
      warnings,
    };
  }

  async inspectServiceResources(
    request: ProviderInspectionRequest
  ): Promise<Record<string, unknown>> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const token = await this.getAccessToken();
    const { projectId } = this.credentials;
    const selectedId = request.id?.trim();
    if (selectedId) {
      const identity = this.cloudRunServiceIdentity(selectedId);
      if (!identity) {
        throw new Error(`Cloud Run service id must match projects/${projectId}/locations/{location}/services/{service}.`);
      }
      const response = await fetch(`https://run.googleapis.com/v2/${selectedId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.status === 404) {
        return {
          observation: 'absent',
          resource: 'service',
          project: { id: projectId },
          services: [],
          id: selectedId,
          truncated: false,
          partial: false,
        };
      }
      if (!response.ok) {
        const body = (await response.text()).slice(0, 500);
        throw new Error(`Cloud Run service lookup failed: ${response.status}${body ? ` ${body}` : ''}`);
      }
      const service = await response.json() as CloudRunService | null;
      if (service?.name !== selectedId) {
        throw new Error(`Cloud Run returned a different service identity; expected ${selectedId}.`);
      }
      return {
        observation: 'present',
        resource: 'service',
        project: { id: projectId },
        services: [this.inspectedCloudRunService(service)],
        truncated: false,
        partial: false,
      };
    }

    const locationSegment = request.region ? encodeURIComponent(request.region) : '-';
    const candidates: CloudRunService[] = [];
    const unreachableLocations = new Set<string>();
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    let truncated = false;

    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const query = new URLSearchParams({ pageSize: String(Math.min(request.limit, 100)) });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await fetch(
        `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${locationSegment}/services?${query.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) {
        const body = (await response.text()).slice(0, 500);
        throw new Error(`Cloud Run service inventory failed in ${request.region ?? 'all locations'}: ${response.status}${body ? ` ${body}` : ''}`);
      }
      const page = await response.json() as {
        services?: CloudRunService[];
        nextPageToken?: string;
        unreachable?: string[];
      };
      for (const unreachable of page.unreachable ?? []) {
        if (typeof unreachable === 'string' && unreachable.trim()) {
          unreachableLocations.add(unreachable.trim());
        }
      }
      for (const service of page.services ?? []) {
        const identity = this.cloudRunServiceIdentity(service.name);
        if (!identity || (request.region && identity.location !== request.region)) {
          throw new Error(`Cloud Run returned an invalid service identity: ${service.name}`);
        }
        if (!request.name || service.name === request.name || identity.service === request.name) {
          candidates.push(service);
        }
      }

      if (!request.name && candidates.length > request.limit) {
        truncated = true;
        break;
      }
      if (request.name && candidates.length > 1) {
        truncated = Boolean(page.nextPageToken);
        break;
      }

      pageToken = page.nextPageToken;
      if (!pageToken) break;
      if (seenPageTokens.has(pageToken)) {
        throw new Error('Cloud Run service inventory returned a repeated page token');
      }
      seenPageTokens.add(pageToken);
      if (pageNumber === 99) {
        throw new Error('Cloud Run service inventory exceeded the bounded page limit');
      }
    }

    const warnings = unreachableLocations.size > 0
      ? [`Cloud Run service inventory could not reach locations: ${[...unreachableLocations].sort().join(', ')}`]
      : [];
    const services = candidates.slice(0, request.limit).map((service) => this.inspectedCloudRunService(service));
    const incompleteNameSearch = Boolean(request.name && warnings.length > 0);
    return {
      observation: request.name && candidates.length > 1
        ? 'ambiguous'
        : incompleteNameSearch
        ? 'unknown'
        : services.length > 0
        ? 'present'
        : warnings.length > 0
        ? 'unknown'
        : 'absent',
      resource: 'service',
      project: { id: projectId },
      region: request.region ?? 'all',
      services,
      ...(request.name ? { name: request.name } : {}),
      truncated: truncated || candidates.length > request.limit,
      partial: warnings.length > 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async inspectSecretResources(
    request: ProviderInspectionRequest
  ): Promise<Record<string, unknown>> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const token = await this.getAccessToken();
    const { projectId } = this.credentials;
    let cachedProjectNumber: string | undefined;
    const resolveProjectNumber = async (): Promise<string | undefined> => {
      if (cachedProjectNumber !== undefined) return cachedProjectNumber;
      const resolved = await readGcpProjectNumber(token, projectId);
      cachedProjectNumber = resolved ?? undefined;
      return cachedProjectNumber;
    };

    const selectedId = request.id?.trim();
    if (selectedId) {
      const identity = this.secretIdentity(selectedId);
      if (!identity) {
        throw new Error(`Secret Manager secret id must match projects/${projectId}/secrets/{secret}.`);
      }
      const response = await fetch(`https://secretmanager.googleapis.com/v1/${selectedId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.status === 404) {
        return {
          observation: 'absent',
          resource: 'secret',
          project: { id: projectId },
          secrets: [],
          id: selectedId,
          truncated: false,
          partial: false,
        };
      }
      if (!response.ok) {
        const body = (await response.text()).slice(0, 500);
        throw new Error(`Secret Manager secret lookup failed: ${response.status}${body ? ` ${body}` : ''}`);
      }
      const secret = await response.json() as SecretManagerSecret | null;
      const rawName = secret?.name ?? '';
      let returnedIdentity = this.secretIdentity(rawName);
      if (!returnedIdentity && /^projects\/[1-9]\d*\/secrets\/[^/]+$/.test(rawName)) {
        returnedIdentity = this.secretIdentity(rawName, await resolveProjectNumber());
      }
      if (!secret || !returnedIdentity || returnedIdentity.secret !== identity.secret) {
        throw new Error(`Secret Manager returned a different secret identity; expected ${selectedId}.`);
      }
      return {
        observation: 'present',
        resource: 'secret',
        project: { id: projectId },
        secrets: [this.inspectedSecret(secret, returnedIdentity.secret)],
        truncated: false,
        partial: false,
      };
    }

    const candidates: Array<{ secret: SecretManagerSecret; secretId: string }> = [];
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    let truncated = false;

    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const query = new URLSearchParams({ pageSize: String(Math.min(request.limit, 100)) });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await fetch(
        `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/secrets?${query.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) {
        const body = (await response.text()).slice(0, 500);
        throw new Error(`Secret Manager secret inventory failed: ${response.status}${body ? ` ${body}` : ''}`);
      }
      const page = await response.json() as SecretManagerSecretList;
      for (const secret of page.secrets ?? []) {
        const rawName = secret.name ?? '';
        let identity = this.secretIdentity(rawName);
        if (!identity && /^projects\/[1-9]\d*\/secrets\/[^/]+$/.test(rawName)) {
          identity = this.secretIdentity(rawName, await resolveProjectNumber());
        }
        if (!identity) {
          throw new Error(`Secret Manager returned an invalid secret identity: ${rawName || '(missing)'}`);
        }
        const normalizedId = `projects/${projectId}/secrets/${identity.secret}`;
        if (!request.name || normalizedId === request.name || identity.secret === request.name) {
          candidates.push({ secret, secretId: identity.secret });
        }
      }

      if (!request.name && candidates.length > request.limit) {
        truncated = true;
        break;
      }
      if (request.name && candidates.length > 1) {
        truncated = Boolean(page.nextPageToken);
        break;
      }

      pageToken = page.nextPageToken;
      if (!pageToken) break;
      if (seenPageTokens.has(pageToken)) {
        throw new Error('Secret Manager secret inventory returned a repeated page token');
      }
      seenPageTokens.add(pageToken);
      if (pageNumber === 99) {
        throw new Error('Secret Manager secret inventory exceeded the bounded page limit');
      }
    }

    const secrets = candidates
      .slice(0, request.limit)
      .map(({ secret, secretId }) => this.inspectedSecret(secret, secretId));
    return {
      observation: request.name && candidates.length > 1
        ? 'ambiguous'
        : secrets.length > 0
        ? 'present'
        : 'absent',
      resource: 'secret',
      project: { id: projectId },
      secrets,
      ...(request.name ? { name: request.name } : {}),
      truncated: truncated || candidates.length > request.limit,
      partial: false,
    };
  }

  async destroyRetainedResource(
    target: ProviderRetainedResourceTarget
  ): Promise<Receipt> {
    if (!this.credentials) {
      return { success: false, message: 'Cloud Run adapter is not connected.' };
    }
    const { projectId } = this.credentials;
    if (target.providerScope.projectId !== projectId) {
      return {
        success: false,
        message: 'Retained resource project scope does not match the connected Google Cloud project.',
        error: `Expected project ${projectId}, got ${target.providerScope.projectId ?? '(missing)'}.`,
      };
    }

    const token = await this.getAccessToken();

    if (target.resource === 'service') {
      const identity = this.cloudRunServiceIdentity(target.id);
      if (!identity || identity.location !== target.providerScope.location) {
        return {
          success: false,
          message: 'Retained Cloud Run service id does not match its reviewed scope.',
          error: `Expected projects/${projectId}/locations/${target.providerScope.location ?? '{location}'}/services/{service}, got ${target.id}.`,
        };
      }
      const readResponse = await fetch(`https://run.googleapis.com/v2/${target.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (readResponse.status === 404) {
        return { success: true, message: `Retained Cloud Run service ${target.id} is already absent.` };
      }
      if (!readResponse.ok) {
        const body = (await readResponse.text()).slice(0, 500);
        return {
          success: false,
          message: `Could not verify retained Cloud Run service ${target.id} before deletion.`,
          error: `HTTP ${readResponse.status}${body ? ` ${body}` : ''}`,
        };
      }
      const live = await readResponse.json() as CloudRunService | null;
      if (live?.name !== target.id) {
        return {
          success: false,
          message: 'Cloud Run returned a different service identity before deletion.',
          error: `Expected ${target.id}, got ${live?.name ?? '(missing)'}.`,
        };
      }
      if (this.isHypervibeManagedCloudRunService(live)) {
        return {
          success: false,
          message: `Refused to delete Hypervibe-managed Cloud Run service ${target.id} through retained cleanup.`,
          error: 'Remove managed services from the desired spec with hv_spec and apply via hv_plan/hv_apply.',
        };
      }
      const deleteResponse = await fetch(`https://run.googleapis.com/v2/${target.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (deleteResponse.status === 404) {
        return { success: true, message: `Retained Cloud Run service ${target.id} is already absent.` };
      }
      if (!deleteResponse.ok) {
        const body = (await deleteResponse.text()).slice(0, 500);
        return {
          success: false,
          message: `Deleting retained Cloud Run service ${target.id} failed.`,
          error: `HTTP ${deleteResponse.status}${body ? ` ${body}` : ''}`,
        };
      }
      const operation = await deleteResponse.json() as ArtifactRegistryOperation;
      await this.waitForGcpRegionalOperation(
        token,
        'https://run.googleapis.com/v2',
        'Cloud Run',
        operation,
        identity.location
      );
      return { success: true, message: `Deleted retained Cloud Run service ${target.id}.` };
    }

    if (target.resource === 'artifact') {
      const identity = this.artifactRepositoryIdentity(target.id);
      if (!identity || identity.location !== target.providerScope.location) {
        return {
          success: false,
          message: 'Retained Artifact Registry repository id does not match its reviewed scope.',
          error: `Expected projects/${projectId}/locations/${target.providerScope.location ?? '{location}'}/repositories/{repository}, got ${target.id}.`,
        };
      }
      this.configureTarget({ region: identity.location });
      const live = await this.getArtifactRepository(target.id, token);
      if (!live) {
        return { success: true, message: `Retained Artifact Registry repository ${target.id} is already absent.` };
      }
      if (this.isHypervibeManagedArtifactRepository(live, identity.repository)) {
        return {
          success: false,
          message: `Refused to delete Hypervibe-managed Artifact Registry repository ${target.id} through retained cleanup.`,
          error: 'Hypervibe-managed build repositories cannot be deleted through retained resource cleanup.',
        };
      }
      const deleteResponse = await fetch(`https://artifactregistry.googleapis.com/v1/${target.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (deleteResponse.status === 404) {
        return { success: true, message: `Retained Artifact Registry repository ${target.id} is already absent.` };
      }
      if (!deleteResponse.ok) {
        const body = (await deleteResponse.text()).slice(0, 500);
        return {
          success: false,
          message: `Deleting retained Artifact Registry repository ${target.id} failed.`,
          error: `HTTP ${deleteResponse.status}${body ? ` ${body}` : ''}`,
        };
      }
      const operation = await deleteResponse.json() as ArtifactRegistryOperation;
      await this.waitForGcpRegionalOperation(
        token,
        'https://artifactregistry.googleapis.com/v1',
        'Artifact Registry',
        operation,
        identity.location
      );
      return { success: true, message: `Deleted retained Artifact Registry repository ${target.id}.` };
    }

    if (target.resource === 'secret') {
      const identity = this.secretIdentity(target.id);
      if (!identity) {
        return {
          success: false,
          message: 'Retained Secret Manager secret id does not match its reviewed scope.',
          error: `Expected projects/${projectId}/secrets/{secret}, got ${target.id}.`,
        };
      }
      const readResponse = await fetch(`https://secretmanager.googleapis.com/v1/${target.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (readResponse.status === 404) {
        return { success: true, message: `Retained Secret Manager secret ${target.id} is already absent.` };
      }
      if (!readResponse.ok) {
        const body = (await readResponse.text()).slice(0, 500);
        return {
          success: false,
          message: `Could not verify retained Secret Manager secret ${target.id} before deletion.`,
          error: `HTTP ${readResponse.status}${body ? ` ${body}` : ''}`,
        };
      }
      const live = await readResponse.json() as SecretManagerSecret | null;
      const rawName = live?.name ?? '';
      let returnedIdentity = this.secretIdentity(rawName);
      if (!returnedIdentity && /^projects\/[1-9]\d*\/secrets\/[^/]+$/.test(rawName)) {
        const projectNumber = await readGcpProjectNumber(token, projectId);
        returnedIdentity = this.secretIdentity(rawName, projectNumber ?? undefined);
      }
      if (!live || !returnedIdentity || returnedIdentity.secret !== identity.secret) {
        return {
          success: false,
          message: 'Secret Manager returned a different secret identity before deletion.',
          error: `Expected ${target.id}, got ${rawName || '(missing)'}.`,
        };
      }
      if (this.isHypervibeManagedSecret(live.labels)) {
        return {
          success: false,
          message: `Refused to delete Hypervibe-managed Secret Manager secret ${target.id} through retained cleanup.`,
          error: 'Remove managed secrets from the desired spec with hv_spec and apply via hv_plan/hv_apply.',
        };
      }
      const deleteResponse = await deleteSecret(token, projectId, identity.secret);
      if (deleteResponse.status === 404) {
        return { success: true, message: `Retained Secret Manager secret ${target.id} is already absent.` };
      }
      if (!deleteResponse.ok) {
        const body = (await deleteResponse.text()).slice(0, 500);
        return {
          success: false,
          message: `Deleting retained Secret Manager secret ${target.id} failed.`,
          error: `HTTP ${deleteResponse.status}${body ? ` ${body}` : ''}`,
        };
      }
      return { success: true, message: `Deleted retained Secret Manager secret ${target.id}.` };
    }

    return {
      success: false,
      message: `Unsupported Cloud Run retained cleanup resource: ${target.resource}.`,
    };
  }

  async inspectArtifactResources(
    request: ProviderInspectionRequest
  ): Promise<Record<string, unknown>> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    if (request.region) this.configureTarget({ region: request.region });
    const selectedId = request.id?.trim();
    if (selectedId) {
      const identity = this.artifactRepositoryIdentity(selectedId);
      if (!identity) {
        throw new Error(`Artifact Registry repository id must match projects/${this.credentials.projectId}/locations/{location}/repositories/{repository}.`);
      }
      this.configureTarget({ region: identity.location });
      const repository = await this.getArtifactRepository(selectedId);
      return {
        observation: repository ? 'present' : 'absent',
        resource: 'artifact',
        project: { id: this.credentials.projectId },
        artifacts: repository ? [this.inspectedArtifactRepository(repository)] : [],
        ...(repository ? {} : { id: selectedId }),
        truncated: false,
        partial: false,
      };
    }

    const token = await this.getAccessToken();
    const { projectId } = this.credentials;
    const locations = request.region
      ? [request.region]
      : await this.listArtifactRegistryLocations(token);
    const candidates: ArtifactRepository[] = [];
    const warnings: string[] = [];
    let truncated = false;

    for (let locationIndex = 0; locationIndex < locations.length; locationIndex++) {
      const location = locations[locationIndex]!;
      const locationCandidates: ArtifactRepository[] = [];
      let locationTruncated = false;
      try {
        let pageToken: string | undefined;
        const seenPageTokens = new Set<string>();
        for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
          const query = new URLSearchParams({ pageSize: String(Math.min(request.limit, 100)) });
          if (pageToken) query.set('pageToken', pageToken);
          const parent = `projects/${projectId}/locations/${location}`;
          const response = await fetch(
            `https://artifactregistry.googleapis.com/v1/${parent}/repositories?${query.toString()}`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (!response.ok) {
            const body = (await response.text()).slice(0, 500);
            throw new Error(`${response.status}${body ? ` ${body}` : ''}`);
          }
          const page = await response.json() as ArtifactRepositoryList;
          for (const repository of page.repositories ?? []) {
            const identity = this.artifactRepositoryIdentity(repository.name);
            if (!identity || identity.location !== location) {
              throw new Error(`returned an invalid repository identity: ${repository.name}`);
            }
            if (!request.name || repository.name === request.name || identity.repository === request.name) {
              locationCandidates.push(repository);
            }
          }

          if (!request.name && candidates.length + locationCandidates.length > request.limit) {
            locationTruncated = true;
            break;
          }
          if (request.name && candidates.length + locationCandidates.length > 1) {
            locationTruncated = Boolean(page.nextPageToken) || locationIndex < locations.length - 1;
            break;
          }

          pageToken = page.nextPageToken;
          if (!pageToken) break;
          if (seenPageTokens.has(pageToken)) {
            throw new Error('returned a repeated page token');
          }
          seenPageTokens.add(pageToken);
          if (pageNumber === 99) {
            throw new Error('exceeded the bounded repository inventory page limit');
          }
        }
        candidates.push(...locationCandidates);
        truncated = truncated || locationTruncated;
      } catch (error) {
        if (request.region) {
          throw new Error(`Artifact Registry repository inventory failed in ${location}: ${error instanceof Error ? error.message : String(error)}`);
        }
        warnings.push(`Artifact Registry repository inventory failed in ${location}: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (truncated || (request.name && candidates.length > 1)) break;
    }

    const artifacts = candidates.slice(0, request.limit).map((repository) => this.inspectedArtifactRepository(repository));
    const incompleteNameSearch = Boolean(request.name && warnings.length > 0);
    return {
      observation: request.name && candidates.length > 1
        ? 'ambiguous'
        : incompleteNameSearch
        ? 'unknown'
        : artifacts.length > 0
        ? 'present'
        : warnings.length > 0
        ? 'unknown'
        : 'absent',
      resource: 'artifact',
      project: { id: projectId },
      region: request.region ?? 'all',
      artifacts,
      ...(request.name ? { name: request.name } : {}),
      truncated: truncated || candidates.length > request.limit,
      partial: warnings.length > 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async observeMaintenanceWorkload(
    environment: Environment,
    serviceId: string,
    workloadKind: MaintenanceWorkloadSnapshot['workloadKind']
  ): Promise<MaintenanceWorkloadObservation> {
    const token = await this.getAccessToken();
    const binding = Object.values(parseHostingBindings(environment).services ?? {})
      .find((candidate) => candidate.serviceId === serviceId
        || candidate.jobName === serviceId
        || candidate.schedulerJobName === serviceId);
    if (!binding) {
      return { serviceId, workloadKind, wasRunning: false, state: 'unknown', reason: 'maintenance_workload_unbound' };
    }
    if (workloadKind === 'cron') {
      try {
        const { schedulerJobName, jobName } = binding;
        if (!this.credentials || !schedulerJobName || !jobName
          || !/^[a-zA-Z0-9_-]+$/.test(schedulerJobName) || !/^[a-zA-Z0-9_-]+$/.test(jobName)
          || parseHostingBindings(environment).projectId !== this.credentials.projectId) {
          throw new Error('The scheduled workload identities are missing.');
        }
        const parent = `projects/${this.credentials.projectId}/locations/${this.credentials.region}`;
        const scheduler = await this.getCloudSchedulerJob(schedulerJobName, token);
        const schedulerTarget = verifiedSchedulerTarget(scheduler, parent, schedulerJobName, jobName);
        if (!scheduler || !schedulerTarget
          || typeof scheduler.schedule !== 'string' || !scheduler.schedule.trim()
          || (scheduler.timeZone !== undefined && typeof scheduler.timeZone !== 'string')
          || !['PAUSED', 'ENABLED'].includes(scheduler.state ?? '')) {
          throw new Error('The scheduled workload configuration could not be verified.');
        }
        const executions = await this.listCloudRunJobExecutionsStrict(jobName, token);
        // Scheduler pause stops future triggers. Execution completion is a separate
        // observation; an absent completion timestamp includes pending executions.
        const draining = executions.some((execution) => !execution.completionTime
          || execution.reconciling === true || (execution.runningCount ?? 0) > 0);
        return {
          serviceId,
          workloadKind,
          wasRunning: scheduler.state === 'ENABLED',
          cronSchedule: scheduler.schedule,
          state: scheduler.state === 'PAUSED' && !draining ? 'suspended' : 'running',
          ...(scheduler.state === 'PAUSED' && draining ? { reason: 'maintenance_executions_draining' } : {}),
          providerState: {
            schedulerJobName, schedulerState: scheduler.state, jobName,
            schedulerTimeZone: scheduler.timeZone || 'UTC', schedulerTarget,
          },
        };
      } catch {
        return { serviceId, workloadKind, wasRunning: false, state: 'unknown', reason: 'maintenance_cron_observation_failed' };
      }
    }
    const serviceName = binding.serviceId ?? serviceId;
    const service = await this.getCloudRunService(serviceName, token);
    if (!service) {
      return { serviceId, workloadKind, wasRunning: false, state: 'unknown', reason: 'maintenance_service_missing' };
    }
    const scaling = service.scaling ?? { scalingMode: 'AUTOMATIC' };
    const suspended = scaling.scalingMode === 'MANUAL' && scaling.manualInstanceCount === 0;
    return {
      serviceId,
      workloadKind,
      wasRunning: !suspended,
      state: suspended ? 'suspended' : 'running',
      numReplicas: scaling.manualInstanceCount,
      providerState: { scaling },
    };
  }

  async suspendMaintenanceWorkload(
    _environment: Environment,
    _expected: MaintenanceWorkloadSnapshot
  ): Promise<Receipt> {
    return this.maintenanceEnginePlanRequired();
  }

  async resumeMaintenanceWorkload(
    _environment: Environment,
    _snapshot: MaintenanceWorkloadSnapshot
  ): Promise<Receipt> {
    return this.maintenanceEnginePlanRequired();
  }

  private maintenanceEnginePlanRequired(): Receipt {
    return {
      success: false,
      message: 'Cloud Run maintenance mutations are unavailable in the infrastructure engine.',
      error: 'Service scaling and schedule changes require a reviewed infrastructure plan. Hypervibe cannot perform this maintenance operation until engine support is available; read-only workload status remains available.',
      data: { applied: 0, skipped: 1, mutationAttempted: false, code: 'ENGINE_MAINTENANCE_UNSUPPORTED' },
    };
  }

  private async listCloudRunJobExecutionsStrict(
    jobName: string,
    token: string
  ): Promise<CloudRunExecution[]> {
    if (!this.credentials || !jobName) throw new Error('Cloud Run job identity is missing.');
    const executions: CloudRunExecution[] = [];
    const jobResourceName = `projects/${this.credentials.projectId}/locations/${this.credentials.region}/jobs/${jobName}`;
    const executionPrefix = `${jobResourceName}/executions/`;
    const executionNames = new Set<string>();
    const pageTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 1; page <= 20; page += 1) {
      const query = new URLSearchParams({ pageSize: '1000' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await fetch(
        `https://run.googleapis.com/v2/projects/${this.credentials.projectId}/locations/${this.credentials.region}/jobs/${encodeURIComponent(jobName)}/executions?${query.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) {
        throw new Error(`Cloud Run execution observation failed (${response.status}).`);
      }
      const rawBody: unknown = await response.json();
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw new Error('Cloud Run execution inventory is malformed.');
      }
      const body = rawBody as Record<string, unknown>;
      if (body.executions !== undefined && !Array.isArray(body.executions)) {
        throw new Error('Cloud Run execution inventory is malformed.');
      }
      for (const rawExecution of body.executions ?? []) {
        if (!rawExecution || typeof rawExecution !== 'object' || Array.isArray(rawExecution)) {
          throw new Error('Cloud Run execution is malformed.');
        }
        const execution = rawExecution as CloudRunExecution;
        if (typeof execution.name !== 'string' || !execution.name.startsWith(executionPrefix)
          || !/^[a-zA-Z0-9_-]+$/.test(execution.name.slice(executionPrefix.length))
          || executionNames.has(execution.name)
          || (execution.job !== undefined && execution.job !== jobResourceName)
          || (execution.reconciling !== undefined && typeof execution.reconciling !== 'boolean')
          || (execution.runningCount !== undefined && (!Number.isSafeInteger(execution.runningCount) || execution.runningCount < 0))
          || (execution.completionTime !== undefined && (typeof execution.completionTime !== 'string'
            || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(execution.completionTime)
            || !Number.isFinite(Date.parse(execution.completionTime))))) {
          throw new Error('Cloud Run execution identity or completion could not be verified.');
        }
        executionNames.add(execution.name);
        executions.push(execution);
      }
      if (body.nextPageToken !== undefined && typeof body.nextPageToken !== 'string') {
        throw new Error('Cloud Run execution pagination is malformed.');
      }
      pageToken = body.nextPageToken as string | undefined;
      if (!pageToken) return executions;
      if (pageTokens.has(pageToken)) throw new Error('Cloud Run execution pagination repeated.');
      pageTokens.add(pageToken);
    }
    throw new Error('Cloud Run execution observation exceeded the safe pagination bound.');
  }

  // Helper methods

  private domainMappingBaseUrl(): string {
    const { projectId, region } = this.credentials!;
    return `https://${region}-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/${encodeURIComponent(projectId)}/domainmappings`;
  }

  private domainMappingRegionSupported(): boolean {
    return CLOUD_RUN_DOMAIN_MAPPING_REGIONS.has(this.credentials!.region);
  }

  private async listCloudRunDomainMappings(
    token: string
  ): Promise<CloudRunDomainMapping[]> {
    const mappings: CloudRunDomainMapping[] = [];
    const seenNames = new Set<string>();
    let projectNumber: string | undefined;
    let continuation: string | undefined;
    do {
      const response = await fetch(
        `${this.domainMappingBaseUrl()}?limit=100${continuation ? `&continue=${encodeURIComponent(continuation)}` : ''}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) {
        throw new Error(`Cloud Run domain-mapping list failed with HTTP ${response.status}.`);
      }
      const body = await response.json() as {
        items?: CloudRunDomainMapping[];
        metadata?: { continue?: string };
        unreachable?: string[];
      };
      if (!Array.isArray(body.items)) {
        throw new Error('Cloud Run domain-mapping list returned an invalid items collection.');
      }
      if ((body.unreachable?.length ?? 0) > 0) {
        throw new Error(`Cloud Run domain-mapping observation was incomplete for: ${body.unreachable!.join(', ')}.`);
      }
      for (const mapping of body.items) {
        if (!projectNumber && /^[1-9][0-9]*$/.test(mapping.metadata?.namespace ?? '')) {
          projectNumber = await readGcpProjectNumber(token, this.credentials!.projectId);
          if (!projectNumber) throw new Error('Google did not verify the active project number for these Cloud Run domain mappings.');
        }
        this.assertDomainMappingIdentity(mapping, projectNumber);
        const name = mapping.metadata!.name!.toLowerCase();
        if (seenNames.has(name)) {
          throw new Error(`Cloud Run returned duplicate domain mapping ${mapping.metadata!.name}.`);
        }
        seenNames.add(name);
        mappings.push(mapping);
      }
      continuation = body.metadata?.continue || undefined;
    } while (continuation);
    return mappings;
  }

  private assertDomainMappingIdentity(
    mapping: CloudRunDomainMapping,
    projectNumber?: string
  ): void {
    const name = mapping.metadata?.name;
    const uid = mapping.metadata?.uid;
    const namespace = mapping.metadata?.namespace;
    if (!name || !uid || !namespace) {
      throw new Error('Cloud Run returned an incomplete domain-mapping identity.');
    }
    if (namespace !== this.credentials!.projectId && namespace !== projectNumber) {
      throw new Error(`Cloud Run domain mapping ${name} belongs to namespace ${namespace}, not ${this.credentials!.projectId}.`);
    }
  }

  private domainMappingReady(mapping: CloudRunDomainMapping): boolean {
    const ready = mapping.status?.conditions?.find((condition) => condition.type === 'Ready');
    return ['True', 'CONDITION_SUCCEEDED'].includes(ready?.status ?? ready?.state ?? '');
  }

  private domainMappingCertificateStatus(mapping: CloudRunDomainMapping): string {
    const certificate = mapping.status?.conditions?.find((condition) =>
      /certificate/i.test(condition.type ?? '')
    );
    const ready = mapping.status?.conditions?.find((condition) => condition.type === 'Ready');
    const condition = certificate ?? ready;
    return condition?.reason
      ?? condition?.status
      ?? condition?.state
      ?? 'PENDING';
  }

  private domainMappingDnsRecords(
    mapping: CloudRunDomainMapping,
    domain: string
  ): Array<{ name: string; type: string; value: string; purpose: string }> {
    return (mapping.status?.resourceRecords ?? []).map((record) => {
      if (!record.type || !record.rrdata) {
        throw new Error(`Cloud Run returned an incomplete DNS record for ${domain}.`);
      }
      return {
        name: domain,
        type: record.type,
        value: record.rrdata,
        purpose: 'traffic verification',
      };
    });
  }

  private async queryCloudLogging(params: {
    token: string;
    targetName: string;
    targetKind: 'service' | 'job' | 'workerPool';
    region?: string;
    executionId?: string;
    limit: number;
    since?: Date;
    until?: Date;
    errorsOnly?: boolean;
  }): Promise<CloudLoggingEntry[]> {
    if (!this.credentials) {
      return [];
    }

    const { projectId } = this.credentials;
    const region = params.region ?? this.credentials.region;
    // Resource types and labels: https://docs.cloud.google.com/logging/docs/api/v2/resource-list
    const [type, key] = params.targetKind === 'workerPool' ? ['cloud_run_worker_pool', 'worker_pool_name']
      : params.targetKind === 'job' ? ['cloud_run_job', 'job_name'] : ['cloud_run_revision', 'service_name'];
    const filterParts = [
      `resource.labels.project_id="${this.escapeLoggingValue(projectId)}"`,
      `resource.labels.location="${this.escapeLoggingValue(region)}"`,
      `resource.type="${type}" AND resource.labels.${key}="${this.escapeLoggingValue(params.targetName)}"`,
      params.executionId ? `labels."run.googleapis.com/execution_name"="${this.escapeLoggingValue(params.executionId)}"` : undefined,
      params.since ? `timestamp >= "${params.since.toISOString()}"` : undefined,
      params.until ? `timestamp < "${params.until.toISOString()}"` : undefined,
      params.errorsOnly ? 'severity>=WARNING' : undefined,
    ].filter((entry): entry is string => Boolean(entry));

    const query = { resourceNames: [`projects/${projectId}`], filter: filterParts.join(' AND '),
      orderBy: 'timestamp desc', pageSize: params.limit };
    const entries: CloudLoggingEntry[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;
    const signal = AbortSignal.timeout(30_000);
    // An empty entries.list page can still carry a continuation. Keep the same
    // filter and page size until the requested tail is full or the search ends.
    for (let page = 0; page < 20; page++) {
      let response: Response;
      try {
        response = await fetch('https://logging.googleapis.com/v2/entries:list', {
          method: 'POST', signal, headers: { Authorization: `Bearer ${params.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...query, pageToken }),
        });
      } catch (error) {
        throw new FailureDiagnosticError(
          classifyErrorToDiagnostic(error, { provider: 'cloudrun', operation: 'read_logs' }),
          `Cloud Logging request failed: ${this.formatError(error)}`
        );
      }
      if (!response.ok) {
        const text = await response.text();
        const providerCode = this.parseGoogleApiErrorCode(text);
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get?.('retry-after'));
        throw new FailureDiagnosticError(
          this.scrubDiagnostic(failureDiagnostic({
            category: classifyHttpFailure(response.status),
            provider: 'cloudrun',
            operation: 'read_logs',
            httpStatus: response.status,
            ...(providerCode ? { providerCode } : {}),
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          }), [params.token]),
          this.cloudLoggingErrorMessage(response.status, text, providerCode)
        );
      }
      let body: { entries?: CloudLoggingEntry[]; nextPageToken?: string };
      try {
        body = await response.json() as { entries?: CloudLoggingEntry[]; nextPageToken?: string };
      } catch (parseError) {
        throw new FailureDiagnosticError(
          classifyResponseBodyError(parseError, {
            provider: 'cloudrun',
            operation: 'read_logs',
            httpStatus: response.status,
            ok: response.ok,
          }),
          'Cloud Logging returned unreadable JSON.'
        );
      }
      if (!body || typeof body !== 'object' || Array.isArray(body) || (body.entries !== undefined && !Array.isArray(body.entries))) {
        throw new FailureDiagnosticError(
          failureDiagnostic({ category: 'invalid_response', provider: 'cloudrun', operation: 'read_logs' }),
          'Cloud Logging returned an unreadable entry list.'
        );
      }
      for (const entry of body.entries ?? []) {
        if (params.until && params.since) {
          const labels = entry.resource?.labels;
          const time = Date.parse(entry.timestamp ?? '');
          if (entry.resource?.type !== type || labels?.project_id !== projectId || labels.location !== region
            || labels[key] !== params.targetName || !(time >= params.since.getTime() && time < params.until.getTime())) {
            throw new Error('Cloud Logging returned an entry outside the requested workload or time window.');
          }
        }
        entries.push(entry);
        if (entries.length === params.limit) return entries;
      }
      if (!params.until || body.nextPageToken === undefined || body.nextPageToken === '') return entries;
      pageToken = body.nextPageToken;
      if (typeof pageToken !== 'string' || seen.has(pageToken)) throw new Error('Cloud Logging returned an invalid or repeated page token. Results are incomplete.');
      seen.add(pageToken);
    }
    throw new Error('Cloud Logging exceeded 20 pages. Use a shorter time window.');
  }

  private async verifyCloudLoggingAccess(token: string): Promise<{ success: true } | { success: false; error: string }> {
    if (!this.credentials) {
      return { success: false, error: 'Not connected. Call connect() first.' };
    }

    const { projectId } = this.credentials;
    const response = await fetch('https://logging.googleapis.com/v2/entries:list', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        resourceNames: [`projects/${projectId}`],
        filter: 'resource.type="cloud_run_revision"',
        pageSize: 1,
      }),
    });

    if (response.ok) {
      return { success: true };
    }

    const text = await response.text();
    return { success: false, error: this.cloudLoggingErrorMessage(response.status, text) };
  }

  private scrubDiagnostic(diagnostic: FailureDiagnostic, extraSecrets: string[] = []): FailureDiagnostic {
    const secrets = [
      this.credentials?.credentials ?? '',
      this.serviceAccountCreds?.private_key ?? '',
      this.accessToken ?? '',
      ...extraSecrets,
    ].filter((v) => v.length > 0);
    return redactDiagnostic(diagnostic, (text) => redactSensitiveString(redactExactValues(text, secrets)));
  }

  private parseGoogleApiErrorCode(text: string): string | undefined {
    try {
      const parsed = JSON.parse(text) as { error?: { status?: unknown; code?: unknown } };
      const raw = typeof parsed?.error?.status === 'string'
        ? parsed.error.status
        : typeof parsed?.error?.code === 'string'
          ? parsed.error.code
          : undefined;
      return sanitizeProviderCode(raw);
    } catch {
      return undefined;
    }
  }

  private cloudLoggingErrorMessage(status: number, text: string, providerCode?: string): string {
    const code = providerCode ?? this.parseGoogleApiErrorCode(text);
    const denied = status === 403 && (code === 'PERMISSION_DENIED' || /PERMISSION_DENIED|Permission denied for all log views|logging\.views\.access/i.test(text));
    if (!denied) {
      return `Cloud Logging API error: HTTP ${status}${code ? ` (${code})` : ''}.`;
    }

    const email = this.serviceAccountCreds?.client_email;
    const member = email ? `serviceAccount:${email}` : '<cloudrun-service-account>';
    const projectId = this.credentials?.projectId ?? '<gcp-project-id>';
    return [
      'Cloud Logging API error: 403 Permission denied for all log views.',
      'Cloud Run deploys can continue, but logs_service will fail until the Cloud Run connection service account has Cloud Logging read access.',
      'Required roles: roles/logging.viewer and roles/logging.viewAccessor.',
      `Review and apply the GCP setup plan with hv_connections action="prepare" for ${member} on project ${projectId}.`,
    ].join(' ');
  }

  private async listCloudRunRevisions(serviceName: string, token: string, limit: number): Promise<CloudRunRevision[]> {
    if (!this.credentials) {
      return [];
    }

    const { projectId, region } = this.credentials;
    const response = await fetch(
      `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services/${serviceName}/revisions?pageSize=${Math.max(1, limit)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (response.status === 404) return [];
    if (!response.ok) {
      const text = (await response.text()).slice(0, 500);
      throw new Error(`Cloud Run revision observation failed: ${response.status}${text ? ` ${text}` : ''}`);
    }

    const body = await response.json() as { revisions?: CloudRunRevision[] };
    return body.revisions ?? [];
  }

  private async listCloudRunJobExecutions(jobName: string, token: string, limit: number): Promise<CloudRunExecution[]> {
    if (!this.credentials) {
      return [];
    }

    const { projectId, region } = this.credentials;
    const response = await fetch(
      `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/jobs/${jobName}/executions?pageSize=${Math.max(1, limit)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (response.status === 404) return [];
    if (!response.ok) {
      const text = (await response.text()).slice(0, 500);
      throw new Error(`Cloud Run execution observation failed: ${response.status}${text ? ` ${text}` : ''}`);
    }

    const body = await response.json() as { executions?: CloudRunExecution[] };
    return body.executions ?? [];
  }

  private async listCloudRunServices(token: string): Promise<CloudRunService[]> {
    if (!this.credentials) {
      return [];
    }

    const { projectId, region } = this.credentials;
    return this.listCloudRunResources<CloudRunService>(
      `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services`,
      'services',
      token
    );
  }

  private async listCloudRunJobs(token: string): Promise<CloudRunJob[]> {
    if (!this.credentials) {
      return [];
    }

    const { projectId, region } = this.credentials;
    return this.listCloudRunResources<CloudRunJob>(
      `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/jobs`,
      'jobs',
      token
    );
  }

  private async listCloudRunResources<T>(baseUrl: string, key: string, token: string): Promise<T[]> {
    const resources: T[] = [];
    const resourceIds = new Set<string>();
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    do {
      const url = `${baseUrl}?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!response.ok) {
        const text = await response.text();
        const providerCode = this.parseGoogleApiErrorCode(text);
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get?.('retry-after'));
        throw new FailureDiagnosticError(
          this.scrubDiagnostic(failureDiagnostic({
            category: classifyHttpFailure(response.status),
            provider: 'cloudrun',
            operation: 'observe_hosting',
            httpStatus: response.status,
            ...(providerCode ? { providerCode } : {}),
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          }), [token]),
          `Cloud Run list API error: ${response.status} ${text}`
        );
      }

      const rawBody = await response.json() as unknown;
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw new Error('Cloud Run list API returned a malformed response body.');
      }
      const body = rawBody as Record<string, unknown>;
      const collection = body[key];
      if (collection !== undefined && !Array.isArray(collection)) {
        throw new Error(`Cloud Run list API returned a non-array ${key} collection.`);
      }

      const { projectId, region } = this.credentials!;
      const expectedNamePrefix = `projects/${projectId}/locations/${region}/${key}/`;
      for (const rawResource of collection ?? []) {
        if (!rawResource || typeof rawResource !== 'object' || Array.isArray(rawResource)) {
          throw new Error(`Cloud Run list API returned a malformed ${key} resource.`);
        }
        const name = (rawResource as Record<string, unknown>).name;
        if (typeof name !== 'string' || !name.startsWith(expectedNamePrefix)) {
          throw new Error(
            `Cloud Run list API returned a ${key} resource outside exact project ${projectId}, region ${region}, or kind ${key}.`
          );
        }
        const resourceId = name.slice(expectedNamePrefix.length);
        if (!resourceId || resourceId.includes('/')) {
          throw new Error(`Cloud Run list API returned a malformed ${key} resource name.`);
        }
        if (resourceIds.has(resourceId)) {
          throw new Error(`Cloud Run list API returned duplicate ${key} resource id ${resourceId}.`);
        }
        resourceIds.add(resourceId);
        resources.push(rawResource as T);
      }

      const nextPageToken = body.nextPageToken;
      if (nextPageToken !== undefined && typeof nextPageToken !== 'string') {
        throw new Error('Cloud Run list API returned a malformed nextPageToken.');
      }
      pageToken = nextPageToken || undefined;
      if (pageToken) {
        if (seenPageTokens.has(pageToken)) {
          throw new Error('Cloud Run list API repeated a nextPageToken.');
        }
        seenPageTokens.add(pageToken);
      }
    } while (pageToken);
    return resources;
  }

  private observedServiceName(
    externalId: string,
    labels: Record<string, string> | undefined,
    bindingKey: string | undefined,
    prefix: string
  ): string {
    if (bindingKey) {
      return bindingKey;
    }
    const labeled = labels?.['infraprint-service'];
    if (labeled) {
      return labeled;
    }
    return externalId.startsWith(`${prefix}-`) ? externalId.slice(prefix.length + 1) : externalId;
  }

  private containerStartCommand(container: CloudRunContainer | undefined): string | undefined {
    if (!container) {
      return undefined;
    }
    if (
      container.command?.length === 1
      && container.command[0] === '/bin/sh'
      && container.args?.[0] === '-lc'
      && typeof container.args[1] === 'string'
    ) {
      return container.args[1];
    }
    const parts = [...(container.command ?? []), ...(container.args ?? [])];
    return parts.length > 0 ? parts.join(' ') : undefined;
  }

  private observedEnvFromContainer(container: CloudRunContainer | undefined): {
    envVarKeys: string[];
    envVarHashes: Record<string, string>;
  } {
    const envVarKeys: string[] = [];
    const envVarHashes: Record<string, string> = {};
    for (const entry of container?.env ?? []) {
      if (typeof entry.name !== 'string') continue;
      envVarKeys.push(entry.name);
      if (typeof entry.value === 'string') {
        envVarHashes[entry.name] = hashEnvValue(entry.value);
      }
    }
    return { envVarKeys, envVarHashes };
  }

  private async observePublicInvoker(serviceName: string, token: string): Promise<boolean> {
    const policy = await this.getServiceIamPolicy(this.cloudRunServiceResource(serviceName), token);
    return this.hasIamBinding(policy.bindings ?? [], 'roles/run.invoker', 'allUsers');
  }

  private toLogEntry(entry: CloudLoggingEntry): LogEntry {
    const timestamp = entry.timestamp ?? entry.receiveTimestamp ?? new Date().toISOString();
    return {
      timestamp: new Date(timestamp),
      severity: this.logSeverity(entry.severity),
      message: this.logMessage(entry),
      raw: JSON.stringify(entry),
    };
  }

  private logSeverity(severity?: string): LogEntry['severity'] {
    const normalized = (severity ?? '').toLowerCase();
    if (['emergency', 'alert', 'critical', 'error'].includes(normalized)) return 'error';
    if (['warning', 'warn'].includes(normalized)) return 'warn';
    return 'info';
  }

  private logMessage(entry: CloudLoggingEntry): string {
    if (entry.textPayload && !entry.httpRequest) return entry.textPayload;
    if (entry.jsonPayload) {
      if (typeof entry.jsonPayload.message === 'string') return entry.jsonPayload.message;
      if (typeof entry.jsonPayload.msg === 'string') return entry.jsonPayload.msg;
      return JSON.stringify(entry.jsonPayload);
    }
    if (entry.protoPayload) {
      if (typeof entry.protoPayload.methodName === 'string') return entry.protoPayload.methodName;
      return JSON.stringify(entry.protoPayload);
    }
    if (entry.httpRequest) {
      // URLs, addresses and arbitrary headers can identify users or carry credentials.
      const { requestMethod, status, requestSize, responseSize, latency } = entry.httpRequest;
      const parts = ['HTTP'];
      if (typeof requestMethod === 'string' && /^(GET|POST|HEAD|PUT|DELETE|PATCH|OPTIONS|CONNECT|TRACE)$/.test(requestMethod)) parts.push(requestMethod);
      if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) parts.push(String(status));
      if (typeof requestSize === 'string' && /^\d{1,19}$/.test(requestSize)) parts.push('·', requestSize, 'B in');
      if (typeof responseSize === 'string' && /^\d{1,19}$/.test(responseSize)) parts.push('·', responseSize, 'B out');
      if (typeof latency === 'string' && /^\d{1,12}(?:\.\d{1,9})?s$/.test(latency)) parts.push('·', latency);
      if (entry.textPayload) parts.push('·', entry.textPayload);
      return parts.join(' ');
    }
    return '';
  }

  private executionStatus(execution: CloudRunExecution): string {
    const completion = execution.completionStatus?.toLowerCase();
    if (completion) {
      if (completion.includes('succeed')) return 'completed';
      if (completion.includes('fail') || completion.includes('cancel') || completion.includes('timeout')) return 'failed';
      return completion;
    }
    const readiness = this.cloudRunReadiness({
      name: execution.name,
      generation: '',
      observedGeneration: '',
      terminalCondition: execution.terminalCondition,
      conditions: execution.conditions,
      reconciling: execution.reconciling,
    });
    if (readiness.ready) return 'completed';
    if (readiness.error) return 'failed';
    return 'running';
  }

  private lastPathSegment(value?: string): string | undefined {
    if (!value) return undefined;
    const parts = value.split('/').filter(Boolean);
    return parts[parts.length - 1];
  }

  private stableResourceName(value: string): string {
    const normalized = value
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    if (!normalized) throw new Error('Cloud Run resources require a name');
    if (normalized.length <= 63) return normalized;

    const suffix = `-${hashEnvValue(normalized).slice(0, 10)}`;
    return `${normalized.slice(0, 63 - suffix.length).replace(/-+$/g, '')}${suffix}`;
  }

  private environmentResourcePrefix(
    environment: Pick<Environment, 'name'>,
    providerProjectId?: string
  ): string {
    return this.stableResourceName(
      `${providerProjectId?.trim() || this.credentials?.projectId || 'hypervibe'}-${environment.name}`
    );
  }

  private workloadResourceName(
    environment: Pick<Environment, 'name' | 'platformBindings'>,
    logicalName: string,
    boundId?: string
  ): string {
    if (boundId) return boundId;
    return resourceName(logicalName, { maxLength: 49,
      scope: [this.credentials!.projectId, environment.name] });
  }

  private schedulerResourceName(jobName: string, boundId?: string): string {
    if (boundId) return boundId;
    const normalized = jobName
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    const suffix = '-schedule';
    if (`${normalized}${suffix}`.length <= 63) return `${normalized}${suffix}`;

    const hashSuffix = `-${hashEnvValue(normalized).slice(0, 10)}${suffix}`;
    return `${normalized.slice(0, 63 - hashSuffix.length).replace(/-+$/g, '')}${hashSuffix}`;
  }

  private migrationJobName(serviceName: string): string {
    return cloudRunMigrationJobName(serviceName);
  }

  private isArtifactRepositoryName(name: string): boolean {
    const identity = this.artifactRepositoryIdentity(name);
    return Boolean(identity && this.credentials && identity.location === this.credentials.region);
  }

  private artifactRepositoryIdentity(name: string): { location: string; repository: string } | null {
    if (!this.credentials) return null;
    const match = /^projects\/([^/]+)\/locations\/([^/]+)\/repositories\/([^/]+)$/.exec(name);
    if (!match || match[1] !== this.credentials.projectId) return null;
    return { location: match[2]!, repository: match[3]! };
  }

  private async listArtifactRegistryLocations(token: string): Promise<string[]> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const { projectId } = this.credentials;
    const locations: string[] = [];
    const seenLocations = new Set<string>();
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;

    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const query = new URLSearchParams({ pageSize: '100' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await fetch(
        `https://artifactregistry.googleapis.com/v1/projects/${projectId}/locations?${query.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) {
        const body = (await response.text()).slice(0, 500);
        throw new Error(`Artifact Registry location inventory failed: ${response.status}${body ? ` ${body}` : ''}`);
      }
      const page = await response.json() as ArtifactLocationList;
      for (const location of page.locations ?? []) {
        const match = /^projects\/([^/]+)\/locations\/([^/]+)$/.exec(location.name ?? '');
        if (!match || match[1] !== projectId) {
          throw new Error(`Artifact Registry returned an invalid location identity: ${location.name ?? '(missing)'}`);
        }
        const locationId = match[2]!;
        if (!seenLocations.has(locationId)) {
          seenLocations.add(locationId);
          locations.push(locationId);
        }
      }

      pageToken = page.nextPageToken;
      if (!pageToken) return locations;
      if (seenPageTokens.has(pageToken)) {
        throw new Error('Artifact Registry location inventory returned a repeated page token');
      }
      seenPageTokens.add(pageToken);
      if (pageNumber === 99) {
        throw new Error('Artifact Registry location inventory exceeded the bounded page limit');
      }
    }

    throw new Error('Artifact Registry location inventory did not converge');
  }

  private async getArtifactRepository(
    name: string,
    accessToken?: string
  ): Promise<ArtifactRepository | null> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    if (!this.isArtifactRepositoryName(name)) {
      throw new Error(`Artifact Registry repository id must match projects/${this.credentials.projectId}/locations/${this.credentials.region}/repositories/{repository}.`);
    }
    const token = accessToken ?? await this.getAccessToken();
    const response = await fetch(`https://artifactregistry.googleapis.com/v1/${name}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Artifact Registry repository lookup failed: ${response.status} ${body}`);
    }
    const repository = await response.json() as ArtifactRepository | null;
    if (repository?.name !== name) {
      throw new Error(`Artifact Registry returned a different repository identity; expected ${name}.`);
    }
    return repository;
  }

  private assertArtifactRepository(
    repository: ArtifactRepository,
    expectedName: string
  ): void {
    if (repository?.name !== expectedName) {
      throw new Error(
        `Artifact Registry returned a different repository identity; expected ${expectedName}.`
      );
    }
    if (repository.format !== 'DOCKER') {
      throw new Error(
        `Artifact Registry repository ${expectedName} did not prove DOCKER format.`
      );
    }
  }

  private isHypervibeManagedLabels(labels?: Record<string, string>): boolean {
    if (!labels) return false;
    return (
      labels['managed-by'] === 'hypervibe'
      || Boolean(labels['hv-environment'])
      || Boolean(labels['hv-service'])
      || Boolean(labels['hv-managed'])
      || Boolean(labels['hv-project'])
      || Boolean(labels['infraprint-environment'])
      || Boolean(labels['infraprint-service'])
      || Boolean(labels['infraprint-managed'])
    );
  }

  private isHypervibeManagedCloudRunService(service: CloudRunService): boolean {
    return this.isHypervibeManagedLabels(service.labels);
  }

  private isHypervibeManagedArtifactRepository(repository: ArtifactRepository, repositoryName: string): boolean {
    return repositoryName === 'hypervibe' || this.isHypervibeManagedLabels(repository.labels);
  }

  private isHypervibeManagedSecret(labels?: Record<string, string>): boolean {
    return this.isHypervibeManagedLabels(labels);
  }

  private cloudRunServiceIdentity(name: string): { location: string; service: string } | null {
    if (!this.credentials) return null;
    const match = /^projects\/([^/]+)\/locations\/([^/]+)\/services\/([^/]+)$/.exec(name);
    if (!match || match[1] !== this.credentials.projectId) return null;
    const location = match[2];
    const service = match[3];
    if (!location || !service) return null;
    return { location, service };
  }

  private secretIdentity(name: string, projectNumber?: string): { secret: string } | null {
    if (!this.credentials) return null;
    const match = /^projects\/([^/]+)\/secrets\/([^/]+)$/.exec(name);
    if (!match) return null;
    const projectSegment = match[1];
    const secret = match[2];
    if (!projectSegment || !secret) return null;
    if (projectSegment !== this.credentials.projectId && (!projectNumber || projectSegment !== projectNumber)) {
      return null;
    }
    return { secret };
  }

  private inspectedCloudRunService(service: CloudRunService): Record<string, unknown> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const identity = this.cloudRunServiceIdentity(service.name);
    if (!identity) throw new Error(`Cloud Run returned an invalid service identity: ${service.name}`);
    const managedByHypervibe = this.isHypervibeManagedCloudRunService(service);
    return {
      id: service.name,
      name: identity.service,
      providerScope: {
        projectId: this.credentials.projectId,
        location: identity.location,
      },
      url: service.uri ?? null,
      ingress: service.ingress ?? null,
      minInstanceCount: service.template?.scaling?.minInstanceCount ?? service.scaling?.minInstanceCount ?? null,
      maxInstanceCount: service.template?.scaling?.maxInstanceCount ?? service.scaling?.maxInstanceCount ?? null,
      gpu: service.template?.nodeSelector?.accelerator ?? null,
      managedByHypervibe,
      cleanupSupported: !managedByHypervibe,
    };
  }

  private inspectedSecret(secret: SecretManagerSecret, secretId: string): Record<string, unknown> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const managedByHypervibe = this.isHypervibeManagedSecret(secret.labels);
    return {
      id: `projects/${this.credentials.projectId}/secrets/${secretId}`,
      name: secretId,
      providerScope: {
        projectId: this.credentials.projectId,
      },
      createTime: secret.createTime ?? null,
      managedByHypervibe,
      cleanupSupported: !managedByHypervibe,
    };
  }

  private async waitForGcpRegionalOperation(
    token: string,
    apiBaseUrl: string,
    serviceLabel: string,
    operation: ArtifactRegistryOperation,
    location: string
  ): Promise<void> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const { projectId } = this.credentials;
    const operationName = operation.name;
    const match = operationName
      ? /^projects\/([^/]+)\/locations\/([^/]+)\/operations\/([^/]+)$/.exec(operationName)
      : null;
    if (!operationName || !match || match[2] !== location || !match[3]) {
      throw new Error(`${serviceLabel} retained deletion response did not include a trackable operation identity.`);
    }
    const projectSegment = match[1];
    if (projectSegment !== projectId) {
      const projectNumber = /^[1-9]\d*$/.test(projectSegment ?? '')
        ? await readGcpProjectNumber(token, projectId)
        : undefined;
      if (!projectNumber || projectSegment !== projectNumber) {
        throw new Error(`${serviceLabel} retained deletion operation belongs to a different project.`);
      }
    }

    const pollDelayMs = Math.max(0, Number(process.env.HYPERVIBE_RETAINED_DELETE_DELAY_MS ?? 1000));
    let current = operation;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (current.name !== operationName) {
        throw new Error(`${serviceLabel} retained deletion operation status returned a different operation identity.`);
      }
      if (current.done) {
        if (current.error) {
          throw new Error(
            `${serviceLabel} retained deletion operation failed: ${current.error.status ?? current.error.code ?? 'unknown'} ${current.error.message ?? ''}`.trim()
          );
        }
        return;
      }
      if (pollDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
      }
      const response = await fetch(`${apiBaseUrl}/${operationName}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        const text = (await response.text()).slice(0, 500);
        throw new Error(`${serviceLabel} retained deletion operation status check failed: ${response.status}${text ? ` ${text}` : ''}`);
      }
      current = await response.json() as ArtifactRegistryOperation;
    }

    throw new Error(`${serviceLabel} retained deletion operation did not finish before timeout`);
  }

  private inspectedArtifactRepository(repository: ArtifactRepository): Record<string, unknown> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const identity = this.artifactRepositoryIdentity(repository.name);
    if (!identity) throw new Error(`Artifact Registry returned an invalid repository identity: ${repository.name}`);
    const managedByHypervibe = this.isHypervibeManagedArtifactRepository(repository, identity.repository);
    return {
      id: repository.name,
      name: this.lastPathSegment(repository.name) ?? repository.name,
      providerScope: {
        projectId: this.credentials.projectId,
        location: identity.location,
      },
      format: repository.format ?? null,
      mode: repository.mode ?? null,
      description: repository.description ?? null,
      createTime: repository.createTime ?? null,
      updateTime: repository.updateTime ?? null,
      sizeBytes: repository.sizeBytes ?? null,
      managedByHypervibe,
      cleanupSupported: !managedByHypervibe,
    };
  }

  private escapeLoggingValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  private hasIamBinding(bindings: IamBinding[], role: string, member: string): boolean {
    return bindings.some((binding) =>
      binding.role === role
      && !binding.condition
      && (binding.members ?? []).includes(member)
    );
  }

  private async getServiceIamPolicy(resource: string, token: string, policyVersion?: number): Promise<IamPolicy> {
    const query = policyVersion ? `?options.requestedPolicyVersion=${policyVersion}` : '';
    const response = await fetch(`https://run.googleapis.com/v2/${resource}:getIamPolicy${query}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Cloud Run IAM policy lookup failed: ${response.status} ${text}`);
    }

    return await response.json() as IamPolicy;
  }

  private cloudRunServiceResource(serviceName: string): string {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }
    const { projectId, region } = this.credentials;
    return `projects/${projectId}/locations/${region}/services/${serviceName}`;
  }

  /** Releases may use an existing repository, but never create infrastructure. */
  private async verifyArtifactRepository(repository: string, token: string): Promise<void> {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const { projectId, region } = this.credentials;
    const repositoryName = `projects/${projectId}/locations/${region}/repositories/${repository}`;
    const existing = await this.getArtifactRepository(repositoryName, token);
    if (!existing) {
      throw new Error(`Artifact Registry repository ${repositoryName} is not ready. Review and apply the project infrastructure setup plan, then retry the release.`);
    }
    this.assertArtifactRepository(existing, repositoryName);
  }

  private async submitCloudBuild(params: {
    token: string;
    service: Service;
    imageUri: string;
    storageSource: { bucket: string; object: string };
    /** Single validated wrapper directory in repository-hosted archives. */
    sourceDirectory?: string;
    packageTokenVersion?: string;
  }): Promise<{
    id?: string;
    logsUrl?: string;
    imageUri: string;
  }> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const { projectId } = this.credentials;
    const submit = (buildIdentity?: string) => fetch(`https://cloudbuild.googleapis.com/v1/projects/${projectId}/builds`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source: { storageSource: params.storageSource },
        steps: [{
          name: 'gcr.io/cloud-builders/docker',
          entrypoint: 'bash',
          args: ['-lc', this.cloudBuildScript(params.service, params.imageUri, Boolean(params.packageTokenVersion))],
          ...(params.sourceDirectory ? { dir: params.sourceDirectory } : {}),
          ...(params.packageTokenVersion ? { secretEnv: ['NPM_TOKEN'] } : {}),
        }],
        // The token stays in Secret Manager; the build reads it and Docker mounts it for the install step only.
        ...(params.packageTokenVersion ? { availableSecrets: { secretManager: [{ versionName: params.packageTokenVersion, env: 'NPM_TOKEN' }] } } : {}),
        images: [params.imageUri],
        timeout: '1200s',
        // A user-specified build identity requires an explicit logging mode.
        ...(buildIdentity
          ? { serviceAccount: `projects/${projectId}/serviceAccounts/${buildIdentity}`, options: { logging: 'CLOUD_LOGGING_ONLY' } }
          : {}),
      }),
    });

    const deployIdentity = this.serviceAccountCreds?.client_email;
    // Only the deployment identity is known to be able to read the token; the project default is not.
    let response = await submit(params.packageTokenVersion ? deployIdentity : undefined);
    if (response.status === 403 && params.packageTokenVersion) {
      throw new Error(`Cloud Build submission failed: ${response.status} ${await response.text()}`);
    }
    if (response.status === 403) {
      const text = await response.text();
      // Newer projects build as the Compute Engine default account (Editor).
      // Never act as it; build as the deployment identity instead.
      if (!/act as service account/i.test(text) || !deployIdentity) {
        throw new Error(`Cloud Build submission failed: ${response.status} ${text}`);
      }
      response = await submit(deployIdentity);
      if (response.status === 403) {
        throw new Error('Cloud Build cannot run as the Hypervibe deployment identity yet. Re-run GCP setup (hv_connections action="prepare" for cloudrun) to grant the build permissions, then retry.');
      }
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Cloud Build submission failed: ${response.status} ${text}`);
    }

    const build = await response.json() as CloudBuildStatus | CloudBuildOperation;
    return this.waitForCloudBuild(params.token, build, params.imageUri);
  }

  private async waitForCloudBuild(
    token: string,
    buildOrOperation: CloudBuildStatus | CloudBuildOperation,
    submittedImageUri: string
  ): Promise<{
    id?: string;
    logsUrl?: string;
    imageUri: string;
  }> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }

    const { projectId } = this.credentials;
    let current = this.cloudBuildStatusFromResponse(buildOrOperation);
    let buildId = current?.id ?? this.cloudBuildIdFromOperation(buildOrOperation);
    let operation = this.isCloudBuildOperation(buildOrOperation) ? buildOrOperation : undefined;

    for (let attempt = 0; attempt < 120; attempt++) {
      if (!buildId && operation?.name) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const operationResponse = await fetch(`https://cloudbuild.googleapis.com/v1/${operation.name}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!operationResponse.ok) {
          const text = await operationResponse.text();
          throw new Error(`Cloud Build operation status check failed: ${operationResponse.status} ${text}`);
        }
        operation = await operationResponse.json() as CloudBuildOperation;
        current = this.cloudBuildStatusFromResponse(operation);
        buildId = current?.id ?? this.cloudBuildIdFromOperation(operation);
        if (operation.done && operation.error) {
          throw new Error(
            `Cloud Build operation failed: ${operation.error.status ?? operation.error.code ?? 'unknown'} ${operation.error.message ?? ''}`.trim()
          );
        }
        continue;
      }

      if (!buildId) {
        throw new Error('Cloud Build response did not include a build ID');
      }

      if (!current || current.id !== buildId) {
        const response = await fetch(`https://cloudbuild.googleapis.com/v1/projects/${projectId}/builds/${buildId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) {
          const text = await response.text();
          throw new Error(`Cloud Build status check failed: ${response.status} ${text}`);
        }
        current = await response.json() as CloudBuildStatus;
      }

      const status = (current.status ?? '').toUpperCase();
      if (status === 'SUCCESS') {
        const imageUri = this.cloudBuildDigestImageUri(current, submittedImageUri);
        return {
          id: current.id,
          logsUrl: current.logsUrl ?? current.logUrl,
          imageUri,
        };
      }
      if (['FAILURE', 'INTERNAL_ERROR', 'TIMEOUT', 'CANCELLED', 'EXPIRED'].includes(status)) {
        throw new Error(this.cloudBuildFailureMessage(current, status));
      }

      await new Promise((resolve) => setTimeout(resolve, 5000));
      const response = await fetch(`https://cloudbuild.googleapis.com/v1/projects/${projectId}/builds/${buildId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Cloud Build status check failed: ${response.status} ${text}`);
      }
      current = await response.json() as CloudBuildStatus;
    }

    const logsUrl = current?.logsUrl ?? current?.logUrl;
    throw new Error(`Cloud Build did not finish before timeout${logsUrl ? ` (${logsUrl})` : ''}`);
  }

  private cloudBuildScript(service: Service, imageUri: string, packageToken = false): string {
    const dockerfilePath = service.buildConfig.dockerfilePath?.trim() || 'Dockerfile';
    const runtime = service.buildConfig.runtime;
    let generatedDockerfile = '';
    let generationError = 'No explicit project runtime was found. Run hv_spec to review repository evidence.';
    if (runtime) {
      try {
        generatedDockerfile = generatedContainerDockerfile(runtime, service.buildConfig.startCommand);
      } catch (error) {
        generationError = error instanceof Error ? error.message : String(error);
      }
    }
    const generatedDockerfileBase64 = Buffer.from(generatedDockerfile, 'utf8').toString('base64');
    const writeGeneratedDockerfile = generatedDockerfile
      ? `  printf '%s' '${generatedDockerfileBase64}' | base64 --decode > Dockerfile.infraprint`
      : `  echo ${JSON.stringify(generationError)} >&2\n  exit 1`;
    const manifestCondition = runtime?.kind === 'node'
      ? '[ -f package.json ]'
      : runtime?.kind === 'python'
        ? '[ -f requirements.txt ] || [ -f pyproject.toml ]'
        : 'false';

    const secret = packageToken ? ' --secret id=npm_token,env=NPM_TOKEN' : '';
    return [
      'set -euo pipefail',
      // Generated Dockerfiles mount the optional package token as a build secret.
      'export DOCKER_BUILDKIT=1',
      `if [ -f ${JSON.stringify(dockerfilePath)} ]; then`,
      `  docker build --pull${secret} -t ${JSON.stringify(imageUri)} -f ${JSON.stringify(dockerfilePath)} .`,
      `elif ${manifestCondition}; then`,
      writeGeneratedDockerfile,
      `  docker build --pull${secret} -t ${JSON.stringify(imageUri)} -f Dockerfile.infraprint .`,
      'else',
      '  echo "No repository Dockerfile or manifest for an explicit project runtime was found. Run hv_spec to review runtime evidence; custom languages require a Dockerfile." >&2',
      '  exit 1',
      'fi',
    ].join('\n');
  }

  private cloudBuildDigestImageUri(
    build: CloudBuildStatus,
    submittedImageUri: string
  ): string {
    const builtImage = build.results?.images?.find((image) => image.name === submittedImageUri);
    const digest = builtImage?.digest?.toLowerCase();
    if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
      throw new Error(
        'Cloud Build succeeded without an exact image digest for the submitted image. Refusing to deploy a mutable tag.'
      );
    }
    const lastSlash = submittedImageUri.lastIndexOf('/');
    const lastColon = submittedImageUri.lastIndexOf(':');
    const repository = lastColon > lastSlash
      ? submittedImageUri.slice(0, lastColon)
      : submittedImageUri.split('@')[0];
    return `${repository}@${digest}`;
  }

  private cloudBuildFailureMessage(build: CloudBuildStatus, status: string): string {
    const logsUrl = build.logsUrl ?? build.logUrl;
    const details = [
      build.statusDetail,
      build.failureInfo?.type,
      build.failureInfo?.detail,
      ...((build.steps ?? [])
        .filter((step) => {
          const stepStatus = (step.status ?? '').toUpperCase();
          return ['FAILURE', 'CANCELLED', 'TIMEOUT'].includes(stepStatus) || typeof step.exitCode === 'number';
        })
        .map((step) => {
          const label = step.id ?? step.name ?? 'unnamed step';
          const exitCode = typeof step.exitCode === 'number' ? ` exit=${step.exitCode}` : '';
          return `${label}: status=${step.status ?? 'unknown'}${exitCode}`;
        })),
    ].filter((entry): entry is string => Boolean(entry));

    return [
      `Cloud Build failed with status ${status}`,
      details.length > 0 ? `: ${details.join('; ')}` : '',
      logsUrl ? ` (${logsUrl})` : '',
    ].join('');
  }

  private async getAccessToken(): Promise<string> {
    const onCredentialRejected = this.onCredentialRejected;
    if (this.accessToken && this.tokenExpiry && new Date() < this.tokenExpiry) {
      return this.accessToken;
    }

    if (this.operatorToken) {
      const issued = await this.operatorToken('https://www.googleapis.com/auth/cloud-platform');
      this.accessToken = issued.token;
      this.tokenExpiry = new Date(issued.expiresAt - 60_000);
      return issued.token;
    }
    if (!this.serviceAccountCreds?.private_key) {
      throw new Error('No service account credentials');
    }

    // Create JWT
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = {
      iss: this.serviceAccountCreds.client_email,
      sub: this.serviceAccountCreds.client_email,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
    };

    const jwt = await this.createJwt(header, payload, this.serviceAccountCreds.private_key);

    // Exchange JWT for access token
    const response = await fetchWithRetry('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    }, 4, true);

    if (!response.ok) {
      throw await googleTokenError(response, onCredentialRejected);
    }

    const data = (await response.json()) as { access_token: string; expires_in: number };
    this.accessToken = data.access_token;
    this.tokenExpiry = new Date(Date.now() + (data.expires_in - 60) * 1000);

    return this.accessToken!;
  }

  private async createJwt(
    header: Record<string, string>,
    payload: Record<string, unknown>,
    privateKey: string
  ): Promise<string> {
    const encoder = new TextEncoder();

    const headerB64 = this.base64UrlEncode(JSON.stringify(header));
    const payloadB64 = this.base64UrlEncode(JSON.stringify(payload));
    const unsignedToken = `${headerB64}.${payloadB64}`;

    // Import private key
    const pemContents = privateKey
      .replace('-----BEGIN PRIVATE KEY-----', '')
      .replace('-----END PRIVATE KEY-----', '')
      .replace(/\n/g, '');
    const binaryKey = Uint8Array.from(atob(pemContents), (c) => c.charCodeAt(0));

    const cryptoKey = await crypto.subtle.importKey(
      'pkcs8',
      binaryKey,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign']
    );

    // Sign
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      encoder.encode(unsignedToken)
    );

    const signatureB64 = this.base64UrlEncode(
      String.fromCharCode(...new Uint8Array(signature))
    );

    return `${unsignedToken}.${signatureB64}`;
  }

  private base64UrlEncode(str: string): string {
    return btoa(str)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  private async getService(
    serviceName: string
  ): Promise<CloudRunService | null> {
    if (!this.credentials) {
      return null;
    }

    const token = await this.getAccessToken();
    const { projectId, region } = this.credentials;
    const response = await fetch(
      `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services/${serviceName}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      const text = (await response.text()).slice(0, 500);
      throw new Error(`Cloud Run API error: ${response.status}${text ? ` ${text}` : ''}`);
    }

    return (await response.json()) as CloudRunService;
  }

  private primaryContainer(service: CloudRunService | null): CloudRunContainer | undefined {
    return service?.template?.containers?.[0] ?? service?.spec?.template?.spec?.containers?.[0];
  }

  private serviceRuntimeIdentity(service: CloudRunService | null): string | undefined {
    return service?.template?.serviceAccount
      ?? service?.template?.serviceAccountName
      ?? service?.spec?.template?.spec?.serviceAccountName;
  }

  private requiredRuntimeServiceAccountEmail(resource: string): string {
    const email = this.credentials?.runtimeServiceAccountEmail?.trim();
    if (!email) {
      throw new Error(
        `Cloud Run runtimeServiceAccountEmail is required to create ${resource}; refusing to run application code as the deploy credential.`
      );
    }
    return email;
  }

  private primaryJobContainer(job: CloudRunJob | null): CloudRunContainer | undefined {
    return job?.template?.template?.containers?.[0];
  }

  private jobRuntimeIdentity(job: CloudRunJob | null): string | undefined {
    return job?.template?.template?.serviceAccount
      ?? job?.template?.template?.serviceAccountName;
  }

  private serviceVpcAccess(service: CloudRunService | null): CloudRunVpcAccess | undefined {
    return service?.template?.vpcAccess ?? service?.spec?.template?.spec?.vpcAccess;
  }

  private normalizeCloudRunNetwork(value: string): string {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const normalized = value.replace(/^https:\/\/www\.googleapis\.com\/compute\/v1\//, '');
    const match = /^projects\/([^/]+)\/global\/networks\/([^/]+)$/.exec(normalized);
    const name = match?.[2] ?? (/^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(normalized) ? normalized : undefined);
    const projectId = match?.[1] ?? this.credentials.projectId;
    if (!name || projectId !== this.credentials.projectId) {
      throw new Error(`Cloud Run cache network must belong to connected GCP project ${this.credentials.projectId}; received ${value}.`);
    }
    return `projects/${projectId}/global/networks/${name}`;
  }

  private normalizeCloudRunSubnetwork(value: string): string {
    if (!this.credentials) throw new Error('Not connected. Call connect() first.');
    const normalized = value.replace(/^https:\/\/www\.googleapis\.com\/compute\/v1\//, '');
    const match = /^projects\/([^/]+)\/regions\/([^/]+)\/subnetworks\/([^/]+)$/.exec(normalized);
    const name = match?.[3] ?? (/^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(normalized) ? normalized : undefined);
    const projectId = match?.[1] ?? this.credentials.projectId;
    const region = match?.[2] ?? this.credentials.region;
    if (!name || projectId !== this.credentials.projectId || region !== this.credentials.region) {
      throw new Error(`Cloud Run cache subnetwork must belong to ${this.credentials.projectId}/${this.credentials.region}; received ${value}.`);
    }
    return `projects/${projectId}/regions/${region}/subnetworks/${name}`;
  }

  private normalizedVpcAccess(value?: CloudRunVpcAccess): ResolvedCloudRunVpcAccess['desired'] {
    const interfaces = value?.networkInterfaces ?? [];
    if (interfaces.length === 0) return undefined;
    if (interfaces.length !== 1 || !interfaces[0]?.network || !interfaces[0].subnetwork) {
      throw new Error('Cloud Run returned an incomplete or ambiguous Direct VPC egress attachment.');
    }
    return {
      network: this.normalizeCloudRunNetwork(interfaces[0].network),
      subnetwork: this.normalizeCloudRunSubnetwork(interfaces[0].subnetwork),
      egress: value?.egress ?? 'PRIVATE_RANGES_ONLY',
    };
  }

  private async getCloudSchedulerJob(
    schedulerJobName: string,
    token: string
  ): Promise<CloudSchedulerJob | null> {
    if (!this.credentials) {
      return null;
    }

    const { projectId, region } = this.credentials;
    const response = await fetch(
      `https://cloudscheduler.googleapis.com/v1/projects/${projectId}/locations/${region}/jobs/${schedulerJobName}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      const rawText = await response.text();
      const text = rawText.slice(0, 500);
      const providerCode = this.parseGoogleApiErrorCode(rawText);
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get?.('retry-after'));
      throw new FailureDiagnosticError(
        this.scrubDiagnostic(failureDiagnostic({
          category: classifyHttpFailure(response.status),
          provider: 'cloudrun',
          operation: 'read_deployment',
          httpStatus: response.status,
          ...(providerCode ? { providerCode } : {}),
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        }), [token]),
        `Cloud Scheduler API error: ${response.status}${text ? ` ${text}` : ''}`
      );
    }

    return await response.json() as CloudSchedulerJob;
  }

  private cloudBuildStatusFromResponse(response: CloudBuildStatus | CloudBuildOperation): CloudBuildStatus | undefined {
    if ('status' in response || 'id' in response) {
      return response as CloudBuildStatus;
    }
    if (!this.isCloudBuildOperation(response)) {
      return undefined;
    }
    return response.response ?? response.metadata?.build;
  }

  private cloudBuildIdFromOperation(response: CloudBuildStatus | CloudBuildOperation): string | undefined {
    if (!this.isCloudBuildOperation(response)) {
      return undefined;
    }
    return response.metadata?.build?.id ?? response.metadata?.buildId ?? response.response?.id;
  }

  private isCloudBuildOperation(response: CloudBuildStatus | CloudBuildOperation): response is CloudBuildOperation {
    return 'done' in response || 'metadata' in response || 'response' in response || 'error' in response;
  }

  private async getCloudRunService(serviceName: string, token: string): Promise<CloudRunService | null> {
    if (!this.credentials) {
      return null;
    }

    const { projectId, region } = this.credentials;
    const response = await fetch(
      `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services/${serviceName}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (response.status === 404) return null;
    if (!response.ok) {
      const rawText = await response.text();
      const text = rawText.slice(0, 500);
      const providerCode = this.parseGoogleApiErrorCode(rawText);
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get?.('retry-after'));
      throw new FailureDiagnosticError(
        this.scrubDiagnostic(failureDiagnostic({
          category: classifyHttpFailure(response.status),
          provider: 'cloudrun',
          operation: 'read_deployment',
          httpStatus: response.status,
          ...(providerCode ? { providerCode } : {}),
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        }), [token]),
        `Cloud Run service observation failed: ${response.status}${text ? ` ${text}` : ''}`
      );
    }

    return await response.json() as CloudRunService;
  }

  private matchesDeployment(resource: CloudRunService | CloudRunJob, collection: 'services' | 'jobs', id: string, uid?: string): boolean {
    const expected = `projects/${this.credentials?.projectId}/locations/${this.credentials?.region}/${collection}/${id}`;
    if (resource.deleteTime) return false;
    if (uid) return resource.name === expected && resource.uid === uid;
    return resource.name === id || resource.name === expected;
  }

  private cloudRunReadiness(service: CloudRunService | CloudRunJob | null, requireGeneration = false): { ready: boolean; error?: string } {
    if (!service || service.deleteTime) {
      return { ready: false };
    }

    const condition = service.terminalCondition ?? service.conditions?.find((entry) => entry.type === 'Ready');
    const state = condition?.state ?? condition?.status;
    const succeeded = state === 'CONDITION_SUCCEEDED' || state === 'True';
    const failed = state === 'CONDITION_FAILED' || state === 'False';
    const generationsMatch = (!requireGeneration || Boolean(service.generation))
      && String(service.generation ?? '') === String(service.observedGeneration ?? '');

    if (succeeded && generationsMatch && service.reconciling !== true) {
      return { ready: true };
    }

    if (failed && service.reconciling !== true) {
      const reason = condition?.reason ? `${condition.reason}: ` : '';
      return { ready: false, error: `${reason}${condition?.message ?? 'Ready condition failed'}` };
    }

    return { ready: false };
  }

  private async waitForCloudRunOperation(
    token: string,
    operation: CloudRunOperation,
    description: string,
    expectedResponseName?: string
  ): Promise<void> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }
    const operationPrefix = `projects/${this.credentials.projectId}/locations/${this.credentials.region}/operations/`;
    if (!operation.name || !operation.name.startsWith(operationPrefix) || operation.name.length <= operationPrefix.length) {
      throw new Error(`Cloud Run ${description} response did not include a trackable operation identity.`);
    }
    const operationName = operation.name;

    let current = operation;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (current.name !== operationName) {
        throw new Error(`Cloud Run ${description} operation status returned a different operation identity.`);
      }
      if (current.done) {
        if (current.error) {
          throw new Error(
            `Cloud Run ${description} operation failed: ${current.error.status ?? current.error.code ?? 'unknown'} ${current.error.message ?? ''}`.trim()
          );
        }
        if (expectedResponseName && !current.response?.name) {
          throw new Error(`Cloud Run ${description} operation completed without a resource identity.`);
        }
        if (expectedResponseName && current.response?.name !== expectedResponseName) {
          throw new Error(`Cloud Run ${description} operation returned a different resource identity.`);
        }
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
      const response = await fetch(`https://run.googleapis.com/v2/${operationName}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Cloud Run ${description} operation status check failed: ${response.status} ${text}`);
      }
      current = await response.json() as CloudRunOperation;
    }

    throw new Error(`Cloud Run ${description} operation did not finish before timeout`);
  }

  private async waitForCloudRunJobReady(jobName: string, token: string): Promise<CloudRunJob> {
    for (let attempt = 0; attempt < 60; attempt++) {
      const job = await this.getCloudRunJob(jobName, token);
      const readiness = this.cloudRunReadiness(job);
      if (readiness.ready) {
        return job!;
      }
      if (readiness.error) {
        throw new Error(`Cloud Run job ${jobName} is not ready: ${readiness.error}`);
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    throw new Error(`Cloud Run job ${jobName} was not ready before timeout`);
  }

  private async getCloudRunJob(
    jobName: string,
    token: string
  ): Promise<CloudRunJob | null> {
    if (!this.credentials) {
      return null;
    }

    const { projectId, region } = this.credentials;
    const response = await fetch(
      `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/jobs/${jobName}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      const rawText = await response.text();
      const text = rawText.slice(0, 500);
      const providerCode = this.parseGoogleApiErrorCode(rawText);
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get?.('retry-after'));
      throw new FailureDiagnosticError(
        this.scrubDiagnostic(failureDiagnostic({
          category: classifyHttpFailure(response.status),
          provider: 'cloudrun',
          operation: 'read_deployment',
          httpStatus: response.status,
          ...(providerCode ? { providerCode } : {}),
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        }), [token]),
        `Cloud Run Jobs API error: ${response.status}${text ? ` ${text}` : ''}`
      );
    }

    return await response.json() as CloudRunJob;
  }

  private formatError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error
      ? (error as Error & { cause?: unknown }).cause
      : undefined;
    if (!cause || typeof cause !== 'object') {
      return message;
    }

    const causeRecord = cause as Record<string, unknown>;
    const fields = ['code', 'errno', 'syscall', 'hostname', 'host', 'address', 'port']
      .map((field) => {
        const value = causeRecord[field];
        return typeof value === 'string' || typeof value === 'number' ? `${field}=${value}` : undefined;
      })
      .filter((value): value is string => Boolean(value));
    const causeMessage = cause instanceof Error && cause.message !== message ? cause.message : undefined;
    const details = [causeMessage, ...fields].filter((value): value is string => Boolean(value));
    return details.length > 0 ? `${message} (${details.join(', ')})` : message;
  }

  private sanitizeName(name: string): string {
    // Cloud Run service names must be lowercase, alphanumeric with hyphens
    return name
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .substring(0, 63);
  }

  private labelValue(value: string): string {
    const normalized = value
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .substring(0, 63);
    return normalized || 'unknown';
  }

  /** Only selected, reviewed credential updates remain outside the infrastructure engine. */
  async setEnvVars(environment: Environment, service: Service, vars: Record<string, string>, options: DeploymentMutationOptions = {}): Promise<Receipt> {
    if (options.requireCredentialUpdate) return this.setCredentialEnvVars(environment, service, vars);
    return { success: false, message: 'Only reviewed credential updates are available for existing workloads. Resource configuration is managed by the OpenTofu engine.' };
  }

  private async setCredentialEnvVars(environment: Environment, service: Service, vars: Record<string, string>): Promise<Receipt> {
    let attempted = false;
    try {
      if (!this.credentials) throw new Error();
      const binding = parseHostingBindings(environment);
      const target = binding.services?.[service.name];
      const job = serviceWorkloadKind(service) === 'cron';
      const id = job ? target?.jobName : target?.serviceId;
      if (binding.provider !== this.name || binding.projectId !== this.credentials.projectId || binding.environmentId !== this.credentials.region || !id || !/^[a-z][a-z0-9-]*$/.test(id)) throw new Error();
      const token = await this.getAccessToken();
      const resource = `projects/${this.credentials.projectId}/locations/${this.credentials.region}/${job ? 'jobs' : 'services'}/${id}`;
      const current: any = job ? await this.getCloudRunJob(id, token) : await this.getCloudRunService(id, token);
      const template = job ? current?.template?.template : current?.template;
      if (current?.name !== resource || !current.uid || !current.etag || (target?.resourceUid && current.uid !== target.resourceUid)
        || !Array.isArray(template?.containers) || !template.containers.length || !template.containers[0].image) throw new Error();
      const original = template.containers[0];
      const keys = new Set(Object.keys(vars));
      const oldEnv = original.env ?? [];
      if (!Array.isArray(oldEnv) || oldEnv.some((entry: any) => typeof entry.name !== 'string') || new Set(oldEnv.map((entry: any) => entry.name)).size !== oldEnv.length) throw new Error();
      const remaining = new Map(Object.entries(vars));
      const env = oldEnv.map((entry: any) => {
        if (!keys.has(entry.name)) return entry;
        remaining.delete(entry.name);
        return { name: entry.name, value: vars[entry.name] };
      }).concat([...remaining].map(([name, value]) => ({ name, value })));
      const containers = [{ ...original, env }, ...template.containers.slice(1)];
      // Jobs have no updateMask in their public REST contract, so preserve the
      // complete writable job and execution template. Services have a field mask.
      const body = job ? { ...Object.fromEntries(['name', 'etag', 'labels', 'annotations', 'launchStage', 'binaryAuthorization'].filter(key => current[key] !== undefined).map(key => [key, current[key]])),
        template: { ...current.template, template: { ...template, containers } } }
        : { name: resource, etag: current.etag, template: { containers } };
      attempted = true;
      const response = await fetch(`https://run.googleapis.com/v2/${resource}${job ? '' : '?updateMask=template.containers'}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error();
      await this.waitForCloudRunOperation(token, await response.json() as CloudRunOperation, 'credential update', resource);
      const after: any = job ? await this.waitForCloudRunJobReady(id, token) : await this.waitForCloudRunServiceReady(id, token);
      const afterTemplate = job ? after?.template?.template : after?.template;
      if (after?.name !== resource || after.uid !== current.uid || this.unappliedRuntimeEnvKeys(afterTemplate?.containers?.[0], vars).length) throw new Error();
      const preserves = (expected: any, actual: any): boolean => Array.isArray(expected)
        ? expected.length === 0 && actual === undefined || Array.isArray(actual) && expected.length === actual.length
          && expected.every((entry, index) => preserves(entry, entry?.name ? actual.find((candidate: any) => candidate.name === entry.name) : actual[index]))
        : expected && typeof expected === 'object'
          ? Boolean(actual) && Object.entries(expected).every(([key, value]) => preserves(value, actual[key]))
          : expected === actual || actual === undefined && [false, 0, ''].includes(expected);
      if (!preserves({ ...template, containers }, afterTemplate)) throw new Error();
      const beforeDeployment = job ? undefined : this.observedServiceDeployment(current, this.cloudRunReadiness(current, true).ready).deployment?.id;
      const afterDeployment = job ? undefined : this.observedServiceDeployment(after, this.cloudRunReadiness(after, true).ready).deployment?.id;
      return { success: true, message: 'Selected Cloud Run credential configuration verified; runtime and application use require separate evidence.', data: {
        credentialValueEvidence: 'readback', credentialUpdateActivation: job ? 'deferred' : 'provider-rollout',
        serviceId: id, resourceUid: current.uid, configurationUpdated: true, runtimeRolloutRequired: true,
        ...(beforeDeployment ? { rolloutBaseline: { state: 'present', deploymentId: beforeDeployment } } : { rolloutBaseline: { state: 'unknown' } }),
        ...(afterDeployment ? { deploymentId: afterDeployment } : {}), mutationAttempted: true,
      } };
    } catch { return { success: false, message: attempted ? 'Cloud Run credential write requires readback recovery.' : 'Exact Cloud Run credential target could not be verified; no write attempted.', data: { mutationAttempted: attempted } }; }
  }

  private unappliedRuntimeEnvKeys(container: CloudRunContainer | undefined, vars: Record<string, string>): string[] {
    const observed = new Map(
      (container?.env ?? [])
        .filter((entry): entry is { name: string; value?: string } => typeof entry.name === 'string')
        .map((entry) => [entry.name, entry.value])
    );
    return Object.entries(vars).filter(([key, value]) => observed.get(key) !== value).map(([key]) => key);
  }

  private async waitForCloudRunServiceReady(
    serviceName: string,
    token: string
  ): Promise<CloudRunService | null> {
    if (!this.credentials) {
      throw new Error('Not connected. Call connect() first.');
    }
    const resourceName = `projects/${this.credentials.projectId}/locations/${this.credentials.region}/services/${serviceName}`;
    for (let attempt = 0; attempt < 120; attempt++) {
      const service = await this.getCloudRunService(serviceName, token);
      const readiness = this.cloudRunReadiness(service);
      if (readiness.ready) {
        if (service?.name !== resourceName) {
          throw new Error(
            `Cloud Run service ${serviceName} became ready with a different resource identity: ${service?.name ?? 'missing'}.`
          );
        }
        return service;
      }
      if (readiness.error) {
        throw new Error(`Cloud Run service ${serviceName} is not ready: ${readiness.error}`);
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    throw new Error(`Cloud Run service ${serviceName} was not ready before timeout`);
  }
}

// Self-register with provider registry
providerRegistry.register({
  metadata: {
    name: 'cloudrun',
    displayName: 'GCP Cloud Run',
    category: 'deployment',
    credentialsSchema: CloudRunCredentialsSchema,
    credentials: {
      agentManagedKeys: ['runtimeServiceAccountEmail'],
    },
    maturity: {
      lifecycle: {
        hosting: {
          status: 'planned',
          reason: 'The OpenTofu engine manages infrastructure. Authentication and operational tools remain available.',
        },
      },
    },
    orchestration: {
      diff: {
        workloadKindObservation: 'exact',
      },
      logs: {
        runtime: true,
        deployments: true,
      },
    },
  },
  factory: async (credentials, onCredentialRejected) => {
    const adapter = new CloudRunAdapter();
    await adapter.connect(credentials, onCredentialRejected);
    return adapter;
  },
  inspection: {
    resources: ['environment', 'service', 'artifact', 'secret'],
    defaultResource: 'environment',
    selectors: {
      environment: { mode: 'environment-forensics', required: ['project', 'env'], optional: ['scope', 'region', 'limit'], list: true },
      service: {
        mode: 'provider-resource',
        optional: ['project', 'scope', 'id', 'name', 'region', 'limit'],
        mutuallyExclusive: [['id', 'name']],
        list: true,
        scopeKeys: ['projectId', 'location'],
        collectionKey: 'services',
      },
      artifact: {
        mode: 'provider-resource',
        optional: ['project', 'scope', 'id', 'name', 'region', 'limit'],
        mutuallyExclusive: [['id', 'name']],
        list: true,
        scopeKeys: ['projectId', 'location'],
        collectionKey: 'artifacts',
      },
      secret: {
        mode: 'provider-resource',
        optional: ['project', 'scope', 'id', 'name', 'limit'],
        mutuallyExclusive: [['id', 'name']],
        list: true,
        scopeKeys: ['projectId'],
        collectionKey: 'secrets',
      },
    },
    inspect: (adapter, request) => {
      const cloudRun = adapter as CloudRunAdapter;
      if (request.resource === 'service') return cloudRun.inspectServiceResources(request);
      if (request.resource === 'artifact') return cloudRun.inspectArtifactResources(request);
      if (request.resource === 'secret') return cloudRun.inspectSecretResources(request);
      return cloudRun.inspectEnvironmentResources(request);
    },
  },
  retainedCleanup: {
    resources: ['service', 'artifact', 'secret'],
    destroy: (adapter, target) => (adapter as CloudRunAdapter).destroyRetainedResource(target),
  },
});
