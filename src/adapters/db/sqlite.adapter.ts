import Database from 'better-sqlite3';
import { validateMigrationIdentities, type AppliedMigration } from './historical-migrations.js';
import { getSecretStore } from '../secrets/secret-store.js';
import path from 'path';
import {
  ensurePrivateDirectory,
  getDataDir,
  hardenPrivateFile,
} from '../storage/paths.js';

export interface Migration {
  version: number;
  name: string;
  up: string;
  /** Optional JS data migration, run in the same transaction after `up`. */
  run?: (db: Database.Database) => void;
}

const applySerializationIndexes = {
  idx_runs_succeeded_apply_plan: `CREATE UNIQUE INDEX idx_runs_succeeded_apply_plan
    ON runs (
      CASE
        WHEN json_valid(plan) AND json_type(plan, '$.planRunId') = 'text'
          THEN json_extract(plan, '$.planRunId')
        ELSE NULL
      END
    )
    WHERE type = 'apply' AND status = 'succeeded'`,
  idx_runs_running_apply_environment: `CREATE UNIQUE INDEX idx_runs_running_apply_environment
    ON runs (environment_id)
    WHERE type = 'apply' AND status = 'running'`,
};

function validateApplySerializationIndexes(db: Database.Database, required: boolean): void {
  const normalize = (sql: string): string => sql.trim().replace(/\s+/g, ' ');
  for (const [name, expected] of Object.entries(applySerializationIndexes)) {
    const object = db.prepare('SELECT type, sql FROM sqlite_master WHERE name = ?').get(name) as
      { type: string; sql: string | null } | undefined;
    if ((!object && required) || (object && (object.type !== 'index' || !object.sql || normalize(object.sql) !== normalize(expected)))) {
      throw new Error(`Incompatible or missing apply serialization index ${name}. Preserve the database and inspect its schema before upgrading.`);
    }
  }
}

function installApplySerialization(db: Database.Database): void {
  validateApplySerializationIndexes(db, false);
  const duplicatePlan = db.prepare(`
    SELECT json_extract(plan, '$.planRunId') AS planRunId, COUNT(*) AS applyCount
    FROM runs
    WHERE type = 'apply'
      AND status = 'succeeded'
      AND json_valid(plan)
      AND json_type(plan, '$.planRunId') = 'text'
    GROUP BY json_extract(plan, '$.planRunId')
    HAVING COUNT(*) > 1
    LIMIT 1
  `).get() as { planRunId: string; applyCount: number } | undefined;
  if (duplicatePlan) {
    throw new Error(
      `Cannot install apply serialization: plan ${duplicatePlan.planRunId} has ${duplicatePlan.applyCount} successful apply runs. Inspect the conflicting run history before upgrading.`
    );
  }

  const duplicateEnvironment = db.prepare(`
    SELECT environment_id AS environmentId, COUNT(*) AS applyCount
    FROM runs
    WHERE type = 'apply' AND status = 'running'
    GROUP BY environment_id
    HAVING COUNT(*) > 1
    LIMIT 1
  `).get() as { environmentId: string; applyCount: number } | undefined;
  if (duplicateEnvironment) {
    throw new Error(
      `Cannot install apply serialization: environment ${duplicateEnvironment.environmentId} has ${duplicateEnvironment.applyCount} running apply records. Inspect the conflicting runs before upgrading.`
    );
  }

  for (const [name, sql] of Object.entries(applySerializationIndexes)) {
    if (!db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name)) db.exec(sql);
  }
}

