import {
  normalizeTestmailNamespace,
  TestmailAdapter,
  TestmailApiError,
  TestmailCredentialsSchema,
  type TestmailReadResult,
} from '../adapters/providers/testmail/testmail.adapter.js';
import type { Connection } from '../domain/entities/connection.entity.js';
import { SpecStore } from '../domain/spec/spec.store.js';
import type { CommandContext } from './context.js';
import { connectionSetupOptions, connectionVerificationMessage } from '../domain/services/connection-guidance.js';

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

function decryptTestmailCredentials(ctx: CommandContext, connection: Connection) {
  try {
    const raw = ctx.secretStore.decryptObject(connection.credentialsEncrypted);
    const parsed = TestmailCredentialsSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function connectionNamespace(connection: Connection, creds: { namespace?: string } | null): string | undefined {
  return normalizeTestmailNamespace(creds?.namespace) ?? normalizeTestmailNamespace(connection.scope);
}

export async function readTestInboxEmails(
  ctx: CommandContext,
  params: ReadTestInboxParams
): Promise<ReadTestInboxOutcome> {
  const project = params.project
    ? ctx.resolveProjectOrThrow({ project: params.project, readOnly: true })
    : ctx.resolveProject({ readOnly: true });

  const requestedEnv = params.env?.trim() || undefined;
  if (requestedEnv) {
    if (!project) {
      return {
        success: false,
        code: 'VALIDATION',
        error: 'Pass project alongside env, or omit env to inspect the connected test inbox directly.',
      };
    }
    const spec = new SpecStore().inspect(project);
    const envSpec = spec?.environments[requestedEnv];
    if (envSpec?.production) {
      return {
        success: false,
        code: 'VALIDATION',
        error: `Test inboxes are for non-production testing only; "${requestedEnv}" is marked production: true. Choose a staging/preview environment or omit env for local testing.`,
      };
    }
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

  const requestedNamespace = params.namespace?.trim()
    ? normalizeTestmailNamespace(params.namespace)
    : undefined;
  if (params.namespace?.trim() && !requestedNamespace) {
    return {
      success: false,
      code: 'VALIDATION',
      error: 'namespace must be 1-32 lowercase letters, digits, or dashes (for example "abc12").',
    };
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
    const creds = decryptTestmailCredentials(ctx, connection);
    return { connection, creds, namespace: connectionNamespace(connection, creds) };
  });

  let selected: (typeof resolved)[number] | undefined;
  if (requestedNamespace) {
    selected = resolved.find((entry) => entry.namespace === requestedNamespace);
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

  if (!selected || !selected.creds || !selected.namespace) {
    return {
      success: false,
      code: 'MISSING_CONNECTION',
      error: 'The saved Testmail.app connection is missing a valid API key or namespace.',
      options: connectionSetupOptions('testmail', {
        ...(project?.name ? { project: project.name } : {}),
        ...(requestedNamespace ? { scope: requestedNamespace } : {}),
      }),
    };
  }

  if (selected.connection.status !== 'verified') {
    return {
      success: false,
      code: 'MISSING_CONNECTION',
      error: connectionVerificationMessage(selected.connection),
      options: {
        next: ['hv_connections'],
        hint: `Verify the existing connection with hv_connections provider="testmail" action="verify"${selected.connection.scope ? ` scope="${selected.connection.scope}"` : ''}.`,
      },
    };
  }

  const adapter = new TestmailAdapter(params.fetchImpl);
  adapter.connect({ apiKey: selected.creds.apiKey, namespace: selected.namespace });

  try {
    const result = await adapter.readEmails({
      namespace: selected.namespace,
      ...(params.tag ? { tag: params.tag } : {}),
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
            hint: `Verify the saved Testmail connection with hv_connections provider="testmail" action="verify" scope="${selected.namespace}".`,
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
