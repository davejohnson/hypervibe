# AWS workload reference

Use this sheet when choosing background worker shapes, estimating baseline costs, or checking limits on AWS (`hosting.provider: "aws"`).

## Worker shapes

| Spec configuration | AWS resources | Wake latency | Idle fixed cost (`us-east-1` reference) |
| --- | --- | --- | --- |
| `mode: "on-demand"` (recommended default) | On-demand ECS Fargate task definition (no always-running ECS service) wrapped with Hypervibe's self-drain runner + Step Functions Express wake doorbell (`WORKER_WAKE_URL` = state machine ARN) + 5-minute EventBridge Scheduler fallback + EventBridge `jobs_finished` trigger when cron jobs exist | ~10–30 seconds (Fargate task cold start) on doorbell wake; up to 5 minutes on fallback | `$0` fixed compute while idle. Active Fargate compute is ~1–2¢/hour while draining. Step Functions Express and ~8,760 monthly EventBridge Scheduler checks stay within pennies/free tier. |
| `onDemand.pendingWorkQuery` (existing SQL-count path) | ECS Fargate service scaled 0↔1 + Step Functions Express + Aurora Data API + EventBridge Scheduler (`nextWorkAtQuery` required when database is present) | Up to ~1 minute | `$0` fixed compute while idle; ~1–2¢/hour while working. |
| `mode: "continuous"` (or omitted `mode` without `onDemand`) | Always-on ECS Fargate service (`desired_count: 1`) | Instant | ~$13/month per environment (0.25 vCPU, 0.5 GB + public IPv4 address). |
| `workloadKind: "cron"` | ECS Fargate task definition + EventBridge Scheduler | Scheduled | `$0` while idle; billed while each scheduled task runs. |

## Aurora Serverless auto-pause protection

- Shared AWS Aurora Serverless v2 clusters default to `minCapacity: 0` (auto-pause after 10 minutes idle, `$0` compute while paused).
- When `minCapacity === 0` and public web services exist, the 5-minute fallback schedule checks CloudWatch `AWS/ApplicationELB` `RequestCountPerTarget` over the last 5 minutes before launching a Fargate task—so idle Aurora databases stay auto-paused instead of waking every 5 minutes.
- Direct app wakes (`states:StartExecution` on `WORKER_WAKE_URL`) and finished scheduled cron jobs (`jobs_finished` rule) bypass the traffic check and start a worker task immediately.

## Requirements, limits, and setup

- **`startCommand` required:** AWS `mode: "on-demand"` workers must declare `startCommand`. Hypervibe wraps it in a POSIX runner that starts the app's HTTP server on `$PORT`, calls `POST http://127.0.0.1:$PORT/_hypervibe/drain` in a loop while `hasMore` is true (up to 10 minutes / 50 slices), stops the server, and exits cleanly so Fargate billing stops immediately.
- **Container runtime:** The image must include `node` or `python3` (standard in Hypervibe Node and Python builds) for the local drain loop.
- **Zero extra setup permissions:** Existing Hypervibe AWS setup (`hypervibe-app-boundary`) already permits Step Functions, EventBridge Scheduler, ECS `RunTask`, and CloudWatch metrics. Workload roles receive `states:StartExecution` scoped strictly to the worker's wake state machine ARN.
- **Web services on AWS:** ECS Express Mode web services always keep at least 1 task running (~$15/month each plus shared load balancer ~$25/month).

## Verification status

- **Offline & OpenTofu validation:** Verified against the pinned `hashicorp/aws` provider, including least-privilege IAM (shared and per-service scoped roles), Aurora-safe fallback JSONata, CloudWatch task monitoring, CI/manual release task revision registration, and cost estimates.
- **Live cloud run:** Pending disposable AWS verification before claiming live-proven status.
