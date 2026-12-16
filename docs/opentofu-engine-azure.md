# Azure engine implementation notes

The Azure backend for the [OpenTofu engine](opentofu-engine.md). It follows the
same lifecycle as GCP and [AWS](opentofu-engine-aws.md) (`hv_spec` → `hv_plan` →
approved `hv_apply`), with the same local encrypted state, saved plans, approvals
and receipts. This page records Azure implementation decisions and dated evidence.
Product scope and future priorities belong to the
[common user journey](development/user-journey.md). This page does not establish a
complete supported Azure journey.

## Recorded evidence (2026-11-13)

**Changed 2026-11-17, not run live:** the database left the internet (#728). The
shared state now also holds a private network, the Container Apps environment and
its logs, and the server is reached through a private endpoint. Every live result
below predates this and used a public database endpoint and one Container Apps
environment per environment. See [database network](#database-network) for what
is unverified.

The first live run described below exercised a testing environment on the demo
app. "Built" describes implementation; only rows explicitly marked live record a
live result. Those results do not verify other subscriptions, multiple simultaneous
environments, dedicated database servers or subsequent revisions.

| Piece | State |
| --- | --- |
| Runtime logs and deployment health (`hv_logs`, `hv_health`) | Built; offline transport and command tests only, no live validation. See [diagnostics scope](engine-diagnostics.md). |
| Sign-in without the Azure CLI | Built; verified live (a personal Microsoft account in a pay-as-you-go directory) |
| One-time setup (resource group, project Key Vault, deploy identity, roles, GitHub OIDC, client secret) | Built; verified live |
| OpenTofu authenticates as the deploy identity | Built; verified live |
| Outside keys, `needs_secrets` and `hv_secrets action="collect"` (Key Vault store) | Built; generated secrets verified live, outside keys not yet |
| Testing environments: `hv_plan scope="infrastructure"` → `hv_apply` → `hv_deploy` for web, on-demand worker, cron, database, storage and secrets | Built; verified live on the demo app (westus2): web over HTTPS, database over verified TLS with the environment's own login, a Key Vault secret, Blob storage with the managed identity, the on-demand worker (jobs done 0.3–1.9 s after due), cron on time, two releases with an empty plan after |
| Shared server and registry (one database and login each) | Built; verified live with one environment |
| Shared private network and Container Apps environment; database behind a private endpoint with public access off; login created by a job inside the network | Built 2026-11-17; verified live 2026-11-18 (West US 2) by the `azure-engine` [live profile](provider-conformance.md): web service, worker and database created in one apply, both workloads writing to the database, the server refusing a connection from outside, a release, an update and a teardown that left the resource group as it was. A second run the same day added storage, a scheduled job and an on-demand worker |
| First image built inside the infrastructure apply (no second plan round) | Built; verified live |
| Environment teardown (`hv_plan scope="teardown"`) | Built; verified live: only the project Key Vault remains afterwards |
| Removing the project's setup (`hv_connections provider="azure" action="remove-project"`) | Built 2026-11-22; offline tests against Microsoft's documented responses only. No call has been made to Azure or Microsoft Graph, so no live result exists. See [Removing the setup](#removing-the-setup) |
| `hv_launch` for testing environments (sign-in, subscription choice, one reviewed plan, health check) | Built; verified live: from no environment to a healthy app in one approval and one plan round, existing access reused without a sign-in, database, secret, storage and worker (jobs done 1.5 s and 1.7 s after due) working, empty plan after, then torn down cleanly |
| CI releases | Implemented with a dedicated environment registry; offline verification, live unverified; see [branch releases](engine-ci-releases.md) |
| Custom hostnames on public web services | Apex and subdomain hostnames can share a service or select different services. Route selection and ingress preservation have offline coverage. Live issuance and routing remain unverified. |
| Dedicated private PostgreSQL, always-on web services and explicit workload sizes | Implemented and checked offline. Live validation pending. |
| `hv_migrate` | Not built |

The Azure planner reports unsupported Redis and queues.
Databases that use the same server must agree on its PostgreSQL version.
[Azure planner](../src/application/infrastructure-engine-azure.ts)

## Found in the first live run (2026-11-13)

- **Personal Microsoft accounts** in a directory carry no object id in their tokens; sign-in now needs only the tenant.
- **Saved plans** were refused by `hv_apply` until the Azure operations were on the engine allowlist.
- **Burstable B1ms was refused in eastus2** for a new pay-as-you-go subscription (`SkuNotAvailable`) although the capability API lists it. The demo moved to westus2, and environments now honor their spec `hosting.region` (environments using the shared network and registry must agree on the region).
- **The original quick Docker build did not enable BuildKit.** Builds now use the documented ACR multi-step task format with `DOCKER_BUILDKIT=1`; generated and repository Dockerfile secret mounts are preserved. This change has offline evidence only.
- **Azure assigns a Consumption workload profile** to the environment and to each app and job; it is ignored so plans stay empty. (Since 2026-11-17 the environment declares that profile, which joining a network requires, and still ignores later changes to it.)
- **Dropped connections** (three in one session) left role assignments created but unrecorded; planning now adopts them, as a separately confirmed step.
- **Slow deletes:** a Container Apps environment drained for over 20 minutes before its Log Analytics workspace went, past the 30-minute engine limit; Azure engine runs now get 60 minutes. Re-planning finished each interrupted teardown.
- **Build failures** report the run id and link the registry's portal page. Raw log tails and signed log URLs are excluded from results because build output can contain secrets.

## Access

- **Sign-in.** Hypervibe runs the OAuth 2.0 authorization-code flow with PKCE
  against Microsoft Entra ID, with the Azure CLI's public client
  (`04b07795-8ddb-461a-bbee-02f9e1bf7b46`) and a loopback redirect, the way `az login`
  does. Nothing to install. That client's registered redirect is `http://localhost`,
  and Entra ignores the port for localhost redirects
  ([redirect URI rules](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)),
  so the callback is `http://localhost:<port>/`. A project with a chosen
  account (`hv_connections action="login"`) keeps its sign-in encrypted on the
  computer and renews it; `action="logout"` deletes it. Otherwise tokens stay
  in memory.
- **Directories.** The sign-in uses the `organizations` authority. Hypervibe lists
  the person's directories and redeems the refresh token in each one to find
  subscriptions, the way the Azure CLI does. A directory that needs another MFA
  prompt is reported, not skipped silently.
- **Subscription.** One enabled subscription is used without asking. With several,
  Hypervibe asks which one pays: that is a billing decision, not a routine choice.
- **One sign-in, one click.** After signing in, the local page lists the exact
  changes and the person approves them there (or in chat, with
  `azureApproved=true`, its subscription ID as `azureSubscriptionId`, and its `setupPreviewId`).
- **What setup creates** (all free):
  - The resource providers the engine uses (`Microsoft.App`, `.ContainerRegistry`,
    `.DBforPostgreSQL`, `.KeyVault`, `.ManagedIdentity`, `.OperationalInsights`,
    `.Storage`). Registering needs subscription rights, so the deploy identity cannot
    do it; the engine runs with `resource_provider_registrations = "none"`.
  - `hv-<project>` (resource group): everything Hypervibe builds for the project.
    An existing group without the `managed-by=hypervibe` tag stops setup.
  - `hv-<project>-<suffix>` (Key Vault): every environment's secrets, named
    `<environment>--<key>`. It exists before any plan, so outside keys can be
    collected first, as Parameter Store allows on AWS.
  - `hypervibe-deploy-<project>` (app registration and service principal), created
    idempotently with Graph's `uniqueName` upsert
    ([docs](https://learn.microsoft.com/en-us/graph/api/application-upsert?view=graph-rest-1.0)).
    GitHub Actions signs in with federated credentials, one per Azure environment
    (`repo:<owner>/<repo>:environment:<env>`); Entra matches subjects exactly.
  - A client secret, valid 90 days, stored encrypted as the `azure` connection and
    never shown. Running connect again before expiry reuses it; within 30 days of
    expiry it creates a new one.
  - Roles **on `hv-<project>` only**, never on the subscription:
    - Contributor: create and change the app's resources.
    - Key Vault Secrets Officer: write, delete and purge the app's secrets.
    - Storage Blob Data Contributor: empty storage before teardown (accounts have no
      shared keys).
    - Role Based Access Control Administrator, with an ABAC condition that allows
      assigning only AcrPull, Key Vault Secrets User and Storage Blob Data
      Contributor, only to service principals
      ([condition format](https://learn.microsoft.com/en-us/azure/role-based-access-control/delegate-role-assignments-examples)).
      This is Azure's equivalent of the AWS permissions boundary: the deploy
      identity cannot give itself or anyone Owner, Contributor or role administration.
- **Who can run setup:** an Owner (or Contributor plus User Access Administrator) of
  the subscription, in a directory where they may register apps (the default).
- **Region.** Azure environments share one network. New setup uses their declared
  region and checks their allowed regions. For a new app without a region,
  `hv_spec` can save a nearby region based on the local time zone. Setup falls
  back to other deployment hints or `westus2`. In four live attempts before 2026-11-18, `eastus2`
  refused the smallest database for a new subscription (`SkuNotAvailable`).
  `westus2` accepted it at the same list price.
  Reconnecting keeps the verified setup group's location, which can differ from
  the app's region. Blob storage uses the app's region. New plans record that
  region and require a fresh review if it changes.

### Why these choices

- **An app registration, not a managed identity, for the deploy identity.** A
  user-assigned managed identity has no credential this computer can hold; it signs
  in only on Azure or through federation. A federated issuer for this computer would
  need a public OIDC endpoint. The app registration takes both a secret (this computer)
  and federated credentials (GitHub). The cost is a Microsoft Graph call at setup.
- **A client secret, not a certificate.** `azurerm` accepts a secret or a PKCS#12
  bundle; Node has no built-in PKCS#12 or certificate writer. The secret goes only
  to the engine process and is redacted from all output. `azurerm` cannot take a
  pre-issued access token, so unlike AWS there is no one-hour credential to hand over.
- **One resource group per project, not per environment.** The deploy identity cannot
  create resource groups and then grant itself access without subscription-wide role
  administration. One group per project means a new environment needs no new sign-in.
  Environments are separated by name and the `hv-environment` tag.
- **The Azure CLI's public client (kept, decided 2026-11-12).** It is preauthorized
  for Resource Manager and Graph in every tenant, so there is no consent screen or app
  to publish. Microsoft does not document its use by other tools; Conditional Access
  policies that target "Microsoft Azure CLI" apply, and the consent page names it. A
  Hypervibe-owned multi-tenant app would need publisher verification and admin consent
  in each tenant.

## Runtime choices

Azure environments in a project share a private network, a Container Apps
environment and a registry. The saved database placement selects its server.
With `database.placement: app`, each environment has its own database and login on
the project's server and uses `databaseServers.azure` for capacity. With
`database.placement: dedicated`, the environment owns its PostgreSQL Flexible
Server and private endpoint. Its `database.server.skuName` and
`database.server.storageMb` select capacity. Both placements use the project's
private DNS zone. Each endpoint registers the address of its own server.
[Azure PostgreSQL private endpoint DNS](https://learn.microsoft.com/en-us/azure/postgresql/network/concepts-networking-private-link)

| Piece | Choice | Idle cost (eastus2) |
| --- | --- | --- |
| Web | Consumption Container Apps default to 0.25 vCPU, 0.5 GiB and zero minimum replicas. `alwaysOn: true` keeps one replica running. | $0 at zero replicas. A running replica incurs usage charges. |
| On-demand worker | Container App at zero replicas, KEDA PostgreSQL scale rule | $0 |
| Cron | Container Apps Job, schedule trigger (UTC) | $0 between runs |
| Private network and Container Apps environment | One per project, shared: a virtual network, a workload-profiles environment with only the Consumption profile, no maintenance window. Joining a network bills a standard load balancer and two static public addresses | about $26/mo per project (estimate, see below) |
| Database | PostgreSQL Flexible Server with public access off. Each server has a private endpoint. | About $24/mo for the reference B1ms, 32 GiB server with networking. A dedicated server incurs its own charges. |
| Images | Shared Container Registry Basic, built with ACR Tasks | about $5.00/mo per project |
| Secrets | Project Key Vault (Standard, RBAC), referenced by the Container Apps | about $0 |
| Files | Storage account per environment (Standard LRS), private containers, no shared keys | $0.0184/GB-mo |
| Logs | One Log Analytics workspace per project, shared, 30-day retention, 0.15 GB/day cap | $0 (inside the 5 GB/mo free allowance) |

At the reference sizes, the shared resources cost about **$55/month idle** with one shared database server and about $31 without one. Before
2026-11-17 it was about $21, with the database on a public endpoint. The network
and private endpoint figures are estimates from standard list prices (load
balancer $0.025/hour, public address $0.005/hour each, private endpoint
$0.01/hour, DNS zone $0.50/month); they were not re-read from the price API on
2026-11-17 and are not from a bill.

### Infrastructure state

- The **project state** retains its historical `shared-testing` key and ownership
  tags. It owns the network, app environment, logs, shared registry, optional
  shared server and database DNS zone.
- Each environment's **prerequisite state** retains its `-build` key. It owns the
  dedicated database server and endpoint when requested, alongside environment
  image-build resources. A CI registry remains owned here after returning to
  manual releases.
- The **environment state** owns workload identities, storage and workloads.
  A reviewed apply creates the private network, server and endpoint before it
  creates the login and starts the workloads.

Azure Consumption accepts paired CPU and memory sizes. Setting `cpu` or
`memory` selects the matching value for the other dimension. Setting both must
select a supported pair. Web services with `alwaysOn` keep a minimum of one
replica. [Azure resource combinations](https://learn.microsoft.com/en-us/azure/container-apps/containers)
[Azure replica limits](https://learn.microsoft.com/en-us/azure/container-apps/scale-app)

### Pieces

- **Container Apps.** Billed per second; the first 180,000 vCPU-seconds, 360,000
  GiB-seconds and 2 million requests per subscription each month are free
  ([pricing](https://azure.microsoft.com/en-us/pricing/details/container-apps/)).
  After that: $0.000024/vCPU-s and $0.000003/GiB-s active, $0.000003 idle, $0.40 per
  million requests. A consumption-only environment has no environment charge, but
  configuring a planned-maintenance window bills the "Environment Management Hour"
  meter at $0.10/hour (about $73/month)
  ([report](https://learn.microsoft.com/en-us/answers/questions/6066720/is-a-planned-maintenance-window-honored-and-billed),
  [meter names](https://github.com/microsoft/azure-container-apps/issues/1886)).
  Hypervibe never sets one.
- **Secrets as Key Vault references.** Each workload reads its secrets from the project
  vault with the environment's runtime identity, and values never enter
  configuration or state. The identity gets Key Vault Secrets User on each of its own
  secrets (secret-level scope), not on the vault, so environments cannot read each
  other's. Every referenced secret exists before the workloads are created:
  - generated secrets are written by plan actions
  - outside keys are collected first (`missingOutsideKeysMessage`)
  - `DATABASE_URL` is written by the login action

  Each Container App or scheduled Job can name its own database variable with
  `databaseEnvAliases: { APP_DB: DIRECT_URL }`. Both `DATABASE_URL` and
  `DIRECT_URL` refer to the direct Flexible Server application login. The
  generated environment entries reference the same Key Vault secret as the
  canonical login. These references have been checked offline.
  [Container Apps secret references](https://learn.microsoft.com/en-us/azure/container-apps/environment-variables)

  Teardown deletes and purges the environment's secrets, so a recreated environment
  can reuse the names. `engineSecretStore()` (#608) returns this store for Azure
  environments. Key Vault Standard charges $0.03 per 10,000 operations and nothing
  per secret.
- **Runtime identity.** A user-assigned managed identity per environment. New role
  assignments take a minute or two to apply, so a 90-second `time_sleep` sits between
  them and the first revision. The configuration sets `AZURE_CLIENT_ID` so
  `DefaultAzureCredential` uses the identity. Storage accounts have shared keys
  turned off, so apps use the Azure SDK with that identity, not connection strings.
  Blob Storage has no S3-compatible API, so `access: "s3"` is refused.
- **Database: one shared Flexible Server B1ms.** $0.017/hour ($12.41/month) plus
  32 GiB at $0.115/GiB-month ($3.68). There is no scale-to-zero option:
  - Stopping a server bills only storage
    ([pricing](https://azure.microsoft.com/en-us/pricing/details/postgresql/flexible-server/)),
    but Azure starts it again after 7 days
    ([docs](https://learn.microsoft.com/en-us/azure/postgresql/configure-maintain/how-to-stop-server)).
  - Azure SQL Database serverless pauses, but it is not PostgreSQL.
  - Azure HorizonDB is in preview and is not serverless
    ([InfoWorld](https://www.infoworld.com/article/4207403/microsofts-postgresql-alternative-horizondb-worth-the-wait.html)).

  New production and staging databases default to app placement. They share
  one private server and PostgreSQL version, with a database and login for each
  environment. A dedicated server can choose its own version. A new tenant
  cannot join an existing dedicated server. Creating another server beside it
  requires an explicit placement.
- **The app's database login.** Flexible Server has no SQL-over-HTTPS API like
  Aurora's Data API or Cloud SQL's, so there is no Azure-native way to create a login
  without connecting to the server.
  - Hypervibe connects as the deploy identity, which is the server's Entra
    administrator, from the job inside the network described under
    [database network](#database-network). It uses a short-lived Entra token as the password, so no password
    is stored, and TLS with the certificate verified against the host name. The job
    is given the three roots Microsoft documents for these servers
    (`azure-database-roots.ts`), because the image trusts only a short Microsoft
    list without them and Node.js builds do not all ship the same list.
  - It creates `app_<env>` (login and database owner) and, for on-demand workers, a
    read-only `waker_<env>`. Only those logins may connect to the environment's
    database. Passwords travel only as SCRAM verifiers.
  - `DATABASE_URL` (`sslmode=require`) goes to Key Vault.
  - The administrator password comes from an ephemeral `random_password`, sent as
    the write-only `administrator_password_wo`. Nobody holds it.
- <a id="database-network"></a>**Database network: private (decided 2026-11-17, #728).**
  The server has public access off and no firewall rule. The apps reach it
  through a private endpoint in the project's virtual network; a private DNS zone
  (`privatelink.postgres.database.azure.com`) makes the server's usual host name
  resolve to the private address there, so `DATABASE_URL` is unchanged.
  - **Why one shared Container Apps environment.** Consumption apps have no fixed
    outbound address, so they can reach a private server only from inside its
    network, and an environment can join a network only when it is created
    ([docs](https://learn.microsoft.com/en-us/azure/container-apps/custom-virtual-networks)).
    A networked environment bills a load balancer and public addresses, so the
    project's Azure environments share one instead of paying for one each.
    The apps subnet is a /23 delegated to `Microsoft.App/environments`.
  - **Setup runs inside the network.** Azure has no way to run SQL except a
    connection to the server, and the server is never opened to the internet. To
    create or drop a login, `runAzureSetupSql` creates a one-off Container Apps
    job in the shared environment, starts it, waits for it and deletes it. The
    job runs `psql` from Microsoft's own PostgreSQL image
    (`mcr.microsoft.com/azurelinux/base/postgres`, pinned by digest) with the
    script and the deploy identity's short-lived Entra token as job secrets.
    Someone who may manage the resource group can list a job's secrets while it
    exists (they could also make themselves the server's administrator), so
    the job is deleted whatever happened; a failure
    to delete it is reported as an error, and the next run removes a leftover
    before it starts. A failed script's output is in the environment's logs
    under the job's name (`<environment prefix>-dbsetup`). This replaced a
    window that turned public access on for this computer's address alone, which
    needed an outside service (`checkip.amazonaws.com`) to learn that address.
    It happens when an environment's database is first created, when a worker's
    counting login is added, and when a database is dropped.
  - **`hv_db_query` is refused** for Azure engine databases: a query never
    changes network access, and only Hypervibe's own setup script runs inside the network.
  - **Older projects.** The next plan removes the all-address firewall rule, turns
    public access off, and moves each environment's apps into the shared
    environment: they are recreated, are briefly unavailable (the database
    closes before the apps move) and get new addresses. Connections made before
    2026-11-17 never turned on `Microsoft.Network`; the plan says to run
    `hv_connections provider="azure" action="connect"` once.
  - **Verified live 2026-11-18 (West US 2), one passing run of the `azure-engine`
    live profile at d4cf72a0:** one apply creates the shared network, app
    environment, registry and server, builds the image, creates the login
    through the window (address from the address service) and creates the web
    service and worker. Both reach the database through the private endpoint.
    (Since replaced by the job; see the 2026-11-20 run below.) Afterwards the server reports public access `Disabled` with no firewall
    rule, and a connection from the test computer does not reach a password
    check. An unchanged plan is a noop, an environment-variable change and a
    release update in place, and teardown leaves the resource group as it was
    (the log workspace sometimes needs a second teardown pass).
  - **Setup inside the network verified live 2026-11-20 (West US 2), one passing
    run of the wider fixture.** The login was created by the job, the web service
    and workers used it, the server stayed at public access `Disabled` with no
    firewall rule throughout, and teardown left the resource group as it was
    with no job behind. The run before it failed at the job: the image trusts
    only a short Microsoft certificate list, so `psql` is now given the roots
    these servers chain to. That cause was inferred (the failed job's output was
    deleted with the test resources) and the fix passed on the next run. The
    passing run used this change merged locally with the failed-app-environment
    repair (#795), not this branch alone. Dropping one environment's database
    from a server that other environments still use has not been run live.
  - **Verified live 2026-11-18 (West US 2), one passing run at 2cdcb6a9 with a
    wider fixture:** all of the above, plus the web service writing a file to
    Blob storage with its managed identity and reading it back, the scheduled
    job running on its two-minute schedule, and the on-demand worker finishing
    queued work, each after the first release and again after the update.
    Teardown emptied and removed the storage and left the resource group as it was.
  - **Not verified live:** that the on-demand worker was started by the KEDA
    rule reaching the private address (a new revision may start once by itself,
    and the run does not tell the two apart), its return to zero, a second
    environment joining the shared pieces, and moving an older project.
- **On-demand worker.** KEDA's PostgreSQL scaler counts `onDemand.pendingWorkQuery`
  once a minute with the read-only login and starts one replica while the count is
  above zero; it scales back to zero after 5 idle minutes.
  - Every count is a connection, but the server never pauses on Azure, so counting
    keeps nothing awake that would otherwise sleep.
  - `nextWorkAtQuery` is not needed: work due later is counted on the first poll
    after it becomes due.
  - Workers without `onDemand` keep one replica.
- **Cron.** Container Apps Jobs with a schedule trigger. Schedules run in UTC; a
  `timeZone` other than UTC is refused.
- **Images: ACR Tasks from the exact local commit.** Hypervibe makes a `git archive`
  (tar.gz) of `HEAD` with the repository's Dockerfile or the generated one, uploads it
  to the registry's build-source blob, schedules a Docker build and records the
  digest from the run output (it refuses a tag without a digest).
  - Basic is $0.1666/day (about $5/month, 10 GB included).
  - ACR Tasks bills $0.0001 per vCPU-second, so a three-minute build costs about
    2 cents. A commit is rebuilt each time it is released.
  - Microsoft pauses ACR Tasks on free-credit (trial and student) subscriptions;
    Hypervibe says to upgrade to pay-as-you-go
    ([Q&A](https://learn.microsoft.com/en-us/answers/questions/2140587/tasksoperationsnotallowed-error-using-free-azure-a)).
- **No second plan round.** When an environment has no image and Hypervibe finds the
  project's local repository, the infrastructure plan includes a `build:image` action:
  the apply builds `HEAD`, then creates the workloads from it.
  - The workloads are configured with the commit's tag and released by digest
    afterwards.
  - Without a local repository, it falls back to AWS's flow (`hv_deploy` builds, then
    plan again).
- **Releases (`hv_deploy`).** Builds the commit, then PATCHes each Container App and
  job template with the digest. Only the image changes, and the configuration
  ignores `template[0].container[0].image`, so releases are not drift.
- **Health checks that platform pages cannot fool.** After a web release, Hypervibe
  waits for a new ready revision, then requests the health path (a scaled-to-zero app
  starts on that request).
  - The gateway's 502/503/504 and the "Container App is stopped or does not exist"
    page count as not started, never as healthy.
  - For web apps in single-revision mode, Hypervibe checks the original app
    hostname and confirms the exact active revision and image before and after
    the HTTP check. Azure must report that revision healthy.
  - A manual build supplies a candidate image. The first build can initialize new
    workloads. After that, the environment advances its image for new workloads
    only after the entire release succeeds. Workloads removed from the spec
    still count until Azure confirms their absence. Each successful web release
    records its hostname, revision, digest and commit.
  - On failure, the release reports the observed route and HTTP result when
    available. An unreadable route remains unknown. The last verified release
    remains historical evidence. An older build that fails its first verification
    cannot initialize new workloads until a complete release succeeds. When an
    older installation plans a new or replacement workload first, Hypervibe checks
    the saved image against current and previously recorded workloads, including
    a web app the new spec removes. With all known workloads absent, it
    requires a matching first-build receipt. Unchanged workloads need no new
    release. For a worker, manual releases, CI releases and checks on older
    images verify the requested image on the same active, healthy revision.
    A scheduled job must finish provisioning with the requested image.
    [Azure Container Apps revision lifecycle](https://learn.microsoft.com/en-us/azure/container-apps/revisions#lifecycle)
- **Names.** The server, registry, storage account and Key Vault names are global, so
  each gets a 6-character suffix from the subscription and project or environment.
  Plain environment values are written as literals (`${` and `%{` escaped).

Prices are list prices for `eastus2` from the
[Azure Retail Prices API](https://prices.azure.com/api/retail/prices), read 2026-11-12.

## Monitoring managed data resources

An environment with `alarms: true` gets Azure-native monitoring even when it has no web service, worker or job. Blob containers share one storage account per environment. Its dashboard lists the declared containers, charts account availability and adds one reviewed Azure Monitor alert when the account average falls below 99% over 15 minutes. Azure publishes this metric at account scope. A container rename does not isolate its traffic in Azure Monitor. [Microsoft's Storage account metric definitions](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-storage-storageaccounts-metrics).

Each enrolled environment charts storage usage on its assigned PostgreSQL server. Its plan adds a server alert when maximum storage use reaches 85% in 15 minutes. Databases on the project server share one alert, retained while any enrolled environment uses that server. These thresholds are Hypervibe defaults and Azure Monitor can charge for the alerts. [Microsoft's PostgreSQL Flexible Server metric definitions](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-dbforpostgresql-flexibleservers-metrics).

Turning off `alarms` while retaining the storage and database declarations retires their native monitoring through reviewed plans. Omitting or renaming a Blob container cannot authorize deleting its contents or its account. The ordinary plan blocks that storage change. Keep the existing name to retain files. Full environment teardown previews the separate data-removal steps. The Azure engine currently provisions no managed queue or cache.

## Teardown

`hv_plan scope="teardown"` removes an Azure environment as one reviewed plan, with
every destructive action confirmed separately:

1. Hypervibe empties each storage container.
2. OpenTofu destroys the environment's resources.
3. A dedicated environment's database server and endpoint are removed. On a
   shared server with remaining tenants, a job in the network drops only the
   departing environment's database and logins. The last tenant's teardown
   removes the shared server.
4. The last database's teardown removes the private DNS zone. The last Azure
   environment's teardown also removes the network, app environment and registry.
5. Hypervibe deletes and purges the environment's Key Vault secrets, confirms nothing
   tagged for the environment (or the shared group, if removed) remains, clears the
   bindings and removes the environment from the spec. It also deletes the environment's release workflow (`.github/workflows/hypervibe-release-<environment>.yml`) from the local repository, when Hypervibe wrote it; commit and push that deletion, or the next push tries to release an environment that is gone.

**A failed app environment.** When Azure fails to create the shared Container Apps
environment it leaves one behind in the `Failed` state that OpenTofu never recorded,
so the next apply stops at "already exists" and a destroy cannot see it. Both the
apply plan and the last teardown plan then show a separate confirmed step that
deletes it first. The step applies only to an environment that is `Failed` and
carries Hypervibe's tags for this project's shared group, and it reads the
environment again right before deleting. Seen and removed in a live run on
2026-11-19.

**A stuck teardown.** If Azure leaves the shared Container Apps environment in
`ScheduledForDelete`, run `hv_plan scope="teardown"` again. Once the workloads
are gone, Hypervibe can review removing the project’s unused virtual network
and finishing the app environment deletion. Apply that recovery plan, then plan
teardown again to finish with a fresh view of what remains. This follows
[Microsoft’s recovery guidance](https://learn.microsoft.com/en-us/azure/container-apps/troubleshooting#manually-delete-the-vnet-being-used-by-the-azure-container-apps-environment).

**No final snapshot.** Flexible Server has no manual snapshot of one database: a
dropped database is gone, and the server's automatic backups (7 days) cover it only
while the server exists. `deleteFinalSnapshot` is therefore refused on Azure, and the
plan warns to export data first. The resource group, Key Vault and deploy identity
stay for the project's other environments.

### Removing the setup

Teardown removes an environment; the one-time setup stays. To remove that too,
call `hv_connections provider="azure" action="remove-project"` with `project`.
It opens the same browser sign-in setup uses (an Owner of the subscription; the
deploy identity cannot delete its own roles or app registration). It is a preview until it is called again with the
preview's `subscriptionId` as `azureSubscriptionId`, its `previewId` and
`confirm=true`. A preview lasts ten minutes, is used once, and stops matching if
what Azure holds changes.

What it deletes, in this order, each read back until Azure confirms it is gone:

1. The deploy identity's role assignments on `hv-<project>`.
2. The two fixed CI roles (custom role definitions scoped to the group).
3. The project Key Vault, with every secret still in it.
4. The soft-deleted vault, by purging it. Setup creates the vault without purge
   protection, so a purge is allowed. It is permanent, so the preview lists it
   apart from the rest (`willPurge`).
5. The resource group, after reading once more that it is empty. This is
   long-running and is polled for up to ten minutes.
6. The deploy identity's service principal, then the app registration with its
   client secret and GitHub credentials. Each is also removed from Microsoft's
   30-day deleted items.
7. The `azure` connection saved on this computer.

It stops at the first delete that fails or cannot be confirmed, and reports what
was and was not removed. The saved connection is kept until everything is gone,
so previewing again shows what is left and confirming finishes it.

It refuses, and deletes nothing, when:

- Hypervibe has no saved `azure` connection for the project. That record (the
  subscription, the app's id and the service principal's id) is how it knows
  what setup created.
- Hypervibe still records an Azure environment for the project.
- The group holds anything other than the project vault, or the vault lacks the
  `managed-by=hypervibe` tag. What was found is listed.
- The group with the expected name lacks the `managed-by=hypervibe` tag.
- The app registration with the saved id is no longer named
  `hypervibe-deploy-<project>` and tagged `hypervibe`, or the service principal
  with the saved id belongs to another app, or a CI role no longer has the name
  and scope setup gave it.
- Anyone other than the deploy identity holds a role on the group itself, or the
  deploy identity holds a role outside the group. Setup grants neither.
- Any read fails, is partial, or returns a "not found" that is not Azure's own
  code for that resource. Only a `200` is present and only that code is absent.

What it leaves, and says so in the preview (`leftBehind`):

- The resource providers setup registered. They are subscription-wide and free,
  and other apps may use them.
- A vault with purge protection (turned on after setup, or by a subscription
  policy). Azure refuses to purge it, so it stays soft-deleted until its
  retention ends, and its name cannot be reused until then. The preview gives
  the retention, the scheduled date once it is deleted, and a portal link.
- An app registration that has the expected name but is not the one setup saved.
- The app or service principal in deleted items, if Microsoft did not confirm
  the permanent delete. Microsoft removes them after 30 days.

Not covered: GitHub. Environment secrets, variables and workflow files in the
repository are untouched. Secrets in the vault are not counted or listed; the
preview warns that all of them go with it.

## Provider pins

- `hashicorp/azurerm` 5.11.0 (released 2026-10-23), `hashicorp/random` 3.9.1 and
  `hashicorp/time` 0.14.2 (both released 2026-09-11), each with 15 `h1:` lock hashes
  from `tofu providers lock` for darwin and linux (amd64 and arm64) and windows amd64.
- OpenTofu 1.13.9 supports the ephemeral resources and write-only attributes the
  database uses.

## Custom HTTPS for a testing environment

Set the primary hostname in `domain` and its public DNS zone in `dns`. When an environment has multiple public web services, select the primary service with `domainService`. Add aliases or independently routed hostnames to `domains`. Each entry has a `domain`, its own `dns` selection and an optional `service` that defaults to the primary service. For example, the apex and `www` can share the site while `api` targets a separate public Container App. The launch workflow can discover an accessible zone for each hostname.

Azure requires an ASUID TXT proof and a DNS-only traffic record for each hostname. A subdomain points directly to its app through a CNAME. A zone apex points to the Container Apps environment's public IPv4 address through an A record. Existing CAA restrictions must allow DigiCert. [Azure DNS and certificate requirements](https://learn.microsoft.com/en-us/azure/container-apps/custom-domains-managed-certificates)

Once public DNS reflects the reviewed records, successive saved plans attach the hostname, request its free managed certificate and bind the certificate to the selected app. HTTPS can be unavailable during issuance. Hypervibe checks each binding, public route and selected service's HTTPS health path before reporting that hostname as serving. Retirement removes the hostname's owned DNS records, detaches the hostname and then deletes its certificate.

Azure replaces the app's complete hostname list when applying a TLS binding. Hypervibe carries forward sibling hostnames and certificates verified against their saved state and checks the list again at apply. An unowned hostname or certificate on that app blocks the change. [Azure Container Apps update API](https://learn.microsoft.com/en-us/rest/api/resource-manager/containerapps/container-apps/update?view=rest-resource-manager-containerapps-2025-01-01)

Each hostname uses a dedicated partition in the environment's selected state location. Existing apps keep their original hostname partition and certificate IDs. The private engine uses AzureRM 5.11.0 for hostnames and managed certificates and AzAPI 2.13.0 for TLS binding, through the scoped deployment identity. [AzureRM hostname resource](https://github.com/hashicorp/terraform-provider-azurerm/blob/v5.11.0/internal/services/containerapps/container_app_custom_domain_resource.go)

## Evidence boundaries and implementation gaps

The testing demo's sign-in, setup, plan/apply, deployment and teardown are recorded
above. That run does not prove the complete
[common user journey](development/user-journey.md).

`hv_migrate` remains unavailable. Dedicated servers, mixed-placement teardown and explicit web replica and compute settings have offline coverage. Live evidence is still
missing here for outside-key collection and more than one testing environment
sharing resources. BuildKit-dependent repository Dockerfiles now have an implemented
multi-step task path; live execution remains unverified.
These are implementation and evidence gaps, not a separate roadmap.


## Private package builds

A declared, populated outside `NODE_AUTH_TOKEN` or `NPM_TOKEN` creates a separate
managed build state for the environment. A reviewed apply creates its ACR task
and system-assigned identity, grants Key Vault Secrets User at that exact secret,
and waits for the grant before the first image build. Task runs carry source and
image-tag overrides only; the task resolves the Key Vault reference into a secret
volume and passes its file to BuildKit as `npm_token`. No token value is placed in
build arguments, engine configuration or image layers by Hypervibe. Repository
Dockerfiles consume the same `npm_token` mount as the generated Dockerfile.

Package-token keys are excluded from web, worker and cron settings and their
runtime identities. Optional absent tokens use an unprivileged task without a
secret reference; required missing or unknown tokens stop the build. Teardown
removes the environment's task before the shared registry or token is removed.
Native request and generated-configuration checks do not prove live ACR execution,
role propagation or package-registry access. Those remain unverified.