const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up: `
      -- Projects table
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        default_platform TEXT NOT NULL DEFAULT 'unconfigured',
        policies TEXT DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Environments table
      CREATE TABLE IF NOT EXISTS environments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        platform_bindings TEXT DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(project_id, name)
      );

      -- Services table
      CREATE TABLE IF NOT EXISTS services (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        build_config TEXT DEFAULT '{}',
        env_var_spec TEXT DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(project_id, name)
      );

      -- Components table (postgres, etc.)
      CREATE TABLE IF NOT EXISTS components (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        bindings TEXT DEFAULT '{}',
        external_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(environment_id, type)
      );

      -- Connections table (provider credentials)
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        credentials_encrypted TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        last_verified_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(provider)
      );

      -- Runs table (deploy, migrate, rollback)
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        plan TEXT DEFAULT '{}',
        receipts TEXT DEFAULT '[]',
        error TEXT,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Audit events table (append-only log)
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL DEFAULT (datetime('now')),
        actor TEXT NOT NULL DEFAULT 'system',
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        details TEXT DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Migrations tracking table
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Indexes
      CREATE INDEX IF NOT EXISTS idx_environments_project ON environments(project_id);
      CREATE INDEX IF NOT EXISTS idx_services_project ON services(project_id);
      CREATE INDEX IF NOT EXISTS idx_components_environment ON components(environment_id);
      CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id);
      CREATE INDEX IF NOT EXISTS idx_runs_environment ON runs(environment_id);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
      CREATE INDEX IF NOT EXISTS idx_audit_events_resource ON audit_events(resource_type, resource_id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_timestamp ON audit_events(timestamp);
    `,
  },
  {
    version: 2,
    name: 'integration_keys',
    up: `
      -- Integration keys table (stored encrypted, grouped by provider and mode)
      CREATE TABLE IF NOT EXISTS integration_keys (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        mode TEXT NOT NULL,
        keys_encrypted TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(provider, mode)
      );

      CREATE INDEX IF NOT EXISTS idx_integration_keys_provider ON integration_keys(provider);
    `,
  },
  {
    version: 3,
    name: 'scoped_connections',
    up: `
      -- Add scope column to connections table for scoped tokens
      -- Scope allows fine-grained tokens for specific repos/domains with global fallback
      -- Examples: "davejohnson/hypervibe", "clientorg/*", "hypervibe.dev"

      -- Create new table with scope column and updated unique constraint
      CREATE TABLE IF NOT EXISTS connections_new (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        scope TEXT DEFAULT NULL,
        credentials_encrypted TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        last_verified_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(provider, scope)
      );

      -- Copy existing data (all existing connections become global with scope = NULL)
      INSERT INTO connections_new (id, provider, scope, credentials_encrypted, status, last_verified_at, created_at, updated_at)
      SELECT id, provider, NULL, credentials_encrypted, status, last_verified_at, created_at, updated_at
      FROM connections;

      -- Drop old table and rename new one
      DROP TABLE connections;
      ALTER TABLE connections_new RENAME TO connections;

      -- Create index for efficient scope lookups
      CREATE INDEX IF NOT EXISTS idx_connections_provider_scope ON connections(provider, scope);
    `,
  },
  {
    version: 4,
    name: 'project_git_remote',
    up: `
      ALTER TABLE projects ADD COLUMN git_remote_url TEXT;
    `,
  },
  {
    version: 5,
    name: 'secret_mappings',
    up: `
      -- Secret mappings: map env vars to secret manager references
      CREATE TABLE IF NOT EXISTS secret_mappings (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        env_var TEXT NOT NULL,
        secret_ref TEXT NOT NULL,
        environments TEXT DEFAULT '[]',
        service_name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(project_id, env_var, service_name)
      );

      CREATE INDEX IF NOT EXISTS idx_secret_mappings_project ON secret_mappings(project_id);
      CREATE INDEX IF NOT EXISTS idx_secret_mappings_secret_ref ON secret_mappings(secret_ref);

      -- Secret access audit log
      CREATE TABLE IF NOT EXISTS secret_access_log (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL DEFAULT (datetime('now')),
        action TEXT NOT NULL,
        provider TEXT NOT NULL,
        secret_path TEXT NOT NULL,
        project_id TEXT,
        environment_name TEXT,
        success INTEGER NOT NULL,
        error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_secret_access_log_timestamp ON secret_access_log(timestamp);
      CREATE INDEX IF NOT EXISTS idx_secret_access_log_project ON secret_access_log(project_id);
      CREATE INDEX IF NOT EXISTS idx_secret_access_log_path ON secret_access_log(secret_path);
    `,
  },
  {
    version: 6,
    name: 'approvals',
    up: `
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        environment_name TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | cancelled | consumed
        requested_by TEXT NOT NULL DEFAULT 'system',
        approved_by TEXT,
        rejected_by TEXT,
        reason TEXT,
        payload TEXT DEFAULT '{}',
        expires_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_project ON approvals(project_id);
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
      CREATE INDEX IF NOT EXISTS idx_approvals_env ON approvals(environment_name);
    `,
  },
  {
    version: 7,
    name: 'platform_bindings_v2',
    up: `
      -- Migrate environment platform bindings off legacy railway* keys.
      -- 1. Infer provider for rows that only carry legacy Railway bindings.
      UPDATE environments
      SET platform_bindings = json_set(platform_bindings, '$.provider', 'railway')
      WHERE json_extract(platform_bindings, '$.provider') IS NULL
        AND json_extract(platform_bindings, '$.railwayProjectId') IS NOT NULL;

      -- 2. Copy legacy keys to generic keys where the generic key is missing.
      UPDATE environments
      SET platform_bindings = json_set(platform_bindings, '$.projectId', json_extract(platform_bindings, '$.railwayProjectId'))
      WHERE json_extract(platform_bindings, '$.projectId') IS NULL
        AND json_extract(platform_bindings, '$.railwayProjectId') IS NOT NULL;

      UPDATE environments
      SET platform_bindings = json_set(platform_bindings, '$.environmentId', json_extract(platform_bindings, '$.railwayEnvironmentId'))
      WHERE json_extract(platform_bindings, '$.environmentId') IS NULL
        AND json_extract(platform_bindings, '$.railwayEnvironmentId') IS NOT NULL;

      -- 3. Drop the legacy keys everywhere.
      UPDATE environments
      SET platform_bindings = json_remove(platform_bindings, '$.railwayProjectId', '$.railwayEnvironmentId')
      WHERE json_extract(platform_bindings, '$.railwayProjectId') IS NOT NULL
         OR json_extract(platform_bindings, '$.railwayEnvironmentId') IS NOT NULL;
    `,
  },
  {
    version: 8,
    name: 'project_specs',
    up: `
      -- Desired-state spec documents, revisioned per project.
      -- Legacy policies.desiredState is lazily converted to revision 1 on
      -- first read (the converter needs JS, not SQL).
      CREATE TABLE IF NOT EXISTS project_specs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        document TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(project_id, revision)
      );

      CREATE INDEX IF NOT EXISTS idx_project_specs_project ON project_specs(project_id, revision DESC);
    `,
  },
  {
    version: 9,
    name: 'drop_approvals',
    up: `
      -- The approval workflow was removed: the agent could approve its own
      -- requests, so the human gate is MCP client tool-call approval plus
      -- explicit confirm flags.
      DROP TABLE IF EXISTS approvals;
    `,
  },
  {
    version: 10,
    name: 'encrypt_component_bindings',
    up: '-- Component bindings carry database credentials; encrypt existing plaintext rows (JS hook).',
    run: (db) => {
      const rows = db.prepare('SELECT id, bindings FROM components').all() as Array<{ id: string; bindings: string }>;
      for (const row of rows) {
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(row.bindings) as Record<string, unknown>;
        } catch {
          continue; // Unreadable legacy row; leave untouched.
        }
        if (parsed && typeof parsed.__encrypted === 'string') continue; // Already encrypted.
        const encrypted = JSON.stringify({ __encrypted: getSecretStore().encryptObject(parsed ?? {}) });
        db.prepare('UPDATE components SET bindings = ? WHERE id = ?').run(encrypted, row.id);
      }
    },
  },
  {
    version: 11,
    name: 'serialize_plan_applies',
    up: '-- Apply serialization indexes are installed after legacy-conflict checks.',
    run: installApplySerialization,
  },
  {
    // Both 11 and 12 were used by different released/development histories. This
    // monotonic bridge preserves their identities and additive objects unchanged.
    version: 13,
    name: 'reconcile_historical_apply_serialization',
    up: '-- Install the shared apply safety invariants after validating historical identities.',
    run: installApplySerialization,
  },
  {
    version: 14,
    name: 'record_spec_writer_identity',
    // Identity of the Hypervibe build that wrote each spec revision, so a
    // reader that cannot parse a newer revision reports an upgrade instead of
    // corruption. Existing revisions keep NULL (writer unknown). Additive and
    // idempotent: columns already present are left unchanged.
    up: '-- Add nullable project_specs writer identity columns (JS hook).',
    run: (db) => {
      const columns = new Set((db.prepare('PRAGMA table_info(project_specs)').all() as Array<{ name: string }>)
        .map((column) => column.name));
      for (const column of ['writer_version', 'writer_schema']) {
        if (!columns.has(column)) db.exec(`ALTER TABLE project_specs ADD COLUMN ${column} TEXT`);
      }
    },
  },
  {
    version: 15,
    name: 'record_portable_project_owners',
    up: `CREATE TABLE project_owner_journals (
      project_name TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, locator TEXT NOT NULL,
      revision TEXT, checkpoint_digest TEXT, pending_proof TEXT, status TEXT NOT NULL
    );
    CREATE TABLE owner_restore_reviews (id TEXT PRIMARY KEY, locator TEXT NOT NULL, revision TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE project_owner_derivations (project_id TEXT PRIMARY KEY, project_name TEXT NOT NULL UNIQUE, encrypted TEXT NOT NULL);
    CREATE TABLE restored_owner_plans (project_id TEXT NOT NULL, plan_id TEXT NOT NULL, PRIMARY KEY(project_id,plan_id))`,
  },
  {
    version: 16,
    name: 'record_binding_source_commits',
    up: `CREATE TABLE environment_binding_sources (
      environment_id TEXT PRIMARY KEY REFERENCES environments(id) ON DELETE CASCADE,
      source_commit TEXT NOT NULL
    );
    CREATE TRIGGER invalidate_binding_source AFTER UPDATE OF platform_bindings ON environments
      WHEN OLD.platform_bindings IS NOT NEW.platform_bindings
      BEGIN DELETE FROM environment_binding_sources WHERE environment_id = NEW.id; END;`,
  },
];

