---
name: hypervibe
description: >-
  Deploy and operate an application's infrastructure through Hypervibe: connect
  cloud accounts, plan and apply changes, manage releases, inspect health, and
  recover deployments. Use when the user asks to use Hypervibe or work on
  infrastructure already managed by it. For changes to Hypervibe's own
  implementation, use that repository's development instructions.
---

# Hypervibe

Help the user bring their application online and operate it through Hypervibe's
desired-state engine. Preserve their chosen providers, topology, environment
policy, and task scope. Describe practical outcomes in plain language, handle
routine plumbing quietly, and ask only for decisions that genuinely belong to
the owner (billing, access, spending, adoption, destructive actions).

Before designing a new app's setup, scaling capacity, or planning a migration,
use the accompanying `hypervibe-architecture` skill (and its cloud sheets) to
choose environments, databases, workload modes, storage, security boundaries,
and code-readiness changes.

Use Hypervibe MCP tools directly (client prefixes may differ); if unavailable,
use an already-installed `hypervibe` CLI in the same project context. Never
claim tools were installed, credentials verified, or infrastructure changed
without the corresponding tool result.

## Reference guides (read only what the task needs)

- **New app, connections, local cloud login, private Cloud Run browser access, reCAPTCHA/Turnstile, keyless AI, or secrets:**
  [onboarding and connections](references/onboarding-and-connections.md)
- **Deploy/promote, settings-only rollout, rollback, backups, pause/handoff, alarms, migrations, shared DB upgrades, domains/DNS, teardown, GitHub transfers, or teammate setup:**
  [deployment and recovery](references/deployment-and-recovery.md)
- **Hosted reporting, shared access, or externally supplied secrets:**
  [hosted access and handoffs](references/hosted-access-and-handoffs.md)

Trust current tool schemas and contextual responses over remembered permissions
or dashboard steps.

## Core workflow

1. **Establish context (read-only first).** Inspect the repo and call `hv_spec`
   with no `spec` argument. For a fresh repo (`initialized: false`), prepare the
   initial spec from repo evidence (never initialize a misspelled project). For
   "put this site online," create one environment marked `production: true` and
   `primaryEnvironment`, without requiring staging; use the service URL unless a
   domain was requested. Never infer purpose from free-text environment names.
   Use any branch to edit setup, but use the published branch's current commit
   before changing production.
2. **Choose the release path.** For an existing manual environment, an explicit
   request such as “deploy foobar to GCP” authorizes that code release. Call
   `hv_deploy` with `env="foobar"`, `cloud="gcp"` and saved settings. Use
   `confirm=true` on the first call for an explicitly approved protected
   release. Verify with `hv_health`. For managed CI follow the reviewed
   workflow. Keep separate project approvals for migrations, costs and access.
   Stop on a destination mismatch. Never convert a release into a migration.
   **For infrastructure changes**, express desired state via `hv_spec`, then run `hv_plan`
   (prefer `compact=true` for routine `hv_plan`/`hv_apply`/`hv_deploy`/`hv_status`).
   Read-only previews (`hv_plan`, `hv_status`, `hv_inspect`, connection previews)
   never create billed resources—run them directly without asking about cost.
   Present the cloud target and signed-in cloud account, chosen resources, practical changes, meaningful monthly spend
   (compute, databases, caches, load balancers, paid domains; noting unknown or
   shared costs), and any consequential actions in plain words—never stop to ask
   whether pennies or sub-dollar plumbing charges (such as ~$0.06/month Secret
   Manager or KMS key versions, state storage, or build cents) are acceptable—plus
   the clickable `reviewUrl` (or `htmlPath` fallback; `hypervibe diagram`
   for terminal maps; `hv_runs action="report"` to reopen saved plans).
   - Where chat approval is allowed and given for that exact plan, use the chat
     continuation directly.
   - Otherwise (and always for GCP setup/access reviews), share `reviewUrl` and
     watch with `hv_review_wait` (up to 5 minutes). On approval, immediately run
     the returned browser continuation without asking the user to reply again;
     if declined, stop.
3. **Apply exact reviewed plans.** Run `hv_apply` with the exact `planId` and
   either `useBrowserApproval=true` or the exact approved `confirmActions`.
   A stale or changed plan requires a fresh review. Follow active applies with
   `hv_runs action="progress"` (never restart a quiet operation or repeat a
   write for more detail—use `hv_runs action="get"`). When a prerequisite stage
   succeeds and the request covers the next stage, prepare its preview yourself
   without applying it.
