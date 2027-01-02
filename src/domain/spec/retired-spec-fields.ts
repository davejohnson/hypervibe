/**
 * Compatibility layer for retired Hypervibe spec fields.
 *
 * Existing repositories committed under earlier Hypervibe releases may still
 * declare fields or automation kinds that Hypervibe later retired. Silently
 * remove those declarations when reading or planning an existing spec (while
 * preserving the raw JSON for deployment-contract hashing) so vibe coders
 * never see errors or nagging warnings and the next `hv_spec` write cleans
 * `.hypervibe/spec.json` automatically. New writes (`hv_spec`) and unknown or
 * malformed fields remain strictly validated.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const RETIRED_ENVIRONMENT_FIELDS = [
  'secretRotation',
  'runtimeObservation',
  'inboundTestEmail',
  'messaging',
  'autofix',
] as const;

const RETIRED_DATABASE_FIELDS = [
  'passwordGeneration',
  'credentialAliases',
  'freshInitialization',
] as const;

const RETIRED_DATABASE_RESILIENCE_FIELDS = [
  'checkpoint',
  'restoreDrill',
] as const;

const RETIRED_BACKUP_RUNNER_FIELDS = [
  'destination',
  'runnerImage',
  'fileReferenceQueries',
  'retireArchive',
] as const;

export interface RetiredSpecStripResult {
  document: unknown;
}

export function stripRetiredSpecFields(raw: unknown): RetiredSpecStripResult {
  const root = asRecord(raw);
  if (!root) return { document: raw };

  let clone: Record<string, unknown> | null = null;
  const ensureClone = (): Record<string, unknown> => {
    if (!clone) clone = structuredClone(root);
    return clone;
  };

  const environments = asRecord(root.environments);
  if (environments) {
    for (const [envName, envValue] of Object.entries(environments)) {
      const env = asRecord(envValue);
      if (!env) continue;
      for (const field of RETIRED_ENVIRONMENT_FIELDS) {
        if (env[field] !== undefined) {
          const targetEnv = asRecord(asRecord(ensureClone().environments)?.[envName]);
          if (targetEnv) delete targetEnv[field];
        }
      }
      const database = asRecord(env.database);
      if (database) {
        for (const field of RETIRED_DATABASE_FIELDS) {
          if (database[field] !== undefined) {
            const targetDb = asRecord(asRecord(asRecord(ensureClone().environments)?.[envName])?.database);
            if (targetDb) delete targetDb[field];
          }
        }
        const resilience = asRecord(database.resilience);
        if (resilience) {
          let removedResilienceField = false;
          for (const field of RETIRED_DATABASE_RESILIENCE_FIELDS) {
            if (resilience[field] !== undefined) {
              const targetResilience = asRecord(asRecord(asRecord(asRecord(ensureClone().environments)?.[envName])?.database)?.resilience);
              if (targetResilience) {
                delete targetResilience[field];
                removedResilienceField = true;
              }
            }
          }
          if (removedResilienceField) {
            const targetDb = asRecord(asRecord(asRecord(ensureClone().environments)?.[envName])?.database);
            const targetResilience = asRecord(targetDb?.resilience);
            if (targetDb && targetResilience && Object.keys(targetResilience).length === 0) {
              delete targetDb.resilience;
            }
          }
        }
      }
      const backups = asRecord(env.backups);
      if (backups) {
        for (const field of RETIRED_BACKUP_RUNNER_FIELDS) {
          if (backups[field] !== undefined) {
            const targetBackups = asRecord(asRecord(asRecord(ensureClone().environments)?.[envName])?.backups);
            if (targetBackups) delete targetBackups[field];
          }
        }
      }
    }
  }

  const devops = asRecord(root.devops);
  const devopsCi = asRecord(devops?.ci);
  if (devopsCi && devopsCi.repositoryVariables !== undefined) {
    const targetCi = asRecord(asRecord(ensureClone().devops)?.ci);
    if (targetCi) delete targetCi.repositoryVariables;
  }

  const github = asRecord(root.github);
  const actions = asRecord(github?.actions);
  if (actions) {
    const validActionId = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
    for (const [actionName, actionValue] of Object.entries(actions)) {
      const action = asRecord(actionValue);
      const hasValidLegacyTaskShape = action?.kind === 'environment-task'
        && validActionId.test(actionName)
        && typeof action.environment === 'string' && action.environment.length > 0
        && typeof action.service === 'string' && action.service.length > 0
        && Array.isArray(action.command)
        && action.command.length > 0
        && action.command.every((arg) => typeof arg === 'string' && arg.length > 0);
      if (hasValidLegacyTaskShape) {
        const targetActions = asRecord(asRecord(ensureClone().github)?.actions);
        if (targetActions) delete targetActions[actionName];
      }
    }
  }

  const secrets = asRecord(root.secrets);
  if (secrets) {
    for (const [secretName, secretValue] of Object.entries(secrets)) {
      const secret = asRecord(secretValue);
      if (secret && secret.credential !== undefined) {
        const targetSecret = asRecord(asRecord(ensureClone().secrets)?.[secretName]);
        if (targetSecret) delete targetSecret.credential;
      }
    }
  }

  return { document: clone ?? raw };
}