// Previously imported plan reviews were valid only on their originating installation.
// Retain their records and retire the local reservations for discontinued operations.
migrations.push({
  version: 17,
  name: 'retire_portable_workspace_runs',
  up: `UPDATE runs SET status = 'cancelled'
    WHERE type = 'plan' AND (
      (project_id, id) IN (SELECT project_id, plan_id FROM restored_owner_plans)
      -- A restore committed the imported runs before verifying them and recording their plan IDs.
      OR project_id IN (SELECT project_id FROM project_owner_journals WHERE status = 'restoring')
    );

    UPDATE runs AS a SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE a.type = 'apply' AND a.status = 'running' AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(a.plan) THEN a.plan END) AS link
      JOIN runs AS p ON p.id = link.value
      WHERE link.key = 'planRunId' AND link.type = 'text' AND p.type = 'plan'
        AND p.project_id = a.project_id AND p.environment_id = a.environment_id
        AND json_extract(CASE WHEN json_valid(p.plan) THEN p.plan END, '$.scope') IN ('owner-enroll', 'owner-vault')
    );`,
});

// One row per cloud account a person signed in to on this computer. Projects
// keep pointing at an account by identity; the credentials live only here.
migrations.push({
  version: 18,
  name: 'cloud_sign_ins',
  up: `CREATE TABLE cloud_sign_ins (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('cloudrun', 'aws', 'azure')),
      identity_hash TEXT NOT NULL,
      session_encrypted TEXT,
      status TEXT NOT NULL CHECK (status IN ('active', 'needs_person')),
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (provider, identity_hash),
      CHECK ((status = 'active') = (session_encrypted IS NOT NULL))
    );`,
});

