import { DATABASE_MOVE_FACTS, DATABASE_MOVE_PRIVILEGES } from './database-move-copy.js';
import { POSTGRES_TRANSFER_MANIFEST_SQL, type TransferJob } from './migration-transfer-gcp.js';
import { POSTGRES_DATABASE_IDENTITY_SQL, parsePostgresDatabaseIdentity } from '../domain/services/postgres-database-identity.js';

export interface HostRestoreReview {
  source: { project: string; instance: string; createdAt: string; connection: string; major: number; databaseIdentity: string; secret: string; version: string };
  host: { environment: string; project: string; instance: string; createdAt: string; major: number };
  runtime: string;
}

export const hostRestoreAction = 'database-host:rehearse-restore';
export const hostRestoreOperation = 'gcpDatabaseHostRestoreRehearsal';

const localMajor = (major: number) => Number.isInteger(major) && major >= 15 && major <= 18;

// The only writable database URL is constructed from a newly initialized private socket.
// The raw dump, SQL diagnostics, role names, table names and row hashes stay in the job.
export function hostRestoreScript(): string {
  return String.raw`set -eu -o pipefail
umask 077
export PGTZ=UTC LC_ALL=C

result() { printf 'HV_TRANSFER_RESULT {"ok":false,"stage":"%s"}\n' "$1"; exit 0; }
work=$(mktemp -d)
mkdir "$work/socket"
trap '"$SERVER_BIN/pg_ctl" -D "$work/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

src() { PGOPTIONS="-c default_transaction_read_only=on -c search_path=pg_catalog" "$CLIENT_BIN/psql" -X -Atq -v ON_ERROR_STOP=1 "$SOURCE_DATABASE_URL" "$@" 2>/dev/null; }
actual=$(src -c "${POSTGRES_DATABASE_IDENTITY_SQL}") || result source
version="SELECT current_setting('server_version_num')::int / 10000"
[ "$actual" = "$EXPECTED_IDENTITY" ] && [ "$(src -c "$version")" = "$SOURCE_MAJOR" ] || result source
size=$(src -c "SELECT pg_database_size(current_database())") && [[ "$size" =~ ^[0-9]+$ ]] && (( size <= 268435456 )) || result size

"$SERVER_BIN/initdb" --no-locale -E UTF8 -U scratch_admin -D "$work/db" >/dev/null 2>&1 || result scratch
env -u SOURCE_DATABASE_URL "$SERVER_BIN/pg_ctl" -D "$work/db" -o "-k $work/socket -h ''" -l "$work/server.log" -w start >/dev/null 2>&1 || result scratch
admin() { "$SERVER_BIN/psql" -X -Atq -v ON_ERROR_STOP=1 -h "$work/socket" -U scratch_admin -d postgres "$@" 2>/dev/null; }
[ "$(admin -c "$version")" = "$TARGET_MAJOR" ] || result scratch
admin -c "CREATE ROLE restore_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION" || result scratch
admin -c "CREATE DATABASE restored OWNER restore_owner TEMPLATE template0" || result scratch
dst() { "$CLIENT_BIN/psql" -X -Atq -v ON_ERROR_STOP=1 -h "$work/socket" -U restore_owner -d restored "$@" 2>/dev/null; }
inventory() { "$1" > "$2" <<'HV_INVENTORY'
SELECT manifest::jsonb - 'version' FROM (${POSTGRES_TRANSFER_MANIFEST_SQL}) AS inventory(manifest);
HV_INVENTORY
}

inventory src "$work/source" && [ -s "$work/source" ] || result inventory
PGOPTIONS="-c default_transaction_read_only=on" "$CLIENT_BIN/pg_dump" --format=custom --quote-all-identifiers -f "$work/archive" "$SOURCE_DATABASE_URL" 2>/dev/null || result dump
# Older servers lack PostgreSQL 17's transaction_timeout. Omit only the generated
# session default before set_config. Preserve application SQL and COPY data verbatim.
filter_prologue() { awk -v target="$TARGET_MAJOR" '
  BEGIN { header=1 }
  header && /^SELECT pg_catalog[.]set_config[(]/ { header=0 }
  header && target+0<17 && $0=="SET transaction_timeout = 0;" { next }
  { print }
  END { if (header) exit 1 }
'; }
"$CLIENT_BIN/pg_restore" --no-owner --no-privileges -f - "$work/archive" 2>/dev/null | filter_prologue | dst --single-transaction -f - >/dev/null || result restore
inventory dst "$work/target" && inventory src "$work/after" || result inventory
cmp -s "$work/source" "$work/after" || result changed
cmp -s "$work/source" "$work/target" || result data

facts=$(src <<'HV_FACTS'
${DATABASE_MOVE_FACTS}
HV_FACTS
) || result grants
src > "$work/privileges" <<'HV_PRIVILEGES' || result grants
${DATABASE_MOVE_PRIVILEGES}
HV_PRIVILEGES
[ "$facts" = "0|0|0|0|0|0" ] && [ ! -s "$work/privileges" ] || result grants
printf 'HV_TRANSFER_RESULT {"ok":true,"stage":"restored"}\n'`;
}