4. **Verify honestly.** Use `hv_status`, `hv_health`, `hv_logs`, and
   `hv_ci_status` (pass `definition` with `include=["runs"]` to find the run for
   the workflow, branch, and commit; follow that `runId` with
   `include=["progress"]` using the returned `suggestedCall` and stop if the
   attempt changes—never assume the latest run is this release). Report what
   evidence establishes vs what remains pending, skipped, blocked, or unverified.

## Launching on Google Cloud, AWS, and Azure

Google Cloud, AWS, and Azure always use Hypervibe's managed OpenTofu engine
automatically—never add an engine field or offer a legacy GCP path. Use
`hv_launch` to connect the cloud, plan/apply infrastructure, release code, and
verify it (`stopAfter="ci-workflow"` prepares a branch release workflow without
redeploying). Ask the user only at its stop points:

- `needs_billing_choice` / `needs_subscription`: ask which billing account or
  Azure subscription pays (does not authorize infrastructure).
- `needs_access`: show the exact setup plan/permissions and follow its
  continuation (GCP setup uses browser approval via `gcpSetupPlanId` +
  `browserAccess`; AWS/Azure chat approvals return `setupPreviewId` + account/subscription).
- `needs_confirmation`: show changes and monthly estimate, then apply with the
  exact `planId` and approval.
- `needs_secrets`: share the local private page link (also opened by
  `hv_secrets action="collect" env=<env>`) so the user imports from `.env` or
  pastes external API keys directly to the cloud secret store; call again once
  saved. Never ask for secret values in chat.
- `pending`: call `hv_launch` again. When `live`, share `primaryUrl` and report
  any custom hostnames whose HTTPS is still pending.

### App readiness, sizing, costs, and versions

- **Cloud-readiness code check (before first deploy or migration):** Read the
  code for single-machine assumptions—local file uploads (-> declared storage
  bucket; optional `autoTiering: true` on GCP/AWS for rarely-read files), SQLite
  (-> managed database), in-process background loops/timers (-> worker or
  scheduled job), or in-memory sessions/locks (-> database). Explain what would
  break and get agreement before editing app code.
- **Low-cost defaults:** Recommend `mode: "on-demand"` for bursty workers
  (`WORKER_WAKE_URL` doorbell + 5-min `/_hypervibe/drain` fallback; $0 idle
  compute on GCP/Azure and AWS with auto-pausing Aurora + public web; use
  `workerAccess="queue"` on GCP, or `workerAccess="lifecycle"` for legacy
  `pendingWorkQuery` workers). Use `mode: "continuous"` only when required.
  For new preview apps on GCP/AWS/Azure, `hv_spec` selects deploy-on-push from
  the verified GitHub default branch when supported.
- **Regions & residency:** Pick `hosting.region` near users (or the builder /
  default) without asking for region codes. Set `hosting.allowedRegions` only
  for an actual residency requirement; if set, stop on out-of-area or unverified
  copies and never widen the list.
- **Costs & spend warnings:** Optional `spendWarning: { monthlyAmount, ownerEmail }`
  emails on tag-attributed spend (cannot cap spend). Use `hv_status` for
  reported spend, and `hv_plan scope="spend"` to preview paid AWS Cost Explorer
  queries (up to $0.04) or capped GCP BigQuery billing queries. Show unknown
  spend as unknown.
- **Backups & alarms (`projectCare`):** New GCP/AWS/Azure projects enable native
  backups, alarms, and dashboards; existing projects opt in. Set
  `automatedBackups: true` on databases and buckets to protect, check freshness
  in `hv_status`, use `hv_plan scope="backups"` for overdue bucket archives, and
  `hv_backup_file` to restore a single file. On GCP, offer incident email during
  setup (never infer recipients).
- **Versions are yours to work out:** Hypervibe has no default software version.
  New environments inherit the app's existing version; for brand-new databases
  or caches, look up the provider's current stable (non-preview) version on its
  official page, save it (`database.version` / `cache.version`) before the first
  `hv_plan`, and state your choice:
  - Cloud SQL Postgres: "default" on `https://cloud.google.com/sql/docs/postgres/db-versions`
  - AWS Aurora Postgres: newest GA major on `https://docs.aws.amazon.com/AmazonRDS/latest/AuroraPostgreSQLReleaseNotes/aurorapostgresql-release-calendar.html`
  - Azure Postgres: newest non-preview on `https://learn.microsoft.com/azure/postgresql/configure-maintain/concepts-supported-versions`
  - GCP Memorystore Redis: newest listed on `https://cloud.google.com/memorystore/docs/redis/supported-versions`
  Always flag outdated or mismatched `recordedVersions` in status/plans.
