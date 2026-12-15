# AWS architecture reference

Use this sheet when designing or evolving an app on AWS
(`hosting.provider: "aws"`).

## Cost baseline and compute shapes (`us-east-1` reference)

AWS has a higher fixed baseline for public web services (ECS Express keeps at
least one running task plus a shared load balancer), while shared Aurora
Serverless v2 can pause. Check the plan for recurring worker launches even
when the app receives no traffic.

| Component | Spec configuration | AWS resources | Idle fixed cost / notes |
| --- | --- | --- | --- |
| **Web** | `workloadKind: "web"` | ECS Express Mode service + shared ALB | Always keeps ≥ 1 task running (~$15/mo per web service + ~$25/mo shared load balancer). Avoid splitting web into multiple services unless justified. |
| **Worker (recommended)** | `workloadKind: "worker"`, `mode: "on-demand"` | Self-draining Fargate task definition (no always-on ECS service) + Step Functions Express wake doorbell (`WORKER_WAKE_URL` = state machine ARN) + 5-min EventBridge Scheduler fallback + `jobs_finished` trigger when crons exist | `$0` fixed compute while idle when gated by auto-pausing Aurora + public web traffic; otherwise ~$3/mo per worker for unconditional 5-minute fallback launches (~8,760 starts × 1-minute Fargate minimum = ~146 task-hours/mo). ~1–2¢/hr active; ~10–30s cold start on doorbell wake. |
| **Worker (legacy SQL poll)** | `onDemand.pendingWorkQuery` | ECS Fargate service scaled 0↔1 + Step Functions Express + Aurora Data API + EventBridge Scheduler (`nextWorkAtQuery` required with DB) | `$0` fixed compute while idle; ~1–2¢/hr active; up to ~1 min wake. |
| **Worker (continuous)** | `mode: "continuous"` (or omitted `mode` without `onDemand`) | ECS Fargate service | Allow roughly $15/month per small task including its public address. Show the plan’s total for all tasks before choosing continuous operation. |
| **Scheduled job** | `workloadKind: "cron"` | ECS Fargate task definition + EventBridge Scheduler | `$0` while idle; billed while each scheduled run executes. |

## Databases (Aurora Serverless v2 PostgreSQL)

- **Versions:** Hypervibe sets no default PostgreSQL version. For a new server,
  find the newest generally available major on the
  [Aurora PostgreSQL release calendar](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraPostgreSQLReleaseNotes/aurorapostgresql-release-calendar.html)
  and save it in `database.version`.
- **Shared app cluster (`database.placement: "app"` — default):**
  Environments share one app-owned Aurora Serverless v2 cluster with separate
  databases, logins, and workload credentials per environment.
  - Defaults to **0–2 ACU** with **auto-pause after 600 seconds idle** (`$0`
    compute while paused; storage still billed), no per-environment connection
    cap, deletion protection off, and final snapshot required on removal.
  - Adjust shared capacity once in `databaseServers.aws`.
- **Aurora auto-pause protection for workers:** When `minCapacity === 0` and
  public web services exist, the 5-minute `mode: "on-demand"` fallback checks
  CloudWatch `AWS/ApplicationELB` `RequestCountPerTarget` before launching a
  Fargate task—preventing idle Aurora clusters from waking every 5 minutes.
  Direct doorbell wakes (`states:StartExecution`) and finished crons bypass the
  check and wake the worker immediately. **Tradeoff:** if a private producer
  enqueues work and its direct doorbell wake fails during quiet hours with zero
  public web traffic, the fallback keeps skipping until web traffic or another
  successful wake arrives (there is no guaranteed 5-minute recovery while web
  traffic is zero). Without both auto-pausing Aurora and a public web service,
  the fallback launches unconditionally every 5 minutes (~$3/mo per worker at
  Fargate's 1-minute billing minimum).
- **Dedicated cluster (`database.placement: "dedicated"`):**
  Defaults to **0.5–2 ACU** (does *not* auto-pause). Choose when production
  needs strict isolation, zero wake latency on DB queries, compliance, or
  independent upgrades.
- **Backups & restore:** Aurora automatically backs up the cluster (1-day
  default retention on creation; existing retention preserved). Point-in-time
  restore copies to a separate private writer cluster.

## Storage, domains, security, and setup requirements

- **Object storage (`s3`):** S3 versioning with 30-day noncurrent expiry and
  signed browser uploads by default. Set `autoTiering: true` for S3
  Intelligent-Tiering (automatic instant-access tiers only; delayed archive
  tiers are never enabled; reviewed separately). Enable `automatedBackups: true`
  for daily copies to a separate S3 bucket.
- **Domains & HTTPS:** CloudFront + ACM in front of the public web service
  (estimate includes requests and data transfer). **Zone apex requires Route
  53 or Cloudflare DNS.**
- **On-demand worker requirements:**
  - AWS `mode: "on-demand"` workers **must declare `startCommand`**. Hypervibe
    wraps it in a POSIX self-drain runner that starts the HTTP server on
    `$PORT`, loops `POST http://127.0.0.1:$PORT/_hypervibe/drain` while
    `hasMore` is true (up to 10 minutes / 50 slices), stops the server, and
    exits cleanly so Fargate billing stops immediately.
  - The container image must include `node` or `python3` (standard in Hypervibe
    Node/Python builds).
  - Existing Hypervibe AWS setup (`hypervibe-app-boundary`) already permits
    Step Functions, EventBridge Scheduler, ECS `RunTask`, and CloudWatch
    metrics—zero extra setup permissions needed.
- **Secrets & project state:**
  - Per-service secret scoping (`secrets.<KEY>.services`) creates per-service
    IAM roles directly in the environment plan (no extra setup round).
  - `managementState: "project"` stores OpenTofu state in S3 for teammates.
  - `spendWarning` requires the payer account to activate the `hv-environment`
    cost allocation tag (cannot be activated automatically); dated Cost
    Explorer reports cost up to USD 0.04 per approved run.

## Unsupported capabilities and verification status

- **Currently blocked/unavailable on AWS:** Redis (`cache`), managed queues,
  `releaseCommand` migrations, Cloudflare domain purchase, manual releases
  without a local checkout, and guided Railway data migration (`hv_migrate` can
  only import runtime settings into an existing AWS environment).
- **Live verification status:** OpenTofu generation, IAM scoping, Aurora-safe
  fallback JSONata, CI workflows, storage, domains, and cost estimates are
  verified offline against the pinned `hashicorp/aws` provider. Queue-triggered
  `mode: "on-demand"` workers passed a disposable live AWS run on 2026-12-07
  (`us-west-2`, `3ea0681f`) covering Step Functions Express wake doorbell +
  self-draining Fargate task + Aurora-pause-safe 5-minute EventBridge Scheduler
  fallback across create, update, wake-to-drain job completion, noop plan,
  sibling isolation, logs, and verified teardown (the unrelated web
  failed-release/rollback tail stopped on AWS API throttling). Broader AWS
  features such as custom domains, CI OIDC releases, and spend alerts remain
  offline-verified only—state limits honestly before relying on them.
