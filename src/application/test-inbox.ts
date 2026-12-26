import {
  normalizeTestmailNamespace,
  TestmailAdapter,
  TestmailApiError,
  TestmailCredentialsSchema,
  TESTMAIL_TAG_PATTERN,
  type TestmailReadResult,
} from '../adapters/providers/testmail/testmail.adapter.js';
import type { Connection } from '../domain/entities/connection.entity.js';
import { connectionSetupOptions, connectionVerificationMessage } from '../domain/services/connection-guidance.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import type { CommandContext } from './context.js';

export interface ReadTestInboxParams {
  project?: string;
  env?: string;
  namespace?: string;
  tag?: string;
  since?: string;
  limit?: number;
  waitSeconds?: number;
  fetchImpl?: typeof fetch;
}

export type ReadTestInboxOutcome =
  | {
    success: true;
    data: TestmailReadResult & {
      provider: 'testmail';
      project?: string;
      environment?: string;
    };
    hint?: string;
  }
  | {
    success: false;
    code: 'VALIDATION' | 'MISSING_CONNECTION' | 'PROVIDER_ERROR';
    error: string;
    options?: Record<string, unknown>;
  };

type DecryptedCredentials =
  | { kind: 'ok'; credentials: { apiKey: string; namespace?: string } }
  | { kind: 'unreadable' }
  | { kind: 'invalid_shape' };

function decryptTestmailCredentials(ctx: CommandContext, connection: Connection): DecryptedCredentials {
  let raw: unknown;
  try {
    raw = ctx.secretStore.decryptObject(connection.credentialsEncrypted);
  } catch {
    return { kind: 'unreadable' };
  }
  const parsed = TestmailCredentialsSchema.safeParse(raw);
  return parsed.success ? { kind: 'ok', credentials: parsed.data } : { kind: 'invalid_shape' };
}

function resolveStoredNamespace(
  connection: Connection,
  creds: { namespace?: string } | null
): { namespace?: string; conflict?: string } {
  const rawScope = connection.scope?.trim();
  const scoped = rawScope ? normalizeTestmailNamespace(rawScope) : undefined;
  const configured = normalizeTestmailNamespace(creds?.namespace);
  if (rawScope && !scoped) {
    return { conflict: `Saved Testmail connection scope "${rawScope}" is not a valid namespace.` };
  }
  if (scoped && configured && scoped !== configured) {
    return {
      conflict: `Saved Testmail connection has conflicting scope ("${scoped}") and credentials.namespace ("${configured}"). Re-save or verify it with one consistent namespace.`,
    };
  }
  return { namespace: scoped ?? configured };
}

function verifyScopeHint(connection: Connection): string {
  return `Verify the saved Testmail connection with hv_connections provider="testmail" action="verify"${connection.scope ? ` scope="${connection.scope}"` : ''}.`;
}

