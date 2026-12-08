# Azure architecture reference

Use this sheet when designing or evolving an app on Azure
(`hosting.provider: "azure"`).

## Cost baseline and compute shapes (`eastus2` reference)

Azure Container Apps web and on-demand workers scale to zero (`$0` idle
compute), **but** every Azure project carries a **~$55/month project-shared
fixed baseline**: ~$26/mo private network/load balancer/public IPs + ~$5/mo
Basic Container Registry + ~$24/mo default shared PostgreSQL Flexible Server
(which does not auto-pause). Surface this baseline upfront before provisioning.

| Component | Spec configuration | Azure resources | Idle fixed cost / notes |
| --- | --- | --- | --- |
| **Web (default)** | `workloadKind: "web"`, `alwaysOn: false` | Container App (`min_replicas: 0`) | `$0` compute at zero replicas; billed at Consumption rates when active after monthly free grant. **Hard 240s HTTP ingress timeout.** |
| **Web (always-on)** | `alwaysOn: true` | Container App (`min_replicas: 1`) | Keeps 1 replica billed continuously. |
| **Worker (recommended)** | `workloadKind: "worker"`, `mode: "on-demand"` | Private internal Container App (`external_enabled: false`, 0–1 replicas, `concurrent_requests: "1"`) + 5-min Container Apps Job fallback (`*/5 * * * *`, pinned Node 24 image, zero secrets) | `$0` fixed compute at zero replicas. ~1–5s internal HTTP doorbell wake (`http://<worker>/_hypervibe/drain` inside VNet; no auth SDK needed), up to 5 min fallback. |
| **Worker (legacy SQL poll)** | `onDemand.pendingWorkQuery` | Container App (0–1 replicas) + KEDA PostgreSQL scaler (`HV_WAKER_URL`) polling every 1 min | `$0` at zero replicas; ~3¢/hr active at 0.25 vCPU; up to ~1 min wake. |
| **Worker (continuous)** | `mode: "continuous"` (or omitted `mode` without `onDemand`) | Container App (`min_replicas: 1`, `max_replicas: 1`) | 1 replica billed continuously after monthly free grant. Instant wake; surface baseline first. |
| **Scheduled job** | `workloadKind: "cron"` | Container Apps Job (**UTC schedules only**) | `$0` while idle; billed while each execution runs. |

## Databases (PostgreSQL Flexible Server)

- **Versions:** Hypervibe sets no default PostgreSQL version. For a new server,
  find the newest version not marked preview on
  [Azure PostgreSQL supported versions](https://learn.microsoft.com/azure/postgresql/configure-maintain/concepts-supported-versions)
  and save it in `database.version`.
- **Shared app server (`database.placement: "app"` — default):**
  Environments share one private Flexible Server per project (`B_Standard_B1ms`,
  32 GiB auto-growing storage, ~$24/mo, does **not** auto-pause), with separate
  databases and logins per environment and no per-environment connection cap.
  Adjust shared SKU/storage once in `databaseServers.azure`.
- **Dedicated server (`database.placement: "dedicated"`):**
  Available when production requires an isolated server for compliance, load,
  or independent upgrades (adds another ~$24+/mo server baseline).
- **Private access & backups:** Managed servers default to private-only network
  access (direct external SQL inspection is refused unless an existing public
  endpoint is reachable). Automated backups default to 7-day retention;
  point-in-time restore creates a separate private server.

## Storage, domains, security, and hard limits

- **Hard 240-second HTTP ingress cap:** Azure Container Apps terminates HTTP
  requests after 240 seconds (4 minutes). Always self-bound
  `POST /_hypervibe/drain` slices to **≤ 3 minutes** and return
  `{ "drained": n, "hasMore": true }` when more work remains.
- **CPU/memory pairs:** Azure Consumption allocates 0.5 GiB per 0.25 vCPU
  (0.25 vCPU / 0.5 GiB through 4 vCPU / 8 GiB).
- **Object storage (`azureblob`):** Native access only, SAS browser uploads,
  30-day blob soft-delete (shared across all containers in the environment),
  and optional daily bucket backups (`automatedBackups: true`) to a separate
  storage account. Per-container `autoTiering` is unavailable.
- **Domains & HTTPS:** Container Apps managed certificates (CNAME for
  subdomains, IPv4 for zone apex). Azure publishes the route before issuing its
  free certificate—warn the owner about brief HTTPS interruption when moving a
  live hostname.
- **Secrets & project state:**
  - Per-service secret scoping (`secrets.<KEY>.services`) creates per-service
    managed identities with per-secret Key Vault roles directly in the
    environment plan.
  - Existing Azure project setup already covers Container Apps and Jobs (zero
    extra permissions for `mode: "on-demand"` workers).
  - `managementState: "project"` stores OpenTofu state in Blob Storage for
    teammates.

## Unsupported capabilities and verification status

- **Currently blocked/unavailable on Azure:** Redis (`cache`), managed queues,
  `releaseCommand` migrations, `workerPaused`, per-container `autoTiering`,
  Cloudflare domain purchase, manual releases without a local checkout, and
  guided Railway migration. Cron schedules are UTC only.
- **Live verification status:** OpenTofu generation, private VNet wake
  doorbells, Key Vault scoping, CI workflows, storage, domains, and cost
  estimates are verified offline against the pinned `hashicorp/azurerm`
  provider. Queue-triggered `mode: "on-demand"` workers passed a disposable live
  Azure run on 2026-12-07 (`westus2`, `3ea0681f`) covering private internal
  Container App (`external_enabled: false`, `allow_insecure_connections: true`,
  0–1 HTTP scale) + 5-minute Container Apps Job fallback across create, internal
  HTTP wake-to-drain job completion, noop plan, closed database, and verified
  teardown (the later sibling-environment/update/rollback tail hit a transient
  Azure ARM connection reset). Broader Azure features such as custom domains,
  CI OIDC releases, and spend alerts remain offline-verified only—state limits
  honestly before relying on them.
