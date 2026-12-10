export const IMPERSONATION_DENIED_PREFIX = 'Your Google sign-in could not impersonate ';

export function isImpersonationDeniedError(message: string | undefined): boolean {
  return typeof message === 'string' && message.startsWith(IMPERSONATION_DENIED_PREFIX);
}

export interface GcpImpersonationCredential {
  type: 'service_account';
  project_id: string;
  client_email: string;
  auth_mode: 'impersonation';
  service_account_unique_id: string;
}

export function parseImpersonationCredential(value: unknown): GcpImpersonationCredential | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type !== 'service_account'
    || record.auth_mode !== 'impersonation'
    || record.private_key !== undefined
    || typeof record.project_id !== 'string'
    || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(record.project_id)
    || typeof record.client_email !== 'string'
    || !record.client_email.endsWith(`@${record.project_id}.iam.gserviceaccount.com`)
    || typeof record.service_account_unique_id !== 'string'
    || !/^[1-9][0-9]{5,29}$/.test(record.service_account_unique_id)) {
    return null;
  }
  return {
    type: 'service_account',
    project_id: record.project_id,
    client_email: record.client_email,
    auth_mode: 'impersonation',
    service_account_unique_id: record.service_account_unique_id,
  };
}