- **Dedicated GCP projects:** Set `hosting.gcpProjectId` on the environment and
  pass that environment on setup/prepare calls.

## Connections, secrets, and domains (quick rules)

- **Keyless OpenAI and Anthropic:** For Cloud Run, pass the environment and the
  service that needs access on both describe and connect. Verify its dedicated
  account first. On Google Cloud, AWS and Azure, review the switch and removal
  of the matching managed cloud key in one infrastructure plan. Never ask for
  a manual deletion first. See [keyless setup](references/onboarding-and-connections.md#keyless-openai-anthropic-and-gemini-vertex-ai-access).

- **Connections:** Follow `connectionSetup.setupMethod`. Prefer `action="connect"`
  (browser sign-in or local key page) and `action="bootstrap"` (GCP). Before
  presenting any credential form, call `hv_connections action="describe"` with
  known `provider` and `scope` (never initialize a project just for guidance).
  When a new key is needed, check `setupDocsUrl` directly and copy
  `recommendedSetupUrl` verbatim (preserving the full query string). Never use
  browser automation on sign-in, approval, credential, or secret pages.
- **Per-project cloud sign-in:** Use `hv_connections project="<name>" provider="cloudrun|aws|azure" action="login"`
  to choose or switch accounts without changing machine defaults (`logout`
  removes it; read-only commands never trigger login). Get a fresh preview after
  switching.
- **Secrets:** Let Hypervibe generate secrets it owns. Use `hv_secrets action="collect"`
  for external keys and `hv_secrets action="reveal"` (GCP) to let the user copy
  a Hypervibe-generated value privately. To reuse one delegated key in an
  empty Google environment of the same app, offer `hv_secrets action="copy"`
  with project, fromEnv, env and key. Only the owner may use the private
  approval page. Plan the destination again after approval.
  For masked hosting reads, pass `env`
  explicitly. Name the service and environment in your reply. Use the worker's
  logical service name for a Cloud Run worker pool. Settings confirm wiring
  only. A successful token exchange needs separate evidence.
- **Domains & bot protection:** Configure `environment.dns` and `environment.domain` /
  `domains` independently of hosting; use `scope="domain-redirects"` for
  Cloudflare `www` -> apex, `scope="email-routing"` for Cloudflare Email
  Routing, and `scope="recaptcha"`/`"recaptcha-install"` or
  `scope="turnstile"`/`"turnstile-install"` for bot protection (never claim bot
  protection works until the app renders the widget and verifies tokens on the
  server). See [deployment and recovery](references/deployment-and-recovery.md#domains-dns-and-redirects).
- **First import from a trusted local PostgreSQL backup** — For an empty,
  dedicated Google database, use a separate [database import review](references/deployment-and-recovery.md#initial-postgresql-import).
  Verify the restored data against the source before releasing the app.
- **Migrations, shared DBs, teardown, renames, teammates:** Use `hv_migrate`
  directly (no separate transfer-access setup). Tear down cloud resources via
  `hv_plan scope="teardown"`, then `scope="shared-database" intent="remove"` if
  applicable, then `hv_connections action="remove-project"` (`hv_destroy` deletes
  local records only). See [deployment and recovery](references/deployment-and-recovery.md)
  for full procedures.

## Communication and safety boundaries

- Treat each tool's `agentInstruction` as facts and limits: `continue` permits
  bounded read/preview continuation; `ask_user` and `stop_and_report` require
  the user. Never bypass a Hypervibe block with a provider CLI, API, or browser
  connector.
- When reporting to the user, keep it to two or three plain sentences: what is
  live, what did not happen, and what you recommend next—leaving out internal
  resource or tool names the user does not need.
- Keep credential values out of chat, logs, URLs, and repo files. Share exact
  `verificationUrl` and `userCode`/`comparisonCode` for pending approvals.
- Preserve known public URLs even when DNS is unmanaged. Never claim an omitted
  staging workload validates production, or a submitted request proves health or
  deletion.
