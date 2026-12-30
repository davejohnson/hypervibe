import { randomUUID } from 'crypto';
import { getDb } from '../sqlite.adapter.js';
import { AuditRepository } from './audit.repository.js';
import type { CreateAuditEventInput } from '../../../domain/entities/audit.entity.js';
import {
  normalizeConnectionScope,
  type Connection,
  type CreateConnectionInput,
  type ConnectionStatus,
} from '../../../domain/entities/connection.entity.js';

export class ConnectionRepository {
  create(input: CreateConnectionInput): Connection {
    const db = getDb();
    const id = randomUUID();
    const now = new Date().toISOString();
    const scope = normalizeConnectionScope(input.scope);

    db.prepare(`
      INSERT INTO connections (id, provider, scope, credentials_encrypted, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.provider,
      scope,
      input.credentialsEncrypted,
      'pending',
      now,
      now
    );

    return this.findById(id)!;
  }

  findById(id: string): Connection | null {
    const db = getDb();
    const row = db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * Find a global (unscoped) connection for a provider.
   * This is the original behavior - returns the connection where scope is NULL.
   */
  findByProvider(provider: string): Connection | null {
    const db = getDb();
    const row = db.prepare(`
      SELECT *
      FROM connections
      WHERE provider = ?
        AND (scope IS NULL OR lower(trim(scope)) = 'global')
      ORDER BY CASE WHEN scope IS NULL THEN 0 ELSE 1 END, updated_at DESC
      LIMIT 1
    `).get(provider) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * Find a connection by provider and exact scope match.
   */
  findByProviderAndScope(provider: string, scope: string | null): Connection | null {
    const db = getDb();
    let row: Record<string, unknown> | undefined;
    const normalizedScope = normalizeConnectionScope(scope);

    if (normalizedScope === null) {
      return this.findByProvider(provider);
    } else {
      row = db.prepare('SELECT * FROM connections WHERE provider = ? AND scope = ?').get(provider, normalizedScope) as Record<string, unknown> | undefined;
    }

    return row ? this.mapRow(row) : null;
  }

  /**
   * Find all connections for a provider (all scopes).
   */
  findAllByProvider(provider: string): Connection[] {
    const db = getDb();
    const rows = db.prepare(`
      SELECT *
      FROM connections
      WHERE provider = ?
      ORDER BY
        CASE
          WHEN scope IS NULL THEN 0
          WHEN lower(trim(scope)) = 'global' THEN 1
          ELSE 2
        END,
        scope
    `).all(provider) as Record<string, unknown>[];
    return this.dedupeSemanticScopes(rows);
  }

  /**
   * Find the best matching connection for a provider and scope hint.
   * Priority:
   * 1. Exact match (scope = "davejohnson/hypervibe")
   * 2. Wildcard match (scope = "clientorg/*" matches "clientorg/repo")
   * 3. Global fallback (scope = NULL)
   */
  findBestMatch(provider: string, scopeHint?: string | null): Connection | null {
    const db = getDb();

    // If no scope hint, return global
    if (!scopeHint) {
      return this.findByProvider(provider);
    }

    // Try exact match first
    const exact = this.findByProviderAndScope(provider, scopeHint);
    if (exact) {
      return exact;
    }

    // Try wildcard match
    // Get all scoped connections for this provider and check for wildcard matches
    const rows = db.prepare(
      'SELECT * FROM connections WHERE provider = ? AND scope IS NOT NULL AND scope LIKE \'%/*\''
    ).all(provider) as Record<string, unknown>[];

    for (const row of rows) {
      const scope = row.scope as string;
      // scope is like "clientorg/*", check if scopeHint starts with "clientorg/"
      const prefix = scope.slice(0, -1); // Remove the "*" to get "clientorg/"
      if (scopeHint.startsWith(prefix)) {
        return this.mapRow(row);
      }
    }

    // Fall back to global
    return this.findByProvider(provider);
  }

  /**
   * Find the best verified matching connection for a provider and scope hint.
   * Same priority as findBestMatch, but skips pending/failed connections so a
   * stale scoped row does not shadow a usable global or wildcard connection.
   */
  findBestVerifiedMatch(provider: string, scopeHint?: string | null): Connection | null {
    const match = this.findPreferredMatch(provider, scopeHint);
    return match?.status === 'verified' ? match : null;
  }

  /** Prefer usable access, retaining a matching unverified row only for verification guidance. */
  findPreferredMatch(provider: string, scopeHint?: string | null): Connection | null {
    const exactOrBest = this.findBestMatch(provider, scopeHint);
    if (exactOrBest?.status === 'verified' || !scopeHint) {
      return exactOrBest;
    }

    const candidates = this.findAllByProvider(provider)
      .filter((connection) => connection.status === 'verified')
      .map((connection) => ({ connection, rank: this.scopeMatchRank(connection.scope, scopeHint) }))
      .filter((entry): entry is { connection: Connection; rank: number } => entry.rank !== null)
      .sort((a, b) => a.rank - b.rank);

    return candidates[0]?.connection ?? exactOrBest;
  }

  /**
   * Find the best matching connection using multiple scope hints.
   * Tries each hint in order, then falls back to global.
   */
  findBestMatchFromHints(provider: string, scopeHints?: string[]): Connection | null {
    if (!scopeHints || scopeHints.length === 0) {
      return this.findByProvider(provider);
    }

    const candidates = this.findAllByProvider(provider);
    for (const hint of scopeHints) {
      const scoped = candidates
        .map((connection) => ({
          connection,
          rank: this.scopeMatchRank(connection.scope, hint),
        }))
        .filter((entry): entry is { connection: Connection; rank: number } => (
          entry.rank !== null && entry.rank < 2
        ))
        .sort((a, b) => a.rank - b.rank);
      if (scoped[0]) return scoped[0].connection;
    }

    return this.findByProvider(provider);
  }

  /**
   * Find the best verified matching connection using multiple scope hints.
   */
  findBestVerifiedMatchFromHints(provider: string, scopeHints?: string[]): Connection | null {
    if (!scopeHints || scopeHints.length === 0) {
      return this.findBestVerifiedMatch(provider);
    }

    const candidates = this.findAllByProvider(provider)
      .filter((connection) => connection.status === 'verified');
    for (const hint of scopeHints) {
      const scoped = candidates
        .map((connection) => ({
          connection,
          rank: this.scopeMatchRank(connection.scope, hint),
        }))
        .filter((entry): entry is { connection: Connection; rank: number } => (
          entry.rank !== null && entry.rank < 2
        ))
        .sort((a, b) => a.rank - b.rank);
      if (scoped[0]) return scoped[0].connection;
    }

    const global = this.findByProvider(provider);
    return global?.status === 'verified' ? global : null;
  }

  findAll(): Connection[] {
    const db = getDb();
    const rows = db.prepare(`
      SELECT *
      FROM connections
      ORDER BY
        provider,
        CASE
          WHEN scope IS NULL THEN 0
          WHEN lower(trim(scope)) = 'global' THEN 1
          ELSE 2
        END,
        scope
    `).all() as Record<string, unknown>[];
    return this.dedupeSemanticScopes(rows);
  }

  moveScope(expected: Connection, scope: string): void {
    const update = getDb().prepare(`UPDATE connections SET scope = ?, updated_at = ?
      WHERE id = ? AND provider = ? AND scope = ? AND status = ? AND credentials_encrypted = ?`);
    if (update.run(scope, new Date().toISOString(), expected.id, expected.provider, expected.scope,
      expected.status, expected.credentialsEncrypted).changes !== 1) throw new Error('The reviewed connection changed.');
  }

  updateStatus(id: string, status: ConnectionStatus): Connection | null {
    const db = getDb();
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE connections
      SET status = ?, last_verified_at = ?, updated_at = ?
      WHERE id = ?
    `).run(status, status === 'verified' ? now : null, now, id);

    return this.findById(id);
  }

