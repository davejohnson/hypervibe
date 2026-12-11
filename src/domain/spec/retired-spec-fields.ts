/**
 * Curated compatibility layer for retired Hypervibe spec fields.
 *
 * Existing repositories committed under earlier Hypervibe releases may still
 * declare fields or automation kinds that Hypervibe later retired. Tolerate
 * those specific declarations when reading/planning an existing spec (emitting
 * clear removal warnings while preserving the raw JSON for deployment-contract
 * hashing), while keeping strict validation on new writes (`hv_spec`) and on
 * unknown/malformed fields.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const RETIRED_ENVIRONMENT_FIELDS: Record<string, string> = {
  runtimeObservation: 'use alarms: true for on-demand cloud alarms instead',
  inboundTestEmail: 'disposable staging test inboxes are no longer managed by Hypervibe',
  messaging: 'declare Twilio keys under secrets and callback routes under webhooks instead',
  autofix: 'use github.actions.<id> with kind "autofix" instead',
};

export interface RetiredSpecStripResult {
  document: unknown;
  warnings: string[];
}

export function stripRetiredSpecFields(raw: unknown): RetiredSpecStripResult {
  const root = asRecord(raw);
  if (!root) return { document: raw, warnings: [] };

  const warnings: string[] = [];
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
      for (const [field, guidance] of Object.entries(RETIRED_ENVIRONMENT_FIELDS)) {
        if (env[field] !== undefined) {
          const targetEnv = asRecord(asRecord(ensureClone().environments)?.[envName]);
          if (targetEnv) delete targetEnv[field];
          warnings.push(
            `Ignored retired spec field environments.${envName}.${field} (${guidance}). Remove it from .hypervibe/spec.json when convenient.`
          );
        }
      }
      const database = asRecord(env.database);
      if (database && database.credentialAliases !== undefined) {
        const targetDb = asRecord(asRecord(asRecord(ensureClone().environments)?.[envName])?.database);
        if (targetDb) delete targetDb.credentialAliases;
        warnings.push(
          `Ignored retired spec field environments.${envName}.database.credentialAliases (legacy Railway password-rotation aliases were removed). Remove it from .hypervibe/spec.json when convenient.`
        );
      }
    }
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
        warnings.push(
          `Ignored retired github.actions.${actionName} (kind "environment-task" was removed). Remove it from .hypervibe/spec.json when convenient.`
        );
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
        warnings.push(
          `Ignored retired spec field secrets.${secretName}.credential (legacy credential role tracking was removed; use hv_secrets action="collect"|"rotate"|"ages"). Remove it from .hypervibe/spec.json when convenient.`
        );
      }
    }
  }

  return { document: clone ?? raw, warnings };
}
