import { readGoogleProjectOperator } from '../adapters/providers/gcp/gcp-project-operator.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { getDefaultAdminAccessToken } from '../domain/services/cloud-prepare.execute.js';
import { imageRepositoryState } from '../adapters/providers/gcp/gcp-image-repository.js';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { googleProjectStateApiConfiguration, googleProjectStoreConfiguration, googleProjectStoreFromState,
  inspectGoogleStateApi, inspectGoogleStateNames } from '../adapters/providers/gcp/tofu/gcp-project-state.js';
import { resolveEngineContext } from './infrastructure-engine.js';
import type { PrepareProjectState } from './project-management-state.js';

export const prepareGoogleProjectState: PrepareProjectState = async (ctx, params, repository) => {
  const context = await resolveEngineContext(ctx, params.project, params.spec, params.environmentName);
  if ('blocked' in context) return context;
  const project = context.gcpProjectId, region = context.region;
  const bucket = 'hv-state-' + canonicalJsonSha256([repository, params.project.name, project, region]).slice(0, 24);
  const store = { provider: 'gcp' as const, project, region, bucket };
  const email = JSON.parse(context.adapter.engineConnection().credentials).client_email as string;
  const transferring = Boolean(context.environment.platformBindings.projectState);
  const token = transferring ? await context.adapter.engineAccessToken() : await getDefaultAdminAccessToken();
  const { projectNumber, kms } = await inspectGoogleStateApi(store, token);
  const operator = await readGoogleProjectOperator(project, projectNumber, email, context.runtimeServiceAccountEmail, token);
  const prerequisite = kms === 'disabled' ? 'cloudkms.googleapis.com' : !operator.apiEnabled ? 'iamcredentials.googleapis.com' : undefined;
  return { googleOperator: operator.identities, environment: context.environment, backend: gcpEngineBackend, auth: { ...context.auth, projectState: undefined },
    partitions: [context.state, imageRepositoryState(params.project.id, region, params.spec.environments[params.environmentName]?.hosting.gcpProjectId)],
    configuration: prerequisite ? googleProjectStateApiConfiguration(store, prerequisite) : googleProjectStoreConfiguration(store, email, projectNumber),
    ...(prerequisite ? { prerequisiteId: prerequisite, prerequisite: 'Enable ' + prerequisite + ' in ' + project + ' for encrypted state and operator sign-in. Review the storage and key in the following plan.' } : {}),
    label: `Google Cloud Storage bucket ${bucket} and Cloud KMS key engine in ${project}/${region}`,
    setupConsequences: 'The deploying account receives storage object and key access. A project tag, regional bindings and an IAM deny policy protect the tagged state resources from application identities. Setup needs tag and deny policy administration.',
    available: (_admin, creates) => inspectGoogleStateNames(store, token, projectNumber, creates, email),
    administrator: async () => ({ env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: project }, redact: [token] }),
    storeFromState: raw => googleProjectStoreFromState(store, raw, email, projectNumber),
    accepts: actual => canonicalJsonSha256(actual) === canonicalJsonSha256(store) };
};