// One renewal reaches the cloud at a time: a renewal credential may work only once.
migrations.push({
  version: 19,
  name: 'cloud_sign_in_renewal_claim',
  up: 'ALTER TABLE cloud_sign_ins ADD COLUMN renewal_claimed_at TEXT;',
});

export class SqliteAdapter {
  private db: Database.Database;
  private dbPath: string;
  private static instance: SqliteAdapter | null = null;

  private constructor(dbPath?: string) {
    const usesDefaultDataDir = dbPath === undefined;
    const dataDir = usesDefaultDataDir
      ? getDataDir()
      : path.dirname(dbPath);
    const finalPath = dbPath ?? path.join(dataDir, 'hypervibe.db');
    this.dbPath = finalPath;
    ensurePrivateDirectory(dataDir, {
      hardenExisting: usesDefaultDataDir,
    });
    hardenPrivateFile(finalPath);
    this.db = new Database(finalPath);
    this.hardenDatabaseFiles();
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.hardenDatabaseFiles();
  }

  static currentDatabase(): Database.Database | undefined {
    return SqliteAdapter.instance?.db;
  }

  static getInstance(dbPath?: string): SqliteAdapter {
    if (!SqliteAdapter.instance) {
      SqliteAdapter.instance = new SqliteAdapter(dbPath);
    }
    return SqliteAdapter.instance;
  }