  updateCredentials(id: string, credentialsEncrypted: string): Connection | null {
    const db = getDb();
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE connections
      SET credentials_encrypted = ?, status = 'pending', updated_at = ?
      WHERE id = ?
    `).run(credentialsEncrypted, now, id);

    return this.findById(id);
  }

  /** Bound to the saved row and credential used for one adapter, including when scopes fall back. */
  onCredentialRejected(connection: Connection): () => boolean {
    return () => connection.status === 'verified' && this.recordVerificationIfUnchanged(connection, 'failed', connection.credentialsEncrypted, {
      action: 'connection.failed', resourceType: 'connection', resourceId: connection.id,
      details: { provider: connection.provider, scope: connection.scope, reason: 'provider-rejected-credential' },
    });
  }

  /** Apply the provider's result and audit only to the credential snapshot it checked. */
  recordVerificationIfUnchanged(expected: Connection, status: 'verified' | 'failed', credentialsEncrypted: string,
    audit?: CreateAuditEventInput): boolean {
    const db = getDb();
    return db.transaction(() => {
      const now = new Date().toISOString();
      const result = db.prepare(`UPDATE connections SET status = ?, credentials_encrypted = ?, last_verified_at = ?, updated_at = ?
        WHERE id = ? AND status = ? AND credentials_encrypted = ?`)
        .run(status, credentialsEncrypted, status === 'verified' ? now : null, now, expected.id, expected.status, expected.credentialsEncrypted);
      if (result.changes !== 1) return false;
      if (audit) new AuditRepository().create(audit);
      return true;
    }).immediate();
  }

  /** Store the grant issued for this exact start, or preserve a newer pairing. */
  savePendingPairing(expected: Connection | null, input: CreateConnectionInput): boolean {
    const db = getDb();
    return db.transaction(() => {
      const current = this.findByProviderAndScope(input.provider, normalizeConnectionScope(input.scope));
      if (!current && !expected) {
        this.create(input);
        return true;
      }
      if (!current || !expected || current.id !== expected.id || current.status === 'verified'
        || current.status !== expected.status || current.credentialsEncrypted !== expected.credentialsEncrypted) return false;
      this.updateCredentials(current.id, input.credentialsEncrypted);
      return true;
    }).immediate();
  }

  expirePendingPairing(expected: Connection): void {
    getDb().prepare(`UPDATE connections SET status = 'failed', updated_at = ?
      WHERE id = ? AND status = 'pending' AND credentials_encrypted = ?`)
      .run(new Date().toISOString(), expected.id, expected.credentialsEncrypted);
  }

  /** Commit one exchanged device grant without overwriting a newer pairing. */
  completePendingPairing(expected: Connection, encrypted: string): boolean {
    const now = new Date().toISOString();
    const update = getDb().prepare(`UPDATE connections SET credentials_encrypted = ?, status = 'verified',
      last_verified_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND credentials_encrypted = ?`);
    return update.run(encrypted, now, now, expected.id, expected.credentialsEncrypted).changes === 1;
  }

  /** Preserve a concurrently rotated primary and commit role provenance with its verified value. */
  updateVerifiedCredentialsIfUnchanged(expected: Connection, credentialsEncrypted: string, audit: CreateAuditEventInput,
    primaryVerified: boolean): Connection | null {
    const db = getDb();
    return db.transaction(() => {
      const current = this.findById(expected.id);
      if (!current || current.provider !== expected.provider || current.scope !== expected.scope
        || current.status !== 'verified' || current.credentialsEncrypted !== expected.credentialsEncrypted) return null;
      if (credentialsEncrypted === current.credentialsEncrypted) return current;
      const now = new Date().toISOString();
      const result = db.prepare(`UPDATE connections
        SET credentials_encrypted = ?, last_verified_at = CASE WHEN ? THEN ? ELSE last_verified_at END, updated_at = ?
        WHERE id = ? AND status = 'verified' AND credentials_encrypted = ?`)
        .run(credentialsEncrypted, Number(primaryVerified), now, now, expected.id, expected.credentialsEncrypted);
      if (result.changes !== 1) return null;
      new AuditRepository().create(audit);
      return this.findById(expected.id);
    }).immediate();
  }

  /**
   * Upsert a connection by provider and scope.
   * If a connection exists for this provider+scope, update credentials.
   * Otherwise, create a new connection.
   */
  upsert(input: CreateConnectionInput): Connection {
    const scope = normalizeConnectionScope(input.scope);
    const existing = this.findByProviderAndScope(input.provider, scope);
    if (existing) {
      return this.updateCredentials(existing.id, input.credentialsEncrypted)!;
    }
    return this.create(input);
  }

  /** Preserve a connection replaced while a provider operation was in flight. */
  upsertIfUnchanged(input: CreateConnectionInput, expected: Connection | null): Connection | null {
    return getDb().transaction(() => {
      const current = this.findByProviderAndScope(input.provider, normalizeConnectionScope(input.scope));
      if (current?.id !== expected?.id || current?.credentialsEncrypted !== expected?.credentialsEncrypted) return null;
      return this.upsert(input);
    }).immediate();
  }

  /**
   * Atomically persist credentials that have already passed live provider verification,
   * preserving any concurrent replacement or rotation that landed while verification was in flight.
   */
  upsertVerifiedIfUnchanged(
    input: CreateConnectionInput,
    expected: Connection | null,
    audit?: Omit<CreateAuditEventInput, 'resourceId'>
  ): Connection | null {
    const db = getDb();
    const normalizedScope = normalizeConnectionScope(input.scope);
    return db.transaction(() => {
      const current = this.findByProviderAndScope(input.provider, normalizedScope);
      if (
        current?.id !== expected?.id
        || current?.status !== expected?.status
        || current?.credentialsEncrypted !== expected?.credentialsEncrypted
      ) {
        return null;
      }
      const now = new Date().toISOString();
      let id: string;
      if (current) {
        id = current.id;
        db.prepare(`
          UPDATE connections
          SET credentials_encrypted = ?, status = 'verified', last_verified_at = ?, updated_at = ?
          WHERE id = ?
        `).run(input.credentialsEncrypted, now, now, id);
      } else {
        id = randomUUID();
        db.prepare(`
          INSERT INTO connections (
            id, provider, scope, credentials_encrypted, status,
            last_verified_at, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, 'verified', ?, ?, ?)
        `).run(id, input.provider, normalizedScope, input.credentialsEncrypted, now, now, now);
      }
      if (audit) {
        new AuditRepository().create({ ...audit, resourceId: id });
      }
      return this.findById(id)!;
    }).immediate();
  }

  /**
   * Atomically stores a batch whose credentials have already been verified
   * against every provider. This intentionally bypasses the ordinary pending
   * state only for the orchestration boundary that completed those probes.
   */
  upsertVerifiedBatch(inputs: readonly CreateConnectionInput[]): Connection[] {
    const db = getDb();
    const normalized = inputs.map((input) => ({
      ...input,
      scope: normalizeConnectionScope(input.scope),
    }));
    const identities = normalized.map((input) => `${input.provider}\u0000${input.scope ?? ''}`);
    if (new Set(identities).size !== identities.length) {
      throw new Error('Verified connection batch contains duplicate provider and scope identities.');
    }

    return db.transaction(() => {
      const now = new Date().toISOString();
      return normalized.map((input) => {
        const existing = this.findByProviderAndScope(input.provider, input.scope);
        if (existing) {
          db.prepare(`
            UPDATE connections
            SET credentials_encrypted = ?, status = 'verified', last_verified_at = ?, updated_at = ?
            WHERE id = ?
          `).run(input.credentialsEncrypted, now, now, existing.id);
          return this.findById(existing.id)!;
        }

        const id = randomUUID();
        db.prepare(`
          INSERT INTO connections (
            id, provider, scope, credentials_encrypted, status,
            last_verified_at, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, 'verified', ?, ?, ?)
        `).run(
          id,
          input.provider,
          input.scope,
          input.credentialsEncrypted,
          now,
          now,
          now
        );
        return this.findById(id)!;
      });
    }).immediate();
  }

  delete(id: string): boolean {
    const db = getDb();
    const result = db.prepare('DELETE FROM connections WHERE id = ?').run(id);
    return result.changes > 0;
  }

  /**
   * Delete a connection by provider and scope.
   */
  deleteByProviderAndScope(provider: string, scope: string | null): boolean {
    const db = getDb();
    let result;
    const normalizedScope = normalizeConnectionScope(scope);

    if (normalizedScope === null) {
      result = db.prepare(`
        DELETE FROM connections
        WHERE provider = ?
          AND (scope IS NULL OR lower(trim(scope)) = 'global')
      `).run(provider);
    } else {
      result = db.prepare('DELETE FROM connections WHERE provider = ? AND scope = ?').run(provider, normalizedScope);
    }

    return result.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): Connection {
    return {
      id: row.id as string,
      provider: row.provider as string,
      scope: normalizeConnectionScope(row.scope as string | null),
      credentialsEncrypted: row.credentials_encrypted as string,
      status: row.status as ConnectionStatus,
      lastVerifiedAt: row.last_verified_at ? new Date(row.last_verified_at as string) : null,
      createdAt: new Date(row.created_at as string),
      updatedAt: new Date(row.updated_at as string),
    };
  }

  private dedupeSemanticScopes(
    rows: Record<string, unknown>[]
  ): Connection[] {
    const byScope = new Map<string, Connection>();
    for (const row of rows) {
      const connection = this.mapRow(row);
      const key = `${connection.provider}\u0000${connection.scope ?? ''}`;
      if (!byScope.has(key)) {
        byScope.set(key, connection);
      }
    }
    return [...byScope.values()];
  }

  private scopeMatchRank(connectionScope: string | null, scopeHint: string): number | null {
    if (connectionScope === scopeHint) {
      return 0;
    }
    if (connectionScope?.endsWith('/*') && scopeHint.startsWith(connectionScope.slice(0, -1))) {
      return 1;
    }
    if (connectionScope === null) {
      return 2;
    }
    return null;
  }
}
