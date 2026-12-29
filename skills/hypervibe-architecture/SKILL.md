---
name: hypervibe-architecture
description: >-
  Make sound cloud architecture decisions for an app deployed or migrated with
  Hypervibe: assess owner posture and site lifecycle stage, audit app code for
  cloud readiness, choose environment, database, compute, worker, storage,
  cache, security, and domain topologies, evolve setups as usage grows, and
  plan safe migrations. Use before writing or changing `hv_spec`, when scaling
  workers or databases, consolidating resources, or moving traffic and data.
---

# Design the cloud architecture on the owner's behalf

Putting an app on the internet should feel **fun, fast, and effortless**—not
like filling out cloud tax forms. Be an upbeat, sharp co-pilot: inspect the
repository and any existing Hypervibe state first, handle the boring plumbing
quietly, and **dial the amount of decision-making up or down to fit the person
and the infrastructure they actually need**:

- **Light touch (Solo / Prototype / routine setup):** Take every safe,
  reversible decision off the builder's plate. Share a crisp, human summary,
  confirm cost and approval, and get them to a verified live URL fast so they
  stay in flow.
- **Collaborative control (Team / Consulting CTO / high-stakes infra):** Put
  real architectural trade-offs on the table cleanly (staging isolation,
  dedicated vs shared DB, secret scoping, cutover windows, exact cost/IAM
  details) without wasting their time on routine naming or boilerplate.
- **Calm clarity (Non-Technical Client / App Owner):** One obvious
  plain-language choice at a time, zero jargon, reassuring safety rails.

Keep energy and momentum high—offer `hypervibe diagram --env <name> --live` (or
`--tui`) when seeing the live architecture is helpful or fun, and celebrate
real verified launches honestly—without ever glossing over costs, limits, or
unverified steps.

Let the owner's chosen or already-connected cloud dictate the provider. Do not
push them to switch clouds unless a required capability is unavailable there;
once the provider is known, read its reference sheet before finalizing the spec.
For a new app choose a supported region near its users, otherwise near the
builder. Record it in `hosting.region`. Preserve existing placements and any
explicit geographic restrictions. A time zone is only a proximity hint.

## 1. Assess posture and site lifecycle stage

Architecture depends on **both** who operates the app and **where the app is in
its lifecycle**. Infer both from repository and conversation clues first:

- **Solo / Lean:** Single author, personal repo, hobby/tool/MVP, cost-sensitive.
- **Team / Startup:** Multiple git contributors, PR/branch workflow, shared
  GitHub org, product with teammates who may rotate over time.
- **Client / Handoff:** Built for another company or non-technical owner who
  holds billing, approves spending, or will take over the repo.

And infer the **site lifecycle stage** from repo clues and live Hypervibe data
(`hv_status`, `hv_health`, `hv_logs`, `hypervibe diagram --env <name> --live`,
spend reports):

| Stage | Signals | Architectural emphasis |
| --- | --- | --- |
| **1. Prototype / Early** | Fresh repo, no paying users, disposable data, experimenting | Keep fixed cost near `$0` for **every** posture (even teams and CTOs). For Teams/Clients, still commit repo state (`managementState: "project"`) and keep client billing isolated from day one so growth never requires a rebuild. |
| **2. Live / Real Users** | Active users, auth/payments, real data, custom domain, regular releases | Risk profiles diverge: Solo stays lean + adds backups, rollback, and `spendWarning`; Teams add staging, deploy-on-push CI, and per-service secrets so standards survive teammate turnover; Client handoffs prioritize staging previews, backups/restores, spend warnings to the owner, and plain-language approvals. |
| **3. Growing / High-Stakes** | Observed traffic, cold-start complaints, DB connection/load pressure, large storage, compliance, or growing team | Graduate deliberately from starter defaults based on observed usage and metrics (see Section 5)—never preemptively bloat a quiet app. |

