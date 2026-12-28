# Google Cloud architecture reference

Use this sheet when designing or evolving an app on Google Cloud
(`hosting.provider: "cloudrun"`).

## Private browser previews

For an existing private web service in an organization-owned project, direct
[Google sign-in on Cloud Run](https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run)
keeps the service address. Use `public: false` with `gcpIap: true` only after
the project setup review. A separate access review grants the selected
Google user permission to open that service. Keep the app's own authorization.
Review service-to-service callers first because IAP changes caller identity.
This path has offline provider validation only.

For [programmatic access](https://docs.cloud.google.com/iap/docs/authentication-howto),
`gcpIapClients` pairs one project-local Desktop OAuth client ID with a
same-environment worker pool. The browser review accepts the client for this
service and grants the project's runtime account a
[path condition](https://docs.cloud.google.com/iap/docs/cloud-iap-context-aware-access-howto)
for its health check. The condition does not restrict the query string.
Require a simple, safe endpoint. The client ID alone does not establish
the application type or ownership. Confirm both before approval. Revoke this
pair before removing the worker or site. Existing unrelated service settings
block the change because removal resets the service's sign-in settings.

## Cost baseline and compute shapes (`us-central1` reference)

Google Cloud offers the lowest zero-traffic floor for quiet apps because both
web services and queue-triggered workers scale to zero.

| Component | Spec configuration | Google Cloud resources | Idle fixed cost / notes |
| --- | --- | --- | --- |
| **Web (default)** | `workloadKind: "web"`, `alwaysOn: false` | Cloud Run Service (`min_instance_count: 0`) | `$0` fixed compute while idle; billed per request/active second. Cold start on wake. |
| **Web (always-on)** | `alwaysOn: true` | Cloud Run Service (`min_instance_count: 1`) | Keeps 1 warm instance billed continuously; use on prod only when cold starts hurt UX. |
| **Worker (recommended)** | `workloadKind: "worker"`, `mode: "on-demand"` | Private internal Cloud Run Service (`INGRESS_TRAFFIC_INTERNAL_ONLY`, 0–1 instances, `timeout: 600s`) + Cloud Tasks wake queue (`POST /_hypervibe/drain` with OIDC) + 5-min Cloud Scheduler fallback (created paused, resumed on first release) | `$0` fixed compute floor. ~1–2s doorbell wake, up to 5 min fallback. Task delivery, scheduling and brief checks can add usage charges. |
| **Worker (legacy SQL poll)** | `onDemand.pendingWorkQuery` | Cloud Run Worker Pool (`manual_instance_count: 0`) + Cloud Workflows + 1-min Cloud Scheduler + Cloud SQL Data API | Allow a few dollars per month for checks, plus active compute. Up to ~1 min wake. |
| **Worker (continuous)** | `mode: "continuous"` (or omitted `mode` without `onDemand`) | Cloud Run Worker Pool | Allow roughly $30/month per default instance (1 vCPU, 512 MiB). Show the plan’s total for all instances before choosing continuous operation. |
| **Scheduled job** | `workloadKind: "cron"` | Cloud Run Job + Cloud Scheduler | `$0` while idle; billed per run. Avoid `* * * * *` cold boots when an on-demand worker drain is cheaper. |

## Databases (Cloud SQL for PostgreSQL)

- **Versions:** Hypervibe sets no default PostgreSQL version. For a new DB,
  find Google's current version marked "default" on
  [Cloud SQL PostgreSQL versions](https://cloud.google.com/sql/docs/postgres/db-versions)
  and save it in `database.version`. Additional environments follow the app's
  existing recorded version.
- **Shared app server (`database.placement: "app"` — opt-in economical shared server):**
  One micro Cloud SQL server shared across the app's environments, with an
  isolated database and login per environment.
  - **Connection cap:** Defaults to 5 connections per environment, configurable
    up to 20 total across all environments on the micro server via
    `database.connections` (live-updated without restarting the app). Raise
    this early for apps with web + worker/cron.
  - **Shared major upgrades:** Bumping `database.version` upgrades the whole
    server in place (~45–60 min downtime across all environments on it,
    irreversible).
  - **Current limits on `placement: "app"`:** Refuses `onDemand.pendingWorkQuery`,
    `dataMigration`, migration *from* it, direct SQL queries, `database.size`,
    and `deletionProtection: true`. Queue-triggered `mode: "on-demand"` workers
    *do* work with it.
  - **Teardown reminder:** Deleting the last environment leaves the shared
    server running and billed until removed explicitly with
    `hv_plan scope="shared-database" intent="remove"` (two confirmed rounds).
- **Dedicated server (`database.placement: "dedicated"` — `hv_spec` default for new Cloud SQL):**
  Standalone Cloud SQL micro instance (~$9–12/mo), `deletionProtection: true`,
  `appAccess: "database-only"` (no server admin rights for app logins), 14 daily
  backups + 7-day PITR by default. Keep or choose this at creation time when
  production (or a live client handoff) needs strict isolation, deletion
  protection, compliance, >20 connections, independent major upgrades, or
  direct query/restore-copy/`dataMigration` features.
- **No in-place placement switch:** Changing between `placement: "app"`,
  `dedicated`, and `database.hostEnvironment` is not supported in place on an
  existing Cloud SQL DB—choose carefully at creation or plan a fresh environment.

## Storage, caching, domains, and security

- **Object storage (`gcs`):** 30-day object versioning and signed browser
  uploads by default. Set `autoTiering: true` on write-once/rarely-read buckets
  (Cloud Storage Autoclass, coldest class Nearline, instant reads, small
  management fee; reviewed separately). Enable `automatedBackups: true` for
  daily archive copies to a separate bucket.
- **Redis (`memorystore`):** Supported on GCP only. Stay Postgres-first until
  metrics justify it. No default version—save the newest stable version from
  [Memorystore supported versions](https://cloud.google.com/memorystore/docs/redis/supported-versions)
  in `cache.version`.
- **Domains & HTTPS:** Primary + per-service additional hostnames (`domain`,
  `domains`). Supports Cloudflare, Cloud DNS, Route 53, or Azure DNS. For
  zero-downtime HTTPS migration of a live domain, see
  [migrations.md](migrations.md#4-plan-https-certificate-continuity-before-moving-dns).
  Reviewed Cloudflare domain purchase is available on GCP.
- **Release migrations & CI:** GitHub OIDC deploy-on-push and `releaseCommand`
  schema migrations are supported. Guided Railway migration (`hv_migrate`) is
  available on GCP.
- **Secrets & access boundaries:**
  - Queue-triggered `mode: "on-demand"` workers need the least-privilege
    `workerAccess="queue"` add-on (`cloudtasks.googleapis.com` +
    `roles/cloudtasks.queueAdmin`); legacy SQL-polling uses
    `workerAccess="lifecycle"`.
  - Per-service secret scoping (`secrets.<KEY>.services`) isolates secrets by
    service account (requires one admin setup step before planning, and a
    second after apply for pre-existing secrets; refused for legacy SQL-polling
    workers and `gcpRuntimeSecretGrants`).
  - `managementState: "project"` stores OpenTofu state in Cloud Storage for
    teammates. Without a Google Cloud Organization, app identities cannot be
    blocked from the state bucket via org deny policies.

## Limits and verification status

- **Worker timeouts:** 10-minute (`600s`) outer request timeout on the internal
  Cloud Run worker service; keep `/_hypervibe/drain` slices ≤ 3 minutes for
  cross-cloud portability and clean checkpoints. Cloud Tasks is at-least-once,
  so rely on Postgres claim ownership (`attempt_id` + stale-job recovery).
- **Live evidence boundaries:** Core Cloud Run web, Cloud SQL (including
  standalone backups and one live `placement: "app"` lifecycle + version
  upgrade), GCS, and one trial Railway copy have live runs. Queue-triggered
  `mode: "on-demand"` workers passed a disposable live GCP run on 2026-12-08
  (`us-central1`, `60ed7ddf`) covering `workerAccess="queue"` setup, private
  Cloud Run service + Cloud Tasks wake queue + paused fallback creation, release
  resuming the 5-minute fallback schedule, end-to-end wake-to-drain job
  completion, noop plan, closed database, and verified teardown (including Cloud
  Tasks queue absence); the later update/rollback tail and Billforge staging
  cutover remain pending. Redis, `autoTiering`, per-service secret scoping,
  spend alerts/budgets, and full Railway production cutover/large data are
  offline-verified and pending live proof—state limits honestly before relying
  on them.
