import type { CommandContext } from './context.js';
import type { Environment } from '../domain/entities/environment.entity.js';
import type { Project } from '../domain/entities/project.entity.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import { resolveAwsEngineContext } from './infrastructure-engine-aws.js';
import { readAwsImageBuildLogs } from '../adapters/providers/aws/aws-release.client.js';
import { redactEngineOutput } from '../adapters/engine/opentofu/runner.js';
import { HvError } from './results.js';

/** Read an image build that belongs to the environment, even before services exist. */
export async function readEnvironmentBuildLogs(
  ctx: CommandContext,
  project: Project,
  environment: Environment,
  boundProvider: string | undefined,
  fallbackProvider: string,
  deploymentId: string | undefined,
  limit = 120,
) {
  if (boundProvider && boundProvider !== 'aws') return;
  const spec = new SpecStore().preview(project) ?? undefined;
  const provider = boundProvider ?? spec?.environments[environment.name]?.hosting.provider ?? fallbackProvider;
  if (provider !== 'aws') return;
  if (!deploymentId) throw new HvError('VALIDATION', 'Pass the exact CodeBuild ID from the image release.');
  const context = await resolveAwsEngineContext(ctx, project, environment.name, spec, undefined, { recoverImageRecord: false });
  if ('blocked' in context) throw new HvError('VALIDATION', context.blocked);
  const redact = [...context.auth.redact, ...Object.values(context.credentials)].filter(Boolean);
  try {
    const build = await readAwsImageBuildLogs(
      { ...context.connection, prefix: context.prefix, credentials: context.credentials, environmentId: environment.id },
      deploymentId, limit, redact);
    return { ...build, provider, deploymentId };
  } catch (error) {
    throw new HvError('PROVIDER_ERROR', redactEngineOutput(error instanceof Error ? error.message : String(error), redact));
  }
}
