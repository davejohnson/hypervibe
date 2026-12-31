# What Hypervibe supports today

This is the one statement of scope. It records what the planner admits for each
destination, taken from the engine admission checks in
`src/domain/services/infrastructure-engine-selection.ts`,
`src/application/infrastructure-engine-aws.ts` and
`src/application/infrastructure-engine-azure.ts`. Admission is not live proof:
recorded live evidence is in the [GCP](../opentofu-engine.md),
[AWS](../opentofu-engine-aws.md) and [Azure](../opentofu-engine-azure.md) engine
notes. The [user journey](user-journey.md) is the target; this page is the present.

Update this page in the same change that adds, removes or newly blocks a capability.

## Product scope

Hypervibe takes an app from prompt to a running website and mobile app on Google
Cloud, AWS or Azure through the managed OpenTofu engine, and then operates it:
runtime secrets, backups and tested restores, CI, promotion and
rollback, native DNS (Cloud DNS, Route 53, Azure DNS), and common outside
services (GitHub built in; Cloudflare, SendGrid, Stripe, and App Store
Connect via opt-in plugins `@hypervibe/plugin-cloudflare`,
`@hypervibe/plugin-sendgrid`, `@hypervibe/plugin-stripe`, and
`@hypervibe/plugin-appstoreconnect`).