export function hostRestoreJob(review: HostRestoreReview): TransferJob {
  const { source, host } = review;
  if (!localMajor(source.major) || !localMajor(host.major) || !parsePostgresDatabaseIdentity(source.databaseIdentity)) throw new Error('Unsupported restore rehearsal target.');
  const client = '/usr/lib/postgresql/' + source.major + '/bin', server = '/usr/lib/postgresql/' + host.major + '/bin';
  return {
    purpose: 'database', image: 'postgres:' + host.major + '-bookworm', cloudSqlConnectionName: source.connection, timeoutSeconds: 1800,
    sourceSecrets: {}, secretRefs: { SOURCE_DATABASE_URL: { secretId: source.secret, version: source.version } },
    env: { SOURCE_MAJOR: String(source.major), TARGET_MAJOR: String(host.major), EXPECTED_IDENTITY: source.databaseIdentity, CLIENT_BIN: client, SERVER_BIN: server },
    script: [
      'set -eu',
      // The official image configures the signed PostgreSQL package repository. Install a client only;
      // the server in the image is the selected host major. No customer machine installs tools.
      'if [ ! -x "$CLIENT_BIN/pg_dump" ]; then',
      '  if ! (unset SOURCE_DATABASE_URL; export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get -y --no-install-recommends install "postgresql-client-$SOURCE_MAJOR") >/dev/null 2>&1; then',
      '    printf \'HV_TRANSFER_RESULT {"ok":false,"stage":"tools"}\\n\'; exit 0',
      '  fi',
      'fi',
      "exec gosu postgres /bin/bash <<'HV_REHEARSE'", hostRestoreScript(), 'HV_REHEARSE',
    ].join('\n'),
  };
}

const reasons: Record<string, string> = {
  source: 'The source identity or PostgreSQL major changed.',
  tools: 'The job could not install the matching PostgreSQL client from its signed package repository.',
  size: 'The source size is unknown or exceeds the 256 MiB rehearsal limit.',
  scratch: 'The disposable PostgreSQL server could not be started at the reviewed major version.',
  dump: 'PostgreSQL could not read a complete archive of the source.',
  restore: 'PostgreSQL rejected the restore into the disposable database.',
  inventory: 'The job could not read the table and row checksums.',
  changed: 'The source table checksums changed during the rehearsal. Retry at a quieter time.',
  data: 'Restored table names, counts or row checksums differ from the source.',
  grants: 'The restore and table checks passed. The source has privileges, ownership or database settings that require a separately verified mapping for the hosted tenant.',
};

export function rehearsalOutcome(result: unknown) {
  const stage = (result as { stage?: unknown } | null)?.stage;
  if ((result as { ok?: unknown } | null)?.ok === true && stage === 'restored') {
    return { success: true, message: 'The disposable restore completed and source and restored table checksums matched. The source still serves the application. A hosted cutover requires its own plan and permission checks.' };
  }
  const why = typeof stage === 'string' && Object.hasOwn(reasons, stage) ? reasons[stage] : 'The job did not report a verified restore.';
  return { success: false, status: 'blocked' as const, message: why + ' The source continues serving the application.' };
}