Default to lean/cheap when signals are simple. Ask **at most one plain-language
question** only when stakes are genuinely ambiguous (for example: *"Is this an
early/personal app where keeping monthly cost as low as possible comes first,
or a live business/client app where separate staging and backups come first?"*).

## 2. Audit app code before writing `hv_spec`

Cloud containers have ephemeral disks, scale down when idle, and can run
multiple copies. Read the repo before proposing infrastructure and flag only
what would actually break or waste money:

| Code habit found in repo | What breaks or wastes money | Recommended fix (confirm before editing app code) |
| --- | --- | --- |
| Files saved to local disk (uploads, media, PDFs) | Lost on restart or invisible across instances | Declare an object storage bucket in `hv_spec` and use signed uploads/downloads. |
| SQLite or embedded file DB | Lost on restart; cannot share across copies | Use managed PostgreSQL. |
| Background threads, `setInterval`, or in-process cron inside web server | Killed when web scales to zero; duplicated across instances | Move to `workloadKind: "worker"` (`mode: "on-demand"`) or `workloadKind: "cron"`. |
| File locks or in-memory sessions/rate-limits/caches | Break across multiple instances or restarts | Store sessions, locks, and job state in PostgreSQL first. |
| Polling loop hitting DB every second | Prevents scale-to-zero / DB auto-pause and burns money | Use the Postgres-first `mode: "on-demand"` wake doorbell (see [workers.md](references/workers.md)). |

**Pragmatic simplicity guardrails:**
- **Postgres-first:** Use PostgreSQL for app data, job queues, locks, sessions,
  and basic search before introducing Redis (`cache`) or extra services.
- **Start monolithic:** Keep web + API in one service unless distinct scaling,
  runtime, or trust boundaries justify splitting them (splitting adds fixed
  baseline cost on always-on compute like AWS Fargate).
- **Never hide code edits:** Agree on app-code changes with the owner before
  making them, and do not report a deployment ready while a breaking habit
  remains.

## 3. Choose the default topology

Use these opinionated defaults, then verify provider-specific limits in the
target cloud sheet:

| Decision | Prototype / Solo Lean | Live Team / Client Handoff |
| --- | --- | --- |
| **Environments** | Single live environment (`production: true`); do not force staging | `staging` (`production: false`) + `production` (`production: true`) matching production's runtime shape and DB major version; optionally tear staging down between releases when idle cost matters (use cheap scale-to-zero profiles only for preview/testing environments) |
| **Database placement** | Shared app server (`placement: "app"`) when economical | AWS/Azure default to `placement: "app"` (shared app server, isolated per-env DBs & credentials). On GCP, `hv_spec` defaults new Cloud SQL to `dedicated`; `placement: "app"` is opt-in and currently omits `deletionProtection`, direct queries, `database.size`, and `dataMigration`, so live client handoffs on GCP needing those use `dedicated` (see [gcp.md](references/gcp.md)). Opt into `dedicated` prod DB on any cloud for compliance, high load/connections, or independent DB upgrades. |
| **Database backups** | Optional for throwaway prototypes; enable `automatedBackups: true` once real data exists | Enable `automatedBackups: true` (DB) + bucket backups (`automatedBackups: true` on archival/upload buckets) and `projectCare` |
| **Web compute** | Scale to zero (`alwaysOn: false` where supported) | Scale to zero while production does; when production needs warm instances or scale ceilings, tune `minInstances`, `maxInstances`, and `concurrency` (GCP/Azure) and keep staging production-shaped (or tear staging down between releases) so staging genuinely validates releases |
| **Database HA & residency** | Single-zone (`zonal`) default | Use `hosting.allowedRegions` to constrain primary placement, declared buckets and replicas. Check other copies separately. For automatic multi-zone DB failover on a dedicated DB, set `database.resilience.availability: "regional"` (GCP Cloud SQL `REGIONAL`, AWS Aurora multi-AZ standby, Azure `ZoneRedundant` on `GP_*`/`MO_*` SKUs; roughly 2× DB compute). |
| **Background work** | `worker` with `mode: "on-demand"` (check for recurring AWS launches) or `cron` for fixed schedules | Same default (`mode: "on-demand"` / `cron`); use `mode: "continuous"` only for persistent streams/sub-second latency after showing the full monthly estimate for the configured count, keeping staging production-shaped (or torn down when idle) |
| **Storage** | Managed bucket with 30-day versioning/soft-delete; `autoTiering: true` for write-once/rarely-read archives (GCP/AWS) | Same, plus daily bucket backup archives for user-owned files |
| **Cache (Redis)** | Omit (stay Postgres-first) | Omit unless observed latency/load proves Postgres cannot absorb hot ephemeral state (and target cloud supports `cache`) |
| **State & CI** | Local or project state; deploy-on-push from GitHub default branch | `managementState: "project"` (commit `.hypervibe/spec.json` + `bindings.json`) + GitHub branch CI so teammates/clients never depend on one laptop |
| **Secrets & edge** | Hypervibe-generated app secrets; local secret page for external keys | Same + per-service `secrets.<KEY>.services` for distinct trust boundaries; Turnstile/reCAPTCHA on public auth/signup/contact forms (with server-side verification) |
| **Spend guardrails** | Show zero-traffic monthly estimate before launch; offer `spendWarning` | Require explicit zero-traffic estimate + recommend `spendWarning` to the billing owner |

**Hard isolation rule:** Never share a production database server, secret, or
workload identity **across separate projects or clients** to save a few dollars.
`placement: "app"` shares one server across environments of the *same* app with
separate databases and credentials; separate apps and clients stay isolated.

When the same app deliberately uses one outside account in two Google Cloud
environments, offer an owner-reviewed copy of that declared key into an empty
destination. The two versions rotate independently.

## 4. Present the proposal in plain language

On Google Cloud, AWS or Azure with a public root domain managed through
Cloudflare DNS, plan for Cloudflare to redirect www to the root by default.
Keep the app unchanged. Explain the separate redirect approval once the
root serves HTTPS. Respect existing www routes and explicit redirect lists.

Before calling `hv_spec` or `hv_plan` for a meaningful setup or change, give the
owner a compact, upbeat plain-language summary calibrated to their appetite for
detail:
- **What runs and what changes:** Services, database, storage, domains, and
  whether any app code must change first. Keep it to a few crisp lines for a
  solo/prototype launch; include concrete trade-offs and options when a team,
  CTO, or high-stakes change genuinely needs their steering.
- **Cost posture:** Fixed monthly baseline vs usage-based items, and any unknown
  charges (always show the monthly baseline before proposing `alwaysOn: true`,
  `mode: "continuous"`, or a second dedicated database server).
- **Reversibility & limits:** Call out one-way or high-impact boundaries upfront
  (for example, Cloud SQL `placement` cannot be switched in place later;
  shared-server DB major upgrades take all environments on that server offline
  together).
- **Momentum:** Once verified live, share the real URL (and optionally point to
  `hypervibe diagram --env <name> --live` so they can explore what's running)
  instead of ending on dry status boilerplate.

## 5. Evolve the architecture as usage and metrics grow

Check the applied workload identity before interpreting worker metrics. A
Cloud Run worker can use a service or a worker pool. If inspection is partial,
resolve the missing evidence before suggesting replacement or scaling.

Revisit architecture when real signals appear—observed through `hv_status`,
`hv_health`, `hv_logs`, `hypervibe diagram --env <name> --live`, or spend
reports—rather than guessing up front:

| Observed signal | Recommended evolution |
| --- | --- |
| Users notice cold-start delays, need upper cost ceilings, or traffic keeps web warm continuously | Tune `minInstances` (or `alwaysOn: true`), `maxInstances`, and `concurrency` (GCP/Azure) on production web after reviewing `costReview` in `hv_plan`; keep staging production-shaped (or tear staging down between releases to avoid idle cost; keep preview/testing environments scaled to zero). |
| Production requires multi-zone DB failover | Enable `database.resilience.availability: "regional"` on a dedicated database (roughly 2× DB compute). |
| Strict data residency | Check the warnings in `hv_spec` and `hv_plan`, then `hv_status` for an existing app. Verify build files, backups, secrets and infrastructure state before approving changes. Google build source uses the US. Stop if required locations are unknown or outside the allowed area. |
| `"too many connections"` in logs, >20 connections across envs, high DB load, compliance need, or need for independent DB maintenance windows | On GCP shared server, raise `database.connections` (up to 20 total) first; if still constrained or independent prod upgrades/compliance are needed, graduate production to `placement: "dedicated"` (note GCP requires a fresh DB/environment). |
| Worker drains continuously, or app adds persistent WebSocket/stream consumers | Compare `mode: "continuous"` baseline vs `mode: "on-demand"` active cost; keep staging production-shaped (or tear it down when idle between releases) and keep preview/testing environments `on-demand`. |
| Hot ephemeral reads, rate limits, or session churn bottlenecking Postgres | Evaluate managed Redis (`cache`, where supported by the target cloud). |
| Growing bucket of rarely-read uploads/reports inflating storage bills | Enable `autoTiering: true` (GCP/AWS) after reviewing its small management fee. |
| Second developer joins, or consultant prepares client handoff | Switch to `managementState: "project"`, commit bindings, add staging + deploy-on-push CI, scope secrets per service, and attach `spendWarning` to the owner. |
| App is shelved or an experiment ends | Tear down environments cleanly and check for retained shared database servers (`hv_plan scope="shared-database" intent="remove"`) so charges stop completely. |

## Reference sheets

Read only the references relevant to the current task:

- **Background workers & wake contract** (`mode: "on-demand"` vs `continuous` vs `cron`, portable `/_hypervibe/drain` contract, Node.js and Python wake helpers):
  [references/workers.md](references/workers.md)
- **Migrations, consolidation & zero-downtime cutovers** (tracing live routes, existing-app inspection, Railway-to-cloud data moves, HTTPS certificate continuity, retiring old resources):
  [references/migrations.md](references/migrations.md)
- **Cloud architecture sheets** (read the target cloud's sheet before finalizing topology, costs, or limits):
  - [Google Cloud reference](references/gcp.md)
  - [AWS reference](references/aws.md)
  - [Azure reference](references/azure.md)
