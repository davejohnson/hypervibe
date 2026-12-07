# Google Cloud workload reference

Use this sheet when choosing background worker shapes, estimating baseline costs, or checking limits on Google Cloud (`hosting.provider: "cloudrun"`).

## Worker shapes

| Spec configuration | Google Cloud resources | Wake latency | Idle fixed cost (`us-central1` reference) |
| --- | --- | --- | --- |
| `mode: "on-demand"` (recommended default) | Private internal Cloud Run Service (`INGRESS_TRAFFIC_INTERNAL_ONLY`, `min_instance_count: 0`, `max_instance_count: 1`, `max_instance_request_concurrency: 1`, `cpu_idle: true`, `timeout: 600s`) + Cloud Tasks wake queue (`http_target` → `POST /_hypervibe/drain` with OIDC auth) + 5-minute Cloud Scheduler fallback (`tasks:buffer`, created paused and resumed on first release) | ~1–2 seconds on doorbell wake; up to 5 minutes on fallback | `$0` fixed compute floor. Cloud Tasks includes 1M free operations/month; Cloud Scheduler includes 3 free jobs then ~$0.10/month. Active compute billed per second while draining. |
| `onDemand.pendingWorkQuery` (existing SQL-count path) | Cloud Run Worker Pool (`manual_instance_count: 0`) + Cloud Workflows + 1-minute Cloud Scheduler + Cloud SQL Data API IAM login | Up to ~1 minute | ~$2/month for 1-minute Workflows checks (~43,200/month), plus ~$0.04/hour while active. |
| `mode: "continuous"` (or omitted `mode` without `onDemand`) | Cloud Run Worker Pool (`manual_instance_count: 1`) | Instant | ~$31/month per environment for 1 vCPU / 512 MiB (~$62/month for staging + prod), before discounts or free-tier credits. |
| `workloadKind: "cron"` | Cloud Run Job + Cloud Scheduler | Scheduled | `$0` while idle; billed per execution (avoid `* * * * *` cold Cloud Run Job boots when a lightweight tick or worker drain is cheaper). |

## Setup and access boundaries

- **Queue worker setup add-on:** Queue-triggered `mode: "on-demand"` requires the least-privilege `workerAccess="queue"` add-on (`cloudtasks.googleapis.com` + `roles/cloudtasks.queueAdmin`), separate from the Workflows/SQL-waker add-on (`workerAccess="lifecycle"`).
- **Private perimeter:** The worker Cloud Run service never grants `allUsers`. Only the queue's OIDC invoker service account can invoke `POST /_hypervibe/drain`, and workload identities only receive `roles/cloudtasks.enqueuer` scoped to the worker's queue.
- **No Cloud SQL dependency:** Queue-triggered `mode: "on-demand"` works with no database, with a dedicated Cloud SQL instance, with `database.placement: "app"` (shared Cloud SQL), with `database.hostEnvironment`, and with per-service secret scoping (`secrets.<KEY>.services`).

## Limits and operational notes

- **Timeouts:** Hypervibe sets a 10-minute (`600s`) outer request timeout on the worker Cloud Run service (Cloud Tasks supports up to 30 minutes; Cloud Run up to 60 minutes). Keep `/_hypervibe/drain` slices ≤ 3 minutes for cross-cloud portability and clear progress checkpoints.
- **Duplicate wakes:** Cloud Tasks is at-least-once and Cloud Run can continue executing briefly after an HTTP timeout. Rely on PostgreSQL claim ownership (`attempt_id` + stale-job recovery) rather than assuming single execution.
- **Shared Cloud SQL transitions (`database.hostEnvironment`):** Moving an existing SQL-polling consumer environment to queue-triggered `mode: "on-demand"` preserves the tenant database, credentials, and legacy SQL-waker grants so rollback remains safe before retiring the legacy waker.

## Verification status

- **Offline & OpenTofu validation:** Verified against the pinned `hashicorp/google` provider, including IAM scoping, paused fallback creation, release resume, cost estimates, and hosted-DB transitions.
- **Live cloud run:** Pending disposable GCP verification and staging pilot before claiming live-proven status.
