# Azure workload reference

Use this sheet when choosing background worker shapes, estimating baseline costs, or checking limits on Azure (`hosting.provider: "azure"`).

## Worker shapes

| Spec configuration | Azure resources | Wake latency | Idle fixed cost (`eastus2` reference) |
| --- | --- | --- | --- |
| `mode: "on-demand"` (recommended default) | Private internal Container App (`external_enabled: false`, `min_replicas: 0`, `max_replicas: 1`, `http_scale_rule` `concurrent_requests: "1"`) + 5-minute Container Apps Job fallback (`*/5 * * * *`, pinned Node 24 image, zero secrets) | ~1–5 seconds on internal HTTP doorbell wake; up to 5 minutes on fallback | `$0` fixed compute at zero replicas. Active draining and ~8,760 brief fallback checks/month bill at Container Apps Consumption active rates after the monthly free grant. |
| `onDemand.pendingWorkQuery` (existing SQL-count path) | Container App (`min_replicas: 0`, `max_replicas: 1`) + KEDA PostgreSQL scaler (`HV_WAKER_URL`) polling once a minute | Up to ~1 minute | `$0` at zero replicas; active compute billed while working (~3¢/hour at 0.25 vCPU). |
| `mode: "continuous"` (or omitted `mode` without `onDemand`) | Container App (`min_replicas: 1`, `max_replicas: 1`) | Instant | 1 replica billed around the clock at active and idle Consumption rates after the monthly free grant. |
| `workloadKind: "cron"` | Container Apps Job (UTC schedules only) | Scheduled | `$0` while idle; billed while each scheduled execution runs. |

## Private networking and fixed project baselines

- **Internal-only wake doorbell:** `WORKER_WAKE_URL` uses Azure Container Apps' built-in short-name service discovery (`http://<worker-app>/_hypervibe/drain`) inside the shared Container Apps Environment virtual network (`external_enabled: false`). It is never exposed to the public internet and needs no cloud auth SDK or extra Azure RBAC setup roles.
- **Project-shared fixed infrastructure:** All environments in an Azure project share one private network (~$26/month for load balancer and public addresses), one Basic Container Registry (~$5/month), and (by default) one private PostgreSQL Flexible Server (~$24/month, does not auto-pause).

## Hard limits and operational notes

- **240-second HTTP ingress timeout:** Azure Container Apps enforces a hard 240-second (4-minute) request timeout on HTTP ingress. Always self-bound `/_hypervibe/drain` slices to **≤ 3 minutes** and return `{ "drained": n, "hasMore": true }` when work remains so a subsequent wake finishes the queue without hitting an ingress timeout.
- **CPU/memory pairs:** Azure Consumption allocates 0.5 GiB per 0.25 vCPU (0.25 vCPU / 0.5 GiB through 4 vCPU / 8 GiB).
- **Zero extra setup permissions:** Existing Azure project setup already covers Container Apps and Container Apps Jobs; the fallback job pulls a pinned public Node image and holds zero Key Vault secrets.

## Verification status

- **Offline & OpenTofu validation:** Verified against the pinned `hashicorp/azurerm` provider, including private internal ingress, HTTP scale rule, 5-minute fallback job, `WORKER_WAKE_URL` injection/reservation, workload bindings, and cost estimates.
- **Live cloud run:** Pending disposable Azure verification before claiming live-proven status.
