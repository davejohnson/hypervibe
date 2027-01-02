import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import type { ReportCloudAccount, ReportCloudTarget } from '../../domain/plan/plan-report.js';
import type { LoginProvider } from '../../lib/operator-login.js';
import {
  cloudSignInIdentityHash,
  formatAwsAccountName,
  savedCloudAccountName,
  savedSessionMatchesIdentity,
} from '../db/repositories/cloud-sign-in.repository.js';
import { decryptStoredObject } from '../secrets/secret-store.js';
import { regularReviewDatabase } from './review-authorization.js';

const preferenceSchema = z.object({
  projectId: z.string(),
  provider: z.string(),
  identity: z.string().min(1),
  account: z.string().min(1).optional(),
});

const awsPrincipalArnPattern = /^arn:aws[^:]*:(iam|sts)::(\d{12}):(.+)$/;

const sessionUsabilitySchema = z.object({
  expiresAt: z.string().optional(),
  refreshToken: z.string().min(1).optional(),
  renewal: z.object({ refreshToken: z.string().min(1) }).optional(),
  identityArn: z.string().regex(awsPrincipalArnPattern).optional(),
  accountId: z.string().regex(/^\d{12}$/).optional(),
});

function loginProviderFor(provider: ReportCloudTarget['provider']): LoginProvider {
  return provider === 'gcp' ? 'cloudrun' : provider;
}

function parseProjectPolicies(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** An active saved session is usable if it is either not expired yet or carries a renewal credential. */
function isUsableSavedSession(provider: LoginProvider, session: unknown): boolean {
  const parsed = sessionUsabilitySchema.safeParse(session);
  if (!parsed.success) return false;
  const renewable = provider === 'aws' ? Boolean(parsed.data.renewal?.refreshToken) : Boolean(parsed.data.refreshToken);
  if (renewable) return true;
  if (!parsed.data.expiresAt) return false;
  const expiresAt = Date.parse(parsed.data.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

function readFromDb(
  db: Database.Database,
  projectId: string,
  target: ReportCloudTarget,
  decrypt: (encrypted: string) => unknown | undefined,
): ReportCloudAccount | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get()) return undefined;
  const project = db.prepare('SELECT policies FROM projects WHERE id = ?').get(projectId) as { policies?: unknown } | undefined;
  if (!project || project.policies === null || project.policies === undefined) return undefined;
  const unreadable: ReportCloudAccount = { status: 'unknown', reason: 'Could not read the saved account choice for this project.' };
  const policies = parseProjectPolicies(project.policies);
  // Fail closed when projects.policies is corrupt so ambient machine credentials are never substituted.
  if (!policies) return unreadable;
  const loginProvider = loginProviderFor(target.provider);
  const saved = policies['localLogin.' + loginProvider];
  if (saved === undefined) return undefined;
  if (typeof saved !== 'string') return unreadable;
  const decrypted = decrypt(saved);
  const parsed = preferenceSchema.safeParse(decrypted);
  if (!parsed.success || parsed.data.projectId !== projectId || parsed.data.provider !== loginProvider) return unreadable;

  const fallbackLabel = parsed.data.account
    ?? (loginProvider === 'aws' && awsPrincipalArnPattern.test(parsed.data.identity) ? formatAwsAccountName(parsed.data.identity) : undefined);
  const hasSignIns = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cloud_sign_ins'").get();
  if (hasSignIns) {
    const row = db.prepare('SELECT status, session_encrypted FROM cloud_sign_ins WHERE provider = ? AND identity_hash = ?')
      .get(loginProvider, cloudSignInIdentityHash(loginProvider, parsed.data.identity)) as { status?: unknown; session_encrypted?: unknown } | undefined;
    if (row?.status === 'active' && typeof row.session_encrypted === 'string') {
      const session = decrypt(row.session_encrypted);
      if (savedSessionMatchesIdentity(loginProvider, parsed.data.identity, session) && isUsableSavedSession(loginProvider, session)) {
        if (target.provider === 'aws') {
          const aws = sessionUsabilitySchema.safeParse(session);
          const match = aws.success && aws.data.identityArn ? awsPrincipalArnPattern.exec(aws.data.identityArn) : null;
          if (match) {
            const arnAccount = match[2]!;
            const principal = match[3]!;
            const reachesTarget = arnAccount === target.accountId;
            const user = reachesTarget ? principal : `${principal} · ${arnAccount}`;
            return { status: 'signed_in', user, reachesTarget };
          }
        }
        const user = savedCloudAccountName(loginProvider, session);
        if (user) return { status: 'signed_in', user };
      }
    }
  }
  return { status: 'not_signed_in', ...(fallbackLabel ? { account: fallbackLabel } : {}) };
}

/**
 * Read-only lookup of a project's chosen cloud login from hypervibe.db.
 * Returns undefined only when the project has not chosen an account, so callers
 * know when falling back to ambient machine credentials is permitted.
 */
export function readProjectCloudAccount(
  dataDir: string,
  projectId: string,
  target: ReportCloudTarget,
  options: { db?: Database.Database; decrypt?: (encrypted: string) => unknown | undefined } = {},
): ReportCloudAccount | undefined {
  const decrypt = options.decrypt ?? ((encrypted: string) => decryptStoredObject(dataDir, encrypted));
  if (options.db) return readFromDb(options.db, projectId, target, decrypt);
  if (!fs.lstatSync(dataDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const file = path.join(dataDir, 'hypervibe.db');
  if (!regularReviewDatabase(file)) return undefined;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return readFromDb(db, projectId, target, decrypt);
  } finally {
    db.close();
  }
}

/**
 * Fail-closed wrapper for review pages and saved reports: a locked, corrupt or
 * non-regular database never breaks rendering or approval of an existing plan.
 */
export function safeProjectCloudAccount(
  dataDir: string,
  projectId: string,
  target: ReportCloudTarget,
  options: { db?: Database.Database } = {},
): ReportCloudAccount | undefined {
  try {
    return readProjectCloudAccount(dataDir, projectId, target, options);
  } catch {
    return { status: 'unknown', reason: 'Could not read the saved account choice for this project.' };
  }
}