  static resetInstance(): void {
    if (SqliteAdapter.instance) {
      SqliteAdapter.instance.close();
      SqliteAdapter.instance = null;
    }
  }

  getDb(): Database.Database {
    return this.db;
  }

  private hardenDatabaseFiles(): void {
    hardenPrivateFile(this.dbPath);
    hardenPrivateFile(`${this.dbPath}-wal`);
    hardenPrivateFile(`${this.dbPath}-shm`);
  }

  private ensureMigrationsTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  migrate(): Migration[] {
    try {
      this.ensureMigrationsTable();

      const applied = this.db.prepare('SELECT version, name FROM schema_migrations').all() as AppliedMigration[];
      const appliedVersions = new Set(applied.map((row) => row.version));

      const supportedVersion = Math.max(...migrations.map((migration) => migration.version));
      const newestAppliedVersion = Math.max(0, ...appliedVersions);
      if (newestAppliedVersion > supportedVersion) {
        throw new Error(
          `Local state uses schema ${newestAppliedVersion}, but this Hypervibe runtime supports schema ${supportedVersion}. `
          + 'Update Hypervibe before opening this state; do not delete the database or migration history.'
        );
      }

      validateMigrationIdentities(this.db, applied, migrations);
      validateApplySerializationIndexes(this.db, appliedVersions.has(13));

      const appliedNow: Migration[] = [];
      for (const migration of migrations) {
        if (!appliedVersions.has(migration.version)) {
          this.db.transaction(() => {
            this.db.exec(migration.up);
            migration.run?.(this.db);
            this.db
              .prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)')
              .run(migration.version, migration.name);
          })();
          appliedNow.push(migration);
          console.error(`Applied migration ${migration.version}: ${migration.name}`);
        }
      }
      return appliedNow;
    } finally {
      this.hardenDatabaseFiles();
    }
  }

  close(): void {
    try {
      this.db.close();
    } finally {
      this.hardenDatabaseFiles();
    }
  }
}

export function getDb(): Database.Database {
  return SqliteAdapter.getInstance().getDb();
}

export function initializeDatabase(dbPath?: string): SqliteAdapter {
  const adapter = SqliteAdapter.getInstance(dbPath);
  adapter.migrate();
  return adapter;
}