export async function readTestInboxEmails(
  ctx: CommandContext,
  params: ReadTestInboxParams
): Promise<ReadTestInboxOutcome> {
  const project = params.project
    ? ctx.resolveProjectOrThrow({ project: params.project, readOnly: true })
    : ctx.resolveProject({ readOnly: true });

  const requestedEnv = params.env !== undefined ? params.env.trim() : undefined;
  if (params.env !== undefined && !requestedEnv) {
    return {
      success: false,
      code: 'VALIDATION',
      error: 'env cannot be blank. Name a non-production environment from the project spec, or omit env for local testing.',
    };
  }

  if (requestedEnv) {
    if (!project) {
      return {
        success: false,
        code: 'VALIDATION',
        error: 'Pass project alongside env, or omit env to inspect the connected test inbox directly.',
      };
    }
    const spec = new SpecStore().inspect(project);
    if (!spec) {
      return {
        success: false,
        code: 'VALIDATION',
        error: `Project "${project.name}" has no spec declaring non-production environment "${requestedEnv}". Omit env for local testing or define the environment first.`,
      };
    }
    if (!Object.hasOwn(spec.environments, requestedEnv)) {
      const available = Object.keys(spec.environments);
      return {
        success: false,
        code: 'VALIDATION',
        error: `Environment "${requestedEnv}" does not exist in project "${project.name}"${available.length ? ` (available: ${available.join(', ')})` : ''}.`,
      };
    }
    const envSpec = spec.environments[requestedEnv]!;
    if (envSpec.production !== false) {
      return {
        success: false,
        code: 'VALIDATION',
        error: `Test inboxes require an environment explicitly marked production: false; "${requestedEnv}" is not marked non-production. Choose a staging/preview environment or omit env for local testing.`,
      };
    }
  }

  let validatedTag: string | undefined;
  if (params.tag !== undefined) {
    const trimmed = params.tag.trim();
    if (!trimmed || !TESTMAIL_TAG_PATTERN.test(trimmed)) {
      return {
        success: false,
        code: 'VALIDATION',
        error: 'tag must be 1-64 characters containing only letters, digits, dots, underscores, pluses, and dashes (omit tag for an unfiltered read).',
      };
    }
    validatedTag = trimmed;
  }

  let sinceMs: number | undefined;
  if (params.since !== undefined) {
    const parsed = Date.parse(params.since);
    if (!Number.isFinite(parsed)) {
      return {
        success: false,
        code: 'VALIDATION',
        error: 'since must be a valid ISO-8601 timestamp (for example "2026-12-19T12:00:00Z").',
      };
    }
    sinceMs = parsed;
  }

  let requestedNamespace: string | undefined;
  if (params.namespace !== undefined) {
    const normalized = normalizeTestmailNamespace(params.namespace);
    if (!normalized) {
      return {
        success: false,
        code: 'VALIDATION',
        error: 'namespace must be 1-32 lowercase letters, digits, or dashes (for example "abc12").',
      };
    }
    requestedNamespace = normalized;
  }

  const allConnections = ctx.repos.connections.findAll().filter((entry) => entry.provider === 'testmail');
  if (allConnections.length === 0) {
    return {
      success: false,
      code: 'MISSING_CONNECTION',
      error: 'No Testmail.app connection is configured for temporary test email checks.',
      options: connectionSetupOptions('testmail', {
        ...(project?.name ? { project: project.name } : {}),
        ...(requestedNamespace ? { scope: requestedNamespace } : {}),
      }),
    };
  }

  const resolved = allConnections.map((connection) => {
    const decrypted = decryptTestmailCredentials(ctx, connection);
    const creds = decrypted.kind === 'ok' ? decrypted.credentials : null;
    const ns = resolveStoredNamespace(connection, creds);
    return { connection, decrypted, creds, namespace: ns.namespace, namespaceConflict: ns.conflict };
  });

  let selected: (typeof resolved)[number] | undefined;
  if (requestedNamespace) {
    selected = resolved.find((entry) => entry.namespace === requestedNamespace)
      ?? resolved.find((entry) => normalizeTestmailNamespace(entry.connection.scope) === requestedNamespace);
    if (!selected) {
      return {
        success: false,
        code: 'MISSING_CONNECTION',
        error: `No Testmail.app connection is configured for namespace "${requestedNamespace}".`,
        options: connectionSetupOptions('testmail', {
          ...(project?.name ? { project: project.name } : {}),
          scope: requestedNamespace,
        }),
      };
    }
  } else if (resolved.length === 1) {
    selected = resolved[0];
  } else {
    const available = resolved.map((entry) => entry.namespace ?? entry.connection.scope ?? '(unscoped)');
    return {
      success: false,
      code: 'VALIDATION',
      error: `Multiple Testmail.app connections exist (${available.join(', ')}). Pass namespace to choose which test inbox to read.`,
      options: { details: { availableNamespaces: available } },
    };
  }

  if (!selected) {
    return {
      success: false,
      code: 'MISSING_CONNECTION',
      error: 'No matching Testmail.app connection was found.',
    };
  }

  if (selected.decrypted.kind === 'unreadable') {
    return {
      success: false,
      code: 'PROVIDER_ERROR',
      error: 'A saved Testmail.app connection exists, but its encrypted credentials could not be decrypted on this machine. Check your local Hypervibe encryption key or profile before replacing it.',
      options: { next: ['hv_connections'] },
    };
  }

  if (selected.decrypted.kind === 'invalid_shape' || selected.namespaceConflict || !selected.creds || !selected.namespace) {
    return {
      success: false,
      code: 'VALIDATION',
      error: selected.namespaceConflict
        ?? 'The saved Testmail.app connection is missing a valid namespace or credential shape.',
      options: {
        next: ['hv_connections'],
        hint: verifyScopeHint(selected.connection),
      },
    };
  }

  if (selected.connection.status !== 'verified') {
    return {
      success: false,
      code: 'MISSING_CONNECTION',
      error: connectionVerificationMessage(selected.connection),
      options: {
        next: ['hv_connections'],
        hint: verifyScopeHint(selected.connection),
      },
    };
  }

  const adapter = new TestmailAdapter(params.fetchImpl);
  adapter.connect({ apiKey: selected.creds.apiKey, namespace: selected.namespace });

  try {
    const result = await adapter.readEmails({
      namespace: selected.namespace,
      ...(validatedTag ? { tag: validatedTag } : {}),
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.waitSeconds !== undefined ? { waitSeconds: params.waitSeconds } : {}),
    });
    const targetAddress = result.testAddress ?? result.addressPattern;
    return {
      success: true,
      data: {
        provider: 'testmail',
        ...(project?.name ? { project: project.name } : {}),
        ...(requestedEnv ? { environment: requestedEnv } : {}),
        ...result,
      },
      ...(result.messages.length === 0
        ? { hint: `No matching test emails found yet. Send a test email to ${targetAddress} and call hv_logs source="test-inbox" again (pass waitSeconds=30 to wait for delivery).` }
        : {}),
    };
  } catch (error) {
    if (error instanceof TestmailApiError) {
      if (error.category === 'validation') {
        return { success: false, code: 'VALIDATION', error: error.message };
      }
      if (error.category === 'auth') {
        return {
          success: false,
          code: 'MISSING_CONNECTION',
          error: error.message,
          options: {
            hint: verifyScopeHint(selected.connection),
            next: ['hv_connections'],
          },
        };
      }
      return { success: false, code: 'PROVIDER_ERROR', error: error.message };
    }
    return {
      success: false,
      code: 'PROVIDER_ERROR',
      error: error instanceof Error ? error.message : 'Failed to read Testmail test inbox.',
    };
  }
}
