import { createHash } from 'node:crypto';
import { gcpEngineBackend } from '../adapters/providers/gcp/tofu/gcp-engine.backend.js';
import { buildGoogleOwnerVault, googleVaultProjectNumber, locateGoogleOwnerVault } from '../adapters/providers/gcp/tofu/gcp-owner-vault.js';
import type { EnginePlanParams } from './cloud-engines.js';
import type { CommandContext } from './context.js';
import { engineGcpAdapter } from './infrastructure-engine.js';
import { resolveOwnerAuthority } from './owner-vault-access.js';
import type { PreparedOwnerVault } from './owner-vault-setup.js';

export async function prepareGoogleOwnerVault(ctx: CommandContext, params: EnginePlanParams, repository: string, environmentId: string): Promise<PreparedOwnerVault | { blocked: string }> {
  const hosting = params.spec.environments[params.environmentName]?.hosting;
  const environment = ctx.repos.environments.findByProjectAndName(params.project.id, params.environmentName);
  if (hosting?.provider !== 'cloudrun' || environment?.id !== environmentId) return { blocked: 'Select the saved Google Cloud environment for this repository.' };
  const bound = environment.platformBindings.projectId;
  if (bound !== undefined && typeof bound !== 'string') return { blocked: 'The saved Google Cloud project identity is invalid.' };
  const selected = hosting.gcpProjectId ?? bound;
  const adapter = await engineGcpAdapter(params.project, selected) ?? (selected ? await engineGcpAdapter(params.project) : undefined);
  const connection = adapter?.engineConnection();
  if (!connection || (selected && connection.projectId !== selected) || (bound && connection.projectId !== bound)) {
    return { blocked: 'Connect the repository to its verified Google Cloud project before setting up recovery.' };
  }
  const project = connection.projectId;
  const owner = await resolveOwnerAuthority(ctx, { project: params.project.name, repository, target: { provider: 'gcp', project } });
  if ('blocked' in owner) return owner;
  if (!owner.googleToken || !/^[^@\s]+@[^@\s]+$/.test(owner.principal) || owner.principal.endsWith('.gserviceaccount.com')) {
    return { blocked: 'Sign in with the Google account that will own the private journal.' };
  }
  const token = owner.googleToken;
  const number = await googleVaultProjectNumber(project, token).catch(() => undefined);
  if (!number) return { blocked: 'The signed-in Google owner could not verify the active billing project for the recovery vault.' };
  const boundRegion = environment.platformBindings.environmentId;
  const region = hosting.region ?? (typeof boundRegion === 'string' ? boundRegion : 'us-central1');
  if (!/^[a-z]+-[a-z]+[0-9]+$/.test(region)) return { blocked: 'Choose a supported Google region for the recovery vault.' };
  const marker = createHash('sha256').update(owner.scope.repositoryId + '/' + params.project.name).digest('hex').slice(0, 24);
  const setup = { marker, number, project, region, ownerEmail: owner.principal, bucket: 'hv-owner-' + number + '-' + marker, ring: 'hv-owner-' + marker };
  return { environmentId, repository, ownerId: owner.principalId, configuration: buildGoogleOwnerVault(setup), backend: gcpEngineBackend,
    state: { provider: 'gcp', projectId: params.project.id, environmentId: 'owner-' + marker, partition: 'project-shared' },
    label: `${setup.bucket}, its dedicated KMS key ring and two resource tag bindings in ${project}/${region}, restricted to ${owner.principal}`,
    inspect: () => locateGoogleOwnerVault(setup, token),
    administrator: async () => ({ env: { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_PROJECT: project }, redact: [token] }) };
}