SendGrid Email Logs has a dated read-only receipt for one account search and
one exact-message timeline. Environment attribution and other account scopes
remain unverified. The domain, sender and webhook operations have separate
entries in `hv_inspect({})`; none has a live mutation receipt in this matrix.
[Read the bounded October 15 receipt](../../test/provider-contracts/sendgrid-email-logs.md#bounded-live-evidence).

Railway is frozen. It keeps working for existing apps and receives no new
capabilities. Nothing new may depend on it, and it is not listed below.

Out of scope and removed: GitHub Pages, the Cloudflare load balancer. Filesystem
volumes exist only on Railway and are not offered on the cloud engines.

## Capabilities by destination

`yes` means the planner admits it. `blocked` means the planner refuses it with an
explicit message. Capabilities no engine builds yet are refused by one shared list,
`commonEngineProblems`, so a new engine cannot silently drop them.

The teammate workflow has been rehearsed with two local installations and
validated against the three providers’ schemas. Two-person access and resource
removal in a live cloud account remain unverified. A Google project without
an organization is set up without the deny policy that keeps the app’s own
identities out of the state bucket; this path has fake-store tests only and
its first live setup (2026-12-03, #1090) has not yet been finished.
[Infrastructure management from a clone](../opentofu-engine.md#infrastructure-management-from-a-clone)

A new Cloud Run environment can share the app's Google project with a separate
runtime account and its own secret, bucket and queue grants. GitHub releases for
that environment use a separate deploy account, workload permissions and image
repository. Existing deployments keep their project and accounts. If multiple
new environments share a project and none is clearly primary, each gets its
own runtime account regardless of the order in the spec. The shared project
release path has been exercised offline. Removing the environment removes its
workload permissions. Its image repository stays with the Google project for
release history.

| Capability | GCP | AWS | Azure |
| --- | --- | --- | --- |
| Manage existing infrastructure from a teammate’s clone | Project state in Cloud Storage, personal Google sign-in; without an organization the app’s own identities are not kept out of the state bucket | Project state in S3, personal AWS sign-in | Project state in Blob Storage, individually issued Azure credentials |
| Record of an address moved from another host, from a teammate’s clone | Shared in the project state bucket; fake-store tests only, not yet run against live Cloud Storage or Cloudflare | kept on one computer | kept on one computer |
| Web services | yes | yes: always-on containers with an HTTPS address; built 2026-11-17, not yet run live | yes |
| [Private browser preview](../../skills/hypervibe/references/onboarding-and-connections.md#private-google-cloud-browser-access) | Direct IAP on one existing private Cloud Run service in an organization, one signed-in user. Offline provider validation only. | unavailable | unavailable |
| Background workers, on-demand workers (`onDemand.pendingWorkQuery`) | yes | yes | yes |
| Worker mode (`mode: "continuous"` / queue-triggered `mode: "on-demand"`) | `continuous`: yes; queue-triggered `on-demand` (private internal Cloud Run service + Cloud Tasks wake queue + 5-minute Cloud Scheduler fallback): yes (live create, `workerAccess="queue"` add-on, release resuming fallback schedule, wake-to-drain job completion, noop, and verified teardown on 2026-12-08 at `60ed7ddf`; update/rollback tail interrupted by host sleep) | `continuous`: yes; queue-triggered `on-demand` (Step Functions Express wake doorbell + self-draining Fargate task + Aurora-pause-safe 5-minute EventBridge Scheduler fallback): yes (live create, update, wake-to-drain job completion, noop, sibling isolation, logs, and verified teardown on 2026-12-07 at `3ea0681f`; unrelated web failed-release drill hit AWS throttling) | `continuous`: yes; queue-triggered `on-demand` (private internal Container App scaling 0–1 on HTTP wake + 5-minute Container Apps Job fallback; 240s HTTP cap): yes (live create, internal HTTP wake-to-drain job completion, noop, and verified teardown on 2026-12-07 at `3ea0681f`; later sibling step hit transient ARM reset) |
| Pause one fixed-size worker (`workerPaused`) | yes, Cloud Run worker pool manual count | yes, ECS service desired count. Offline plan and CI release coverage | blocked ([#791](https://github.com/davejohnson/hypervibe/issues/791)) |
| Pause one scheduled job (`cronPaused`) | yes, Cloud Scheduler pause state (offline plan, release and status coverage; live run pending) | yes, EventBridge Scheduler state (offline plan and release coverage; live run pending) | blocked |
| Scheduled jobs | yes | yes | yes, UTC schedules only |
| PostgreSQL, testing environments | yes | yes | yes, one shared server per project |
| Managed database query and inspection | Cloud SQL connector; retained regression coverage, live query unverified here | Aurora Data API with environment app login; offline contracts and local SQL isolation regression, live unverified | Managed server and environment database inspection. Direct queries require an existing, reachable public endpoint. Managed servers default to private access ([details](../engine-database-access.md)). |
| [Initial PostgreSQL import](../../skills/hypervibe/references/deployment-and-recovery.md#initial-postgresql-import) | Trusted local custom backup to an empty dedicated database with restricted app access. Local PostgreSQL tests with simulated Google responses. Live Google import unverified. | Unavailable | Unavailable |
| New live site with its own database | Standalone Cloud SQL, with the current 14 daily backups and 7 days of point-in-time recovery by default | An environment database and login on the app’s Aurora Serverless cluster by default. Dedicated clusters are available. Verified offline | An environment database and login on the app’s private Flexible Server by default. Dedicated servers are available. Verified offline |
| Database capacity and deletion protection | New standalone Cloud SQL databases record `dedicated` placement, `micro` size and deletion protection on. No default PostgreSQL version: a new environment records the version the app's existing Google databases share, and a first database needs `database.version` (the agent finds Google's current stable one; a plan without it stops and says so). Tested, **not run live**. | Dedicated servers default to 0.5–2 Aurora capacity units. Shared servers record 0–2 Aurora capacity units, auto-pause after 600 seconds and deletion protection off in `databaseServers.aws`. The pause delay applies when the minimum is zero. Final snapshots are required on removal. No default PostgreSQL version, as on Google Cloud: a new environment records the version the app's existing AWS databases share, and a first server without `database.version` stops the plan. Tested, **not run live**. | Dedicated and shared servers default to the `B_Standard_B1ms` SKU and 32768 MiB of storage. Storage can grow automatically. No default PostgreSQL version, with the same rule as AWS. Tested, **not run live**. |
| [Dedicated Cloud SQL application permissions](../opentofu-engine.md#dedicated-cloud-sql-application-permissions) | New declarations request database-owner access for migrations and remove server administration rights from application logins. Existing databases can opt in through a confirmed permissions change. Live Google Cloud verification is pending. | This Cloud SQL setting is unavailable. | This Cloud SQL setting is unavailable. |
| Environment on another environment’s existing instance (`database.hostEnvironment`) | An isolated PostgreSQL database, application logins and a consumer-project secret on a verified dedicated Cloud SQL host in the same region, for fresh consumer environments. Each environment needs its own Google project and runtime identity. The host requires `appAccess: "database-only"`. An on-demand worker also needs Data API and IAM database authentication, which the owner can enable with a separately confirmed `database.allowWorkerQueries: true` change. Web services, fixed workers, on-demand workers and release-command jobs use the tenant connection. The consumer keeps its recorded runtime identities and worker mode until it releases this database. In-place live moves from an existing dedicated database onto a host are not supported; provision a fresh consumer environment instead. The ordinary database migration, direct-query and tenant restore-copy paths and a cross-project database dashboard are unavailable. Host logins and instance-scoped connection grants were verified live. | Unavailable | Unavailable |
| Shared database server (`database.placement: "app"`): each environment gets its own database on one server per app | implemented, opt-in, run live once on 2026-11-23 for create, second environment, teardown and server removal ([what that run did and did not confirm](../opentofu-engine.md#one-database-server-per-app-opt-in-2026-11-23)). Refused with a plain message for now: on-demand workers that count pending work, `dataMigration`, migration from it, direct queries, `database.size`, `deletionProtection: true`, and in-place moves onto or off the shared server. A newer `database.version` that Google accepts upgrades the whole server in place after confirmation; run live once on 2026-12-04 (16 to 18, one environment on the server, about 46 minutes unavailable). Each environment's database accepts 5 connections unless `database.connections` says otherwise (up to 20, and 20 across the app's environments); changing it is tested against local PostgreSQL and **not run live**. AWS and Azure shared servers have no per-environment cap. `hv_migrate` from a Railway PostgreSQL database into an environment's database on it ran live once on 2026-12-03 (trial copy of 60 tables with the source running; cutover **not run live**): tests run the real export and restore scripts against local PostgreSQL and show a second environment's database on the same server untouched; a source with extensions is refused before export ([details](../data-migration.md#into-a-database-on-the-apps-shared-database-server)). The server itself is removed with `hv_plan scope="shared-database" intent="remove"` (two confirmed steps; run live once on 2026-11-23) | Environments with app placement share one Aurora cluster. New databases record `app` placement and the shared PostgreSQL major (initially 17). | Environments with app placement share one Flexible Server. New databases record `app` placement and the shared PostgreSQL major (initially 17). |
| File storage | yes (`gcs`) | yes (`s3`) | yes (`azureblob`, native access only) |
| File versioning (30 days), browser uploads straight to storage | yes | S3 versioning, 30-day noncurrent expiry and signed uploads | Blob soft delete (30 days) and SAS uploads. All containers in an environment share these account settings. |
| Automatic storage tiering (`storage.<name>.autoTiering`, off unless set) | yes: Cloud Storage Autoclass, changed in place, coldest class Nearline, so files stay instantly readable. Kept beside versioning and its 30-day cleanup. Turning it on or off is reviewed as a cost change with its own approval. Offline verification, no live run | yes: a lifecycle rule moves files to S3 Intelligent-Tiering (automatic instant-access tiers only; the delayed archive tiers are never enabled). Offline verification, no live run | Per-container tiering is unavailable. Azure Smart tier sets the default for an entire zone-redundant storage account. [Azure Smart tier](https://learn.microsoft.com/en-us/azure/storage/blobs/access-tiers-smart) |
| Copy a Railway database and Railway buckets into an environment and check the copy (`hv_migrate`) | implemented; live copy and verification on 2026-11-26, followed by a separate live production cutover with an owner-confirmed application write. Refreshing an earlier copy outside cutover, interrupted copies, differing PostgreSQL majors and large datasets still need live evidence. [Migration evidence](../data-migration.md#railway-to-google-cloud). While a copy job runs, its access to the source is held in a temporary secret the target app could read (accepted 2026-11-26, [data migration](../data-migration.md#railway-to-google-cloud)). Not yet: a fresh comparison of a private Railway database | Runtime settings only, covered by offline tests. Data copy and cutover requests stop before settings import. [AWS evidence](../opentofu-engine-aws.md#recorded-evidence) | Guided migration stops before destination setup. |
| Always-on web service (`alwaysOn`) | yes | ECS web services always keep a running task | Sets the minimum Container Apps replica count to one. Verified offline |
| Redis | yes (`memorystore`). No default Redis version: a new cache needs `cache.version` (the agent finds Google's current one; a plan without it stops and says so), a new environment records the version the app's existing caches share, and an existing cache keeps what it runs. Tested, **not run live**. | blocked (#628) | blocked (#628) |
| Queues | yes | blocked (#628) | blocked (#628) |
| Custom domains | Primary and additional hostnames can select different public web services. Each has its own DNS zone and readiness. | Same routing model through CloudFront and ACM. Route 53 or Cloudflare for the zone apex. Offline coverage, [live run pending](https://github.com/davejohnson/hypervibe/issues/606). | Same routing model through Container Apps with managed certificates. Direct CNAME for subdomains or IPv4 for the zone apex. Offline coverage, [live run pending](https://github.com/davejohnson/hypervibe/issues/606). |
| [Default www redirect](../domain-security-readiness.md#cloudflare-www-redirects) | Public roots with Cloudflare DNS, separately reviewed 301. Offline coverage. | Same | Same |
| Buying a domain | reviewed Cloudflare purchase followed by Cloudflare DNS and Cloud Run attachment; offline coverage (#627) | blocked (#627) | blocked (#627) |
| Generated and outside secrets | yes | yes | yes |
| Stored secret limited to named services (`secrets.<KEY>.services`) | yes, as an access boundary: named services run as their own service accounts and other identities' project-wide Secret Accessor grants exclude the secret. Needs one administrator setup step before the plan, and a second after the apply when the secret already exists in the environment; until then it is reported as not enforced. Plans and status check current IAM policies with the deployment connection. Older setups that lack read access can add it in the same service identity setup. Planning stops if the policies cannot be verified. Refused for an on-demand worker and with `gcpRuntimeSecretGrants`. Offline verification, no live run. | yes, as an access boundary: per-service IAM roles and a scheduler-only control role, in the environment plan. Offline verification, no live run. | yes, as an access boundary: per-service managed identities with per-secret Key Vault roles, in the environment plan. Offline verification, no live run. |
| [Dedicated workload account before AI federation](../opentofu-engine.md#give-a-cloud-run-service-its-own-account-before-connecting-ai) | Set `gcpRuntimeIdentity: "dedicated"` with per-secret grants in a dedicated Google project. Reviewed service account setup precedes the workload plan. Excludes on-demand workers and the service used by the release job. Offline verification only. | Google setting unavailable. Existing task role setup unchanged. | Google setting unavailable. Existing managed identity setup unchanged. |
| [Runtime secret age reports and managed rotation](https://github.com/davejohnson/hypervibe/issues/451) | Unavailable | Unavailable | Unavailable |
| App rollback by Git SHA, including apps with persistent data | local deploy or retained engine CI image receipt, offline verification | local deploy or retained engine CI image receipt, offline verification | local deploy or retained engine CI image receipt, offline verification |
| Extra identity and configuration checks for an opted-in stateless web service | unavailable | one opted-in ECS Express web service, exact retained digest and unchanged configuration, offline rehearsal; live run pending | unavailable |
| Branch CI releases | implemented GitHub OIDC path; existing evidence retained | implemented, offline verification; live OIDC/build/release unverified | implemented with a dedicated environment build registry, offline verification; live OIDC/build/release unverified |
| Private package build token (`npm_token`) | implemented; private-package live run unverified | implemented; native request, generated command and configuration verified; live run unverified | implemented; ACR task request and configuration verified; live run unverified |
| Manual release without a local checkout | implemented for a verified GitHub repository connection; exact-commit archive and build request checked offline, live unverified | unavailable; local checkout required | unavailable; local checkout required |
| Migrations as a release step | yes (`releaseCommand` mode) | blocked in spec and planning | blocked in spec and planning |
| [Restore PostgreSQL to a separate server](../default-backup-policy.md#restore-a-postgresql-copy) | Cloud SQL point in time or standard backup run (offline) | Aurora point in time with a private writer (offline) | Flexible Server point in time with a private endpoint (offline) |
| [Cloud-managed automated PostgreSQL backups](../default-backup-policy.md#use-the-clouds-automated-database-backups) | Dedicated Cloud SQL standard backups. The check was verified live on 2026-11-27. Enabling them on an existing instance was tested offline. Existing app-shared servers must already have them enabled. | Aurora always backs up the shared cluster. Offline checks cover one day of retention on creation and preservation of existing retention. | Flexible Server backs up the shared server. Offline checks cover seven days of retention on creation and preservation of existing retention and redundancy. |
| [Daily backups of an application bucket](../default-backup-policy.md#back-up-a-storage-bucket) | Scheduled Cloud Run job copies to a separate Cloud Storage bucket. Tested offline. | Scheduled Fargate task copies to a separate S3 bucket. Tested offline. | Scheduled Container Apps job copies to a container in a separate storage account. Tested offline. |
| Download one file from a dated bucket backup | GCS generation and SHA-256 checked locally. Live download unverified. | S3 enrollment, revision and SHA-256 checked locally. Live download unverified. | Blob container enrollment, revision and SHA-256 checked locally. Live download unverified. |
| Independent daily database and file backups with restore tests | blocked (#253) | blocked (#253) | blocked (#253) |
| Promotion and promotion tests | blocked (#667) | blocked (#667) | blocked (#667) |
| Cloudflare Email Routing forwarding (`email.forwarding`) | OpenTofu via `hv_plan scope="email-routing"` (DNS activation, destinations, alias rules, catch-all); offline pinned-provider coverage, live unverified | same | same |
| SendGrid email, webhooks, iOS releases | blocked ([#626](https://github.com/davejohnson/hypervibe/issues/626)) | blocked ([#626](https://github.com/davejohnson/hypervibe/issues/626)) | blocked ([#626](https://github.com/davejohnson/hypervibe/issues/626)) |
| Database resilience, seed command, credential aliases | blocked | blocked | blocked |
| Spend alerts | not built (#629) | not built (#629) | not built (#629) |
| Remove Hypervibe's setup after every environment is torn down (`hv_connections action="remove-project"`) | Deletes the Google project that setup created once its environments and database attachments have been released. While a deletion request is unresolved, Hypervibe retains its credentials, checks the original request on retry and holds new database attachments. Verified offline | removes Hypervibe's user, roles, policies and GitHub sign-in from the account, keeps database snapshots; offline verification, not yet run live ([#827](https://github.com/davejohnson/hypervibe/issues/827)) | removes the project's resource group, Key Vault (purged), deploy app and roles; offline verification, not yet run live ([#828](https://github.com/davejohnson/hypervibe/issues/828)) |

For an explicitly non-production Cloud Run hostname with a retained forwarding Worker, `hv_plan scope="domain-handoff" allowPendingCertificate=true` can review pointing DNS at Google while the managed certificate is pending. HTTPS can be unavailable during issuance. The plan keeps the Worker and verifies the native staging app and the exact Google mapping. To roll back, replace the direct hostname declaration with the original `edgeDomain` in one spec edit, then review the handoff. For a primary hostname remove its associated DNS settings in that edit. Withdrawal still requires verified direct and public HTTPS and propagation of the DNS change. [Google Cloud domain mapping](https://docs.cloud.google.com/run/docs/mapping-custom-domains)

## Data residency

`hosting.allowedRegions` constrains the app, declared buckets and database
replicas. Only an explicit list adds residency warnings to spec, launch,
infrastructure and backup reviews, and status. Keep the normal launch flow
for an app with a preferred region alone. When all copies must stay in an
area, stop before setup, secret import or deployment if a required location
is outside that area or unknown. These checks never relocate existing data.

| Cloud | Configured locations | Evidence available with a restriction |
| --- | --- | --- |
| Google Cloud | Build source uses the US multi-region. New secrets use [automatic replication](https://docs.cloud.google.com/secret-manager/docs/choosing-replication). | Status and backup reviews compare the latest verified automatic [Cloud SQL backup location](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/backupRuns) for a dedicated server with the list when automated backups are requested. A newer recovery time does not identify the backup location. |
| AWS | Build storage and [Parameter Store](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_PutParameter.html) use the workload region. | Status reports the region of the verified Aurora cluster. A recovery time alone cannot establish where all copies are stored. |
| Azure | Images use the app region. [Key Vault](https://learn.microsoft.com/en-us/azure/key-vault/general/disaster-recovery-guidance) uses the setup region and may replicate to a paired region. | Status shows the [PostgreSQL server region and geographic backup setting](https://learn.microsoft.com/en-us/rest/api/postgresql/servers/get?view=rest-postgresql-2024-08-01) when available. The secondary location remains unverified. |

Infrastructure and backup reviews and status can show the recorded Google
or AWS project state region. Azure project state uses the setup location.
Local state and provider-managed copies need separate verification.
Offline tests cover the reporting paths. No live residency guarantee.

## Costs and spending warnings

`hv_plan` and `hv_launch` use rounded monthly USD examples to compare choices
at zero incoming traffic over 730 hours. These estimates work offline. Prices
vary by region, time and account. The fixed subtotal counts the configured
minimum instances and uses the idle end of Azure's idle-to-active range.
Fixed costs are per environment. Shared resources count once per project.
A different region leaves both subtotals unknown. The full bill remains
unknown because usage, credits and other charges vary. Teardown plans also
report observed retained resources.

For current pricing, check [Cloud Run](https://cloud.google.com/run/pricing),
[Cloud SQL](https://cloud.google.com/sql/pricing),
[AWS Fargate](https://aws.amazon.com/fargate/pricing/),
[Aurora](https://aws.amazon.com/rds/aurora/pricing/) and
[Azure Container Apps](https://azure.microsoft.com/en-us/pricing/details/container-apps/).

An optional per-environment `spendWarning` takes a positive whole-number
`monthlyAmount` and the owner's `ownerEmail`. The saved infrastructure plan
reviews the native monthly budget, actual and forecast notifications, amount
and recipient. The budget sends email. It cannot cap spending. Only usage with
the environment's billing tag counts. Shared and untagged costs remain outside
its scope. Existing specs request no warnings or extra billing grants.

| Cloud | Amount and access | Spend shown by `hv_status` |
| --- | --- | --- |
| Google Cloud | Billing-account currency. Guided launch separately reviews project-level budget and email-channel permissions for the deploy identity. | The last approved query of a configured native BigQuery export supplies dated net tagged charges (including credits), projection and service change. Missing data or access stays unknown. |
| AWS | USD. Guided connection separately reviews deploy access to `hv-budget-*` budgets. Setup includes read-only AWS Organizations membership lookup. A payer budget filters by linked account as well as tag. The payer must have activated the `hv-environment` cost allocation tag. Automatic tag activation is unavailable. | AWS Budgets returns actual and forecast tagged spend. Its summary omits the usage cutoff and service breakdown. A separately approved Cost Explorer report supplies dated service charges. A zero budget without confirmed tag activation stays unknown. |
| Azure | Billing-account currency. The project resource-group connection needs access to Consumption budgets and Cost Management data. | Daily actual pre-tax charges in the reported currency, latest reported usage date, linear projection after three days, and largest service change against the same days last month. Empty, incomplete and mixed-currency responses stay unknown. |

For an existing Google Cloud Billing standard or detailed export, set
`billingExport.table` to its fully qualified native table and
`billingExport.maximumBytesBilled` to the owner's per-query byte cap. The
connection must be authorized to read that table and submit jobs in the
environment's project. BigQuery must allow the explicit on-demand reservation
override (`reservation: none`) so the byte cap bounds scan charges.
`hv_plan scope="spend"` verifies the linked account,
environment identity, table generation and location, then performs a no-charge
BigQuery dry run. Its approved `hv_apply` submits a fixed, parameterized query
under a stable job ID and saves only aggregate results. `hv_status` reads the
last current-month result without submitting another query. Review another
spend plan to refresh it. Shared charges and usage before the environment
label was attached cannot be allocated reliably. See Google's [native export schema](https://cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage)
and [query pricing controls](https://cloud.google.com/bigquery/docs/best-practices-costs).

For AWS, `hv_plan scope="spend"` reviews daily unblended charges from the
primary billing view, filtered by account and environment cost allocation tag.
An approved apply makes at most four requests with SDK retries disabled. At
USD 0.01 per request this costs up to USD 0.04. An incomplete or uncertain
response requires a new approval for further reads. Status reuses a successful report requested on the current UTC day.
On later days, or after an incomplete report, it reads AWS Budgets. If the budget has no verified figure, status reports spending as unknown. [AWS Cost Explorer pricing](https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/)

The ordinary tests cover provider contracts, scoped reads and generated
configuration against pinned OpenTofu providers. Live budget creation, email
delivery and invoice reconciliation have not been verified. Provider contracts
are documented by [Google Cloud](https://cloud.google.com/billing/docs/how-to/budget-api-access-control),
[AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create-filters.html)
and [Azure Cost Management](https://learn.microsoft.com/en-us/rest/api/cost-management/query/usage).

## Read-only workload diagnostics

AWS and Azure engine service logs and deployment health are implemented with
normal-CI transport and public-command checks, but have no live validation yet.
They use exact state-derived workload identities; worker/job-only health does not
require an HTTP endpoint. See [engine diagnostics](../engine-diagnostics.md) for
native coverage, log windows, pagination bounds and execution-history limits.
For AWS and Azure, `hv_status` shows current workload activity when exact service
counts are available. Scaling a service to zero is distinct from a missing or
unreadable workload. Worker queue depth, next wake and database pause history
still need coverage.
Build-log and deployment-history listing remain unavailable on these engines.
GCP and Railway retain their existing observation paths and evidence status.

See [AWS and Azure branch releases](../engine-ci-releases.md) for setup, applied
binding admission, build isolation, workflow generation and live-verification
limits. This implementation needs a published package before generated workflows
can use its runner.

Database query/inspection evidence is documented in
[engine database access](../engine-database-access.md). Queries do not create
network access. Azure engine databases are closed to the internet, so queries
against them are refused until a private connector exists. AWS Data API supports bounded SQL and migration source
summaries; PostgreSQL socket data transfers remain blocked. Missing or ambiguous
accepted identity/state blocks access. Server inspection keeps SQL authentication
and running application credentials unverified.

## Rules for changing this page

- A capability moves to `yes` only with its admission check, a boundary
  regression and, for a support claim to users, recorded live evidence.
- Unsupported desired state must be refused before any effect. A capability that
  is neither built nor refused is a defect.
- Build a capability once behind a cloud-neutral interface; each destination
  implements it or is listed here as `blocked`.
