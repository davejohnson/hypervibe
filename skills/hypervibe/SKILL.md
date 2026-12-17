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

Help the user bring their existing application to the web and operate it through
Hypervibe's desired-state engine. Preserve their chosen providers, topology,
environment policy, and task scope. Keep shipping fun, human, and low-friction:
describe practical outcomes in plain language, handle routine plumbing quietly,
and put only as much decision-making on the user as fits their role and what
the infrastructure actually needs.

Before designing a new app's setup, evolving capacity as usage grows, or
planning a migration or consolidation, use the accompanying
`hypervibe-architecture` skill (and its target cloud reference sheet) to choose
environments, database placement, workload modes, storage, security boundaries,
and code-readiness changes.

The command names here are Hypervibe's canonical names. Use the corresponding
connected tools as the client exposes them; client-added prefixes may differ.
Use available Hypervibe MCP tools directly. If the integration is unavailable,
an already installed Hypervibe CLI can perform the same authorized workflow in
the correct local project and credential context. Follow the installed client's
setup guidance for a missing connection, or report what is missing. Never claim
tools were installed, credentials verified, or infrastructure created without
the corresponding result.

## Select the relevant workflow

- For a new app, provider access, local cloud login, or application secrets, read
  [onboarding and connections](references/onboarding-and-connections.md).
- For deployment, promotion, changing a setting without releasing new code,
  domains, CI, operational diagnosis, import, destruction, backups, or recovery,
  read
  [deployment and recovery](references/deployment-and-recovery.md).
- For hosted reporting, shared provider access, or a secret supplied by another
  person, read [hosted access and handoffs](references/hosted-access-and-handoffs.md).

Read only the references relevant to the current request. Current tool schemas,
capability results, and contextual instructions supply provider details; do not
replace them with remembered permission tables or dashboard procedures.

## Work through the engine

For “put this site online,” inspect the repository and its existing routes.
Record the chosen environment in `primaryEnvironment`, mark it `production: true`,
and put any requested canonical hostname on that environment. Use the public
service URL when the user has no custom domain. For a preview, record
`production: false` and choose its resources independently. Labels are free
text. Never use words in a label to infer purpose. Preserve existing resources,
hosts and release settings. Referring to an environment as live does not grant
permission to transfer an existing domain or create billable resources.

Choose the settings on the user's behalf. For example, an interactive site
may need always-on web capacity. A short-lived preview can scale down.
For a new preview app on Google Cloud, AWS or Azure, `hv_spec` selects
deploy-on-push from the verified GitHub default branch when GitHub Actions
supports its workloads. Honor an explicit release choice. If the default branch
is unavailable, follow the warning from `hv_spec` and set the verified branch
explicitly once GitHub is connected. Review and approve the planned access
before applying it, then publish the release workflow to activate it.
To rename an environment, use `hv_spec` with
`renameEnvironment: { from: "current-name", to: "new-name" }`. Commit the
updated project spec. Use the new name for Hypervibe commands and spec patches.
The repository's original key continues to identify cloud resources, release
workflows, environment files and secret destinations. A destination that still
owns resources needs its own reviewed teardown before its name can be reused.
Do not require staging for a site that only needs a live environment. If several
existing sites could be the target, use the request and route evidence to
resolve which one before paying for resources or changing traffic.

Use any branch to inspect the app or edit its setup. Before changing production,
use the commit currently published on its configured branch. If another change
lands after preview, update the checkout and preview production again.

1. Establish the requested application and exact repository/environment context.
   Inspect the relevant repository and existing desired state. For a fresh
   repository, `hv_spec` with no arguments may return `initialized: false`; use
   repository evidence to prepare its initial desired state. Do not initialize
   a possibly misspelled project selector.
2. Express infrastructure intent through `hv_spec`, then obtain a plan with
   `hv_plan`. Present the chosen resources, practical changes, costs where known,
   and consequential actions. Share the clickable `reviewUrl` returned with a saved
   plan or test result. The review shows its approval or execution status.
   Also show the plan in chat in plain words. The user may approve in chat or in
   the browser; either way, use the returned continuation. Google Cloud setup and
   access checks are approved in the browser only.
   When chat approval is allowed and the user has approved this exact plan,
   follow the chat continuation without waiting for a browser click.
   Otherwise share the link and call `hv_review_wait` with the returned
   `waitForApproval` fields. Follow its `suggestedCall` while waiting. The agent watches
   for up to five minutes. If the user leaves the review open, stop waiting and
   leave the link available. On a later return, check the same review. When approved, use the
   original command’s browser continuation immediately, without asking the user
   to reply in chat. If the user declines, stop. If the exact review becomes
   unavailable, check its outcome before preparing a replacement.
   Reopening the review checks its status without running it.
   For a terminal resource map, use `hypervibe diagram --plan <plan-id>` (add `--tui` to explore interactively).
   To show an environment's architecture from a checkout, use `hypervibe diagram --env <name>` (add `--live` for live status and health, or `--tui` for the interactive explorer).
   `hypervibe reviews` prints a link to the local library. When the server is unavailable,
   `htmlPath` identifies the saved export. To reopen an older plan, use
   `hv_runs action="report" runId=<planId>`. For a Google Cloud setup plan,
   also supply its Hypervibe `project` and native `gcpProjectId`. Setup
   previews still pending at upgrade can be opened. Earlier versions discarded
   the action list when a preview was confirmed or replaced, so setup plans
   already consumed that way before the upgrade have no browser report.
   Ordinary names and reversible defaults do not need
   another question; billing, ownership, spending, adoption, and destructive
   changes retain their required decisions and confirmations.
3. Apply the exact reviewed plan with `hv_apply`, supplying only its required
   confirmations after authorization. For a recorded browser approval, pass
   its exact `planId` with `useBrowserApproval=true`. A stale or changed plan needs a fresh
   review. When a prerequisite stage succeeds and the requested work includes
   the next stage, prepare its plan yourself and present any changes that need
   approval. Preparing the preview does not authorize applying it.
   Prefer `compact=true` (CLI `--compact`) on `hv_plan`, `hv_apply`, `hv_deploy`
   and `hv_status` for routine work. Costs, changes, warnings and approval
   requirements still apply. For access history, read full `hv_status`. For
   detailed receipts use `hv_runs action="get"` with the saved run ID.
   Never repeat a write to get more detail.
   To follow a local operation, use `hv_runs action="progress"` with its
   `runId`. If missing, find the latest apply with `planId` or list runs for
   the project and environment. Match the attempt to the original command.
   Use the returned `suggestedCall` to wait for changes while the operation runs.
   Report new information only. Never restart a quiet operation or read
   internal files for progress. A local run can be one part of a larger
   operation. Check the original result before reporting completion.
4. Verify with the appropriate Hypervibe status, health, logs, or CI commands.
   For GitHub Actions, find the run for the requested workflow, branch and
   commit with `hv_ci_status include=["runs"]` and its `definition`. Follow
   that exact `runId` with `include=["progress"]`. Use its `suggestedCall`
   to wait or read a failed job's logs. Stop if the attempt changes. Never
   assume the latest run belongs to this release.
   Report what the evidence establishes and what remains pending or unchecked.
   A successful request is not proof of a healthy deployment or a tested restore.

For a dedicated Google Cloud project, set `hosting.gcpProjectId` on the target
environment or pass `gcpProjectId` when `hv_migrate` proposes it. Use that
environment name on setup and preparation calls. Other environments can keep
their existing repository connection.

Google Cloud uses OpenTofu as its only infrastructure engine. Select
`hosting.provider: "cloudrun"`; Hypervibe chooses the engine automatically. Do
not ask the user to choose an engine or offer a legacy GCP path. `hv_launch` connects GCP, creates or updates the Cloud Run services, Cloud
SQL database, storage buckets and custom domain in reviewed rounds, releases
the committed local code and verifies it. Ask the user only at its stop points:
`needs_billing_choice` (ask which billing account should pay; the choice does
not approve infrastructure or permissions), `needs_access` (show its saved OpenTofu setup plan and exact permissions,
then follow the returned continuation. A Google Cloud browser approval uses its exact
`gcpSetupPlanId` and `browserAccess`), `needs_confirmation` (show the changes and estimated
monthly cost, then return the exact `planId` after browser approval or supply
`confirmActions` for the changes the user approved directly) and `needs_secrets` (keys only
an outside service issues, such as API keys: a local page is open with a link to
each key's page, and one-click use of a value already in `.env.<env>` or the
shared `.env` (never shown); share the link and call again once they are saved). Declare
such keys in the spec's `secrets` (ownership not `hypervibe`); never ask for
their values in chat. `hv_secrets action="collect" env=<env>` opens the same page
for any missing key, on GCP or AWS. Call `hv_launch` again after `pending`.

For masked hosting settings, pass the exact environment to `hv_secrets`.
Use the service the user named. Otherwise omit `service` so Hypervibe selects
the only deployed service or the unique web service. If several remain,
ask the user which listed service to check and wait for their answer.
Name the selected service and environment in every update, result or error.

For Google reCAPTCHA assessments declare just `siteKeySlot`. Verify the key
with `hv_plan scope="recaptcha"`, then review `hv_plan scope="recaptcha-install"`.
Only apps that declare `legacySecretSlot` need a separate private read approval.
See [Google reCAPTCHA for a website](references/onboarding-and-connections.md#google-recaptcha-for-a-website).

For a declared Cloudflare Turnstile widget, use `hv_plan scope="turnstile"`,
then `hv_plan scope="turnstile-install"` the same way. Never report bot
protection as working from setup alone: the app must show the widget and verify
each response on its server. See [Cloudflare Turnstile for a website](references/onboarding-and-connections.md#cloudflare-turnstile-for-a-website).

When the user needs a secret Hypervibe generated (for example to give another
app access), use `hv_secrets action="reveal" env=<env> key=<KEY>`. It opens a
local page where they copy it; the value is never returned to you, so do not
ask them to paste it into chat or send them to the cloud console. Google Cloud
only for now.

This describes implemented GCP commands, not a verified complete journey on every
cloud. Full launch, migration and recovery need evidence for the actual installed
release and requested scope. Never infer support from a command name or a successful
infrastructure step. `hv_launch` supports Google Cloud, AWS and Azure; follow the cloud-specific stop points below.
When launch reports `live`, share its `primaryUrl` if present. Tell the owner
which hostnames still need HTTPS and follow any pending domain step first.
For an existing cloud environment, `hv_launch stopAfter="ci-workflow"` prepares
its branch release workflow without deploying the app. Wait for the exact Google
CI access review in the browser when requested, then review the generated files.

Before the first spec for an app, and before moving one to Google Cloud, AWS
or Azure, read its code for habits that only work on a single always-on
machine. These clouds give the app no lasting disk, stop it when idle and may
run several copies. Tell the user in plain language what would break and the
change needed, before deploying:

- Files saved to a local folder (uploads, media, generated reports) are lost on
  restart. Store them in a bucket declared in the spec.
  For a bucket whose files are rarely read again, `autoTiering: true` on that
  storage entry (Google Cloud and AWS only, off unless set) lets the cloud move
  unread files to cheaper storage and back when read. Files stay instantly
  readable; the cloud charges a small management fee instead of read fees. The
  plan explains the change and asks for its own approval.
- A SQLite or other file database is lost the same way. Use the managed
  database.
- Work started in the web process (background threads, in-process schedulers,
  timers) stops when the app goes idle. Move it to a separate worker that
  takes jobs from the database, or to a scheduled job.
- File locks and in-memory sessions or caches do not hold across copies. Use
  the database for locks and sessions.

These are changes to the app's code, so make them only with the user's
agreement. Do not present the deployment as complete while one remains.

Before launch, show the zero-traffic estimate in `hv_plan` or `hv_launch`, its
reference region, shared charges and unknown costs. On Google Cloud, AWS and
Azure, an owner can set `spendWarning: { monthlyAmount, ownerEmail }` on an
environment. Confirm the amount, recipient and native billing access with the
owner. The warning emails on actual or forecast monthly spend attributed to the
environment tag. It cannot stop spending. AWS requires that cost allocation tag
to be active. Shared and untagged charges can continue separately. After launch
use `hv_status` for the reported spend, usage cutoff, projection and change
where available. On Google Cloud, a connected native BigQuery export uses
`billingExport.table` and `billingExport.maximumBytesBilled`. Preview its
query with `hv_plan scope="spend"`, show the scan cap, and apply only the
approved plan. Reapply that same plan if its query is pending. Status reads
the saved result. For a dated AWS report, use the same spend plan to review
up to four paid Cost Explorer requests. Show the account, tag and USD 0.04
maximum before approval. An unknown amount must be shown as unknown.

Keep running costs low by default. For bursty background queues on Google Cloud,
AWS and Azure, recommend `mode: "on-demand"` on `workloadKind: "worker"` (it
sleeps at `$0` fixed compute when idle on GCP, Azure, and AWS with auto-pausing
Aurora + public web—or ~$3/mo on AWS when the 5-minute fallback runs
unconditionally—wakes within seconds via the injected `WORKER_WAKE_URL`
doorbell, and runs a 5-minute fallback check against `POST /_hypervibe/drain`;
on AWS with auto-pausing Aurora and public web, quiet periods with zero web
traffic skip the fallback to preserve database auto-pause). Use `mode: "continuous"` only when the worker must
listen continuously. Show the monthly ballpark for the whole worker count,
especially outside production. Use the plan's estimate once per worker service.
Keep shared costs separate from per-environment costs and actual spend.
Existing specs using `onDemand.pendingWorkQuery`
(one read-only `SELECT count(*)` polled once a minute) remain supported. See
the `hypervibe-architecture` skill (`references/workers.md` and its cloud
reference sheets `gcp.md`, `aws.md`, `azure.md`) for the portable drain
contract, timeouts and pricing cliffs.

To check Google Cloud worker permissions, use `hv_connections` with
`provider="cloudrun"`, `action="prepare"`, the project and environment, and
`workerAccess="check"`. Queue-triggered `mode: "on-demand"` workers use the
least-privilege `workerAccess="queue"` add-on (Cloud Tasks API and queue admin);
legacy SQL-count workers (`onDemand.pendingWorkQuery`) use
`workerAccess="lifecycle"`.

To move a Railway app's data to Google Cloud, use `hv_migrate`; it needs no
separate preparation. Do not run the `hv_connections` `migrationAccess` modes
(`empty-transfer-slot`, `restrict-app-access`, `verify-copy-access`,
`verify-export-file-access`, `prepare-bucket-copy`) for a migration:
`hv_migrate`'s copy does not use what they create, and what they create is
protected and has no removal command yet. Run one only if the user asks for
that mode by name.

Use `hv_migrate` with `inspectSource=true` to review one query of the running
Railway PostgreSQL database. The connection needs its pre-registered SSH
identity and trusted host keys. Show the saved action before applying it.
The result includes the server version, user-table count and estimated live
rows. The destination can be on any cloud or can be undeclared. When a Railway
source already records its PostgreSQL major version in `database.version`,
`hv_migrate` uses that recorded version directly without requiring SSH
inspection.

`hv_migrate` proposes an OpenTofu-managed Google Cloud environment for a new
destination. At `needs_setup_approval`, show the destination or database version change. After approval, use the returned `confirmSetup` with the displayed inputs to save it. Continue after `setup_saved`. An empty migration that reaches its first release asks for `confirmRelease`.
For an existing AWS destination, only runtime settings can be imported. At
`settings_ready`, report the count and prepare the suggested infrastructure plan
for review. Applying it requires separate approval. Data and traffic stay in place.
Guided migration to Azure is unavailable. Copying a Railway database and Railway
buckets into Google Cloud was run live once (2026-11-26: a small production
database and a bucket of about 200 files, copy and check only); the final
cutover and large data have not been run live, so say so before relying on it. Before asking for approval of a
copy, tell the user in plain words what the approval text says: while a copy job
runs, the access it needs to the source is held in a temporary secret in the
Google Cloud project, which the app there could read, and Hypervibe deletes it
when the job ends. A fresh comparison (`verifyOnly`) of a private Railway
database is refused; the copy's own check is its proof. Historical receipts
record what matched at the time of the copy. Report these limits before
requesting a maintenance window.

New AWS, Azure and Google Cloud projects use `projectCare` for native backups,
alarms and dashboards. Existing projects opt in. Review alarms and PostgreSQL
backups (`database.automatedBackups: true`) in the environment's infrastructure
plan. Check alarms on demand with `hv_status`. On Google Cloud,
[offer incident email](references/deployment-and-recovery.md#monitor-an-environment-with-native-cloud-alarms)
during setup or when an existing app has no choice recorded. Never infer a
recipient from sign-in or billing. Budget emails require a separate
`spendWarning`. When GitHub branch discovery was deferred, connect the
repository and retry `hv_spec` with an empty patch.

For uploaded files, set `automatedBackups: true` on the buckets the owner
wants protected. After launch, use `hv_status` in the same environment to check
the latest database recovery point and the last completed copy for each
requested bucket. Report unknown freshness. If a file backup is overdue or
unverified, review the schedule and archive with `hv_plan scope="backups"`
and get separate approval for changes. A recovery point does not prove a
successful restore. Scheduled isolated restore drills are unsupported.
After migration, the destination settings govern ongoing backups.
Keep the source archive for earlier recovery points.
To recover one file, use `hv_backup_file` to list available dates, browse the
original files for the chosen date, and download the file to a new local path.

For Railway-to-Google cutover with SendGrid Inbound Parse, show the exact receiving mailbox and its current handoff. A direct Railway callback keeps the source needed even after the web hostname forwards. Review the existing route with its security settings intact. Once a callback moves with the public hostname, include its downtime in the maintenance window and verify delivery again after cutover.

At `needs_cutover_approval`, show the steps and maintenance window. After the
user approves, pass `cutover=true` and `confirmCutover=true`. Hypervibe verifies
the pause and the final copy, finishes the target release, then forwards traffic.
Resume a pending release or traffic move with the same approved cutover. If
the source pause or destination changes, show the replacement copy for approval
before using `refreshData=true`. Scheduled backups run independently of cutover.
Review the cutover using the destination's deployment settings.

For a rehearsal that must stop after the data copy, use `hv_migrate` with
`from`, `to` and `copyOnly="preview"` for an existing Google Cloud destination.
Review the selected database, buckets, replacement, temporary access and costs.
After approval set `copyOnly` to the returned `confirmCopyOnly` value. Stop at
`copied` and report the verification results. A retry or refresh needs a new
preview and approval. Keep this option separate from the full migration flags
below, which can import settings and release the app.

For a full migration the workflow also stops at
`needs_secret_import` and `needs_copy_approval`. The source keeps serving.
After a verified copy, retrying a pending release uses its reviewed commit. A completed release returns its recorded URLs. When an older copy has no recorded release commit, review the proposed commit and retry with the displayed `confirmRelease`. Pass
`refreshData=true` only after the user approves copying again, and
`verifyOnly=true` to compare the source and the copy (row counts, per-table
content checksums and downloaded file contents). Copy and verification read the
selected objects across providers, which can incur transfer charges. A previous
file receipt without byte verification requires a reviewed refresh before release
or cutover. `hv_plan scope="infrastructure"`/`hv_apply` and
`hv_deploy` remain available for individual steps. Google Cloud, AWS and Azure
always use the managed OpenTofu engine, and `hv_plan` routes to it by default;
there is no engine setting, so never add one to a spec or ask the user about it.
Resources reported as unsupported stay blocked; do not work around them.

When adding PostgreSQL, let `hv_spec` record the defaults. A new standalone
Cloud SQL instance gets micro capacity and deletion protection on.

**Versions are yours to work out.** Hypervibe has no default version for any
software it sets up, because versions change constantly. This is a general
rule, for every provider and every kind of software:

- Something new in an app that already runs that software follows the app.
  A new environment gets the version the app's existing environments record;
  do not pick a different one.
- For something brand new, find the provider's current stable version on the
  provider's own page, save it in the setup
  (`database.version`) and tell the user which you chose. Do not ask the user
  to pick, and do not take the newest version a provider lists: it can be a
  preview. Do this before the first `hv_plan`; a plan that still lacks a
  version stops and says so.
  The pages for PostgreSQL: Cloud SQL, the version marked "default" on
  https://cloud.google.com/sql/docs/postgres/db-versions; Aurora on AWS, the
  newest generally available major on
  https://docs.aws.amazon.com/AmazonRDS/latest/AuroraPostgreSQLReleaseNotes/aurorapostgresql-release-calendar.html;
  Azure, the newest version not marked preview on
  https://learn.microsoft.com/azure/postgresql/configure-maintain/concepts-supported-versions.
  For a Redis cache on Google Cloud, save the newest version listed for
  Memorystore for Redis on
  https://cloud.google.com/memorystore/docs/redis/supported-versions as
  `cache.version` (for example `"7.2"`).
- Question old or mismatched versions whenever you see them, in a setup, a
  plan or a status. If an app runs something behind the provider's current
  stable version, or its environments disagree, say so and propose the fix.
  `hv_status` and `hv_plan` list what every environment records as
  `recordedVersions` (`null` means none is recorded) and warn when
  environments disagree. Hypervibe does not know the provider's current
  version, so checking whether the app is behind is yours to do.

On AWS and Azure, new production and staging databases share one app-owned
server, at the version you chose for the first one. Each environment gets its own database,
login and workload credential. Change shared capacity once
in `databaseServers.aws` (Aurora capacity units and idle delay) or
`databaseServers.azure` (server SKU and storage in MiB). The next infrastructure
plan shows the shared change. To give an environment its own server, set
`database.placement` to `dedicated`. Existing declarations keep their previous
settings. If production already owns a dedicated server, staging cannot join
it. Ask the owner before selecting a separate billable server for staging.

New dedicated Cloud SQL databases record `database.appAccess: "database-only"`.
The app can migrate its schema and its logins have no server administration
rights. To apply that policy to an existing dedicated instance, set the field
with `hv_spec`, then review and confirm `database-access:postgres` in the
environment's plan. The change preserves the active password and removes
public access to the app database. An on-demand worker keeps its read access.

An app whose environments use `database.placement: "app"` on Google Cloud shares
one database server. Tearing down an environment removes only its own database;
the server keeps running and keeps costing money until it is removed on its own
with `hv_plan project="<name>" scope="shared-database" intent="remove"` and
`hv_apply`. That takes two rounds (turn off deletion protection, then run the
same `hv_plan` again and delete), each confirmed by the user, and is refused
while any environment still has a database on the server. Offer it when a
result says the server is still running and billed; never delete it another way.

That server has one PostgreSQL version for all of the app's environments. When
an environment on it needs a newer one (for example to receive a database moved
from another host), set that `database.version` with `hv_spec`; the next
`hv_plan` shows one step that upgrades the whole server in place. Tell the user
which environments it names, that they are unavailable for up to an hour
(about 45 minutes on the smallest server), and that it cannot be undone, and apply it only with their
confirmation. Never give one environment a server of its own just to get a
different version: environments on different versions stop testing the same
database.

Each environment's database on that server accepts 5 connections at once unless
its setup says otherwise. An app with a web service plus a worker or scheduled
jobs usually needs more: "too many connections" in its logs means the cap was
reached. Set `database.connections` (up to 20) with `hv_spec`, then `hv_plan`
and `hv_apply`; the app does not restart. The server is the smallest size and
has room for 20 across all of the app's environments. AWS and Azure do not cap an
environment's connections; there the shared server's size is the limit.

Changing database placement (`placement: "app"`, `dedicated`, or `database.hostEnvironment`)
on an already-provisioned Cloud SQL database is not supported in place; choose the
placement when creating the environment (or provision a fresh environment).

To tear down an OpenTofu-managed environment on Google Cloud, AWS or Azure, run
`hv_plan project="<name>" env="<env>" scope="teardown"`. If another environment
still needs it, resolve the dependency first. For example, verify traffic has
moved or finish the data copy before clearing the old reference with `hv_spec`.
Plan again and get approval for the returned `confirmActions` before applying.
Teardown removes the reviewed resources in that environment,
removes it from the spec, and deletes its `hypervibe-release-<env>.yml` workflow
locally (commit and push that cleanup so GitHub stops running it). On AWS the
database keeps a final snapshot by default; pass `deleteFinalSnapshot=true` on
teardown (or on a follow-up teardown plan after the environment has left the
spec) to delete that snapshot too. Once every environment (and on Google Cloud
any shared database server) is torn down, remove Hypervibe's cloud project setup
with `hv_connections action="remove-project"` (preview first, then confirm with
the returned `previewId` and `confirm=true`):

- Google Cloud: `hv_connections provider="cloudrun" action="remove-project" project="<name>" gcpProjectId="<id>" adminAuth="default"` deletes a Google project that Hypervibe bootstrap created (including its container image repository, build bucket, Hypervibe project-state bucket and logs) and removes Hypervibe's saved connections for it.
- AWS: `hv_connections provider="aws" action="remove-project" project="<name>" awsAccountId="<12-digit-id>"` removes Hypervibe's IAM roles, policies, local user/key and unused GitHub sign-in while keeping database snapshots.
- Azure: `hv_connections provider="azure" action="remove-project" project="<name>"` signs in, previews, then confirms with `azureSubscriptionId`, `previewId` and `confirm=true` to remove the resource group, Key Vault, deploy app and roles.

`hv_destroy` deletes **local Hypervibe records only** and never touches cloud
resources; always use `hv_plan scope="teardown"` and `hv_connections action="remove-project"`
to delete live cloud infrastructure.

For read-only questions, use read-only commands without editing desired state or
adopting infrastructure. Use `hv_inspect` for provider forensics; `hv_import`
requires explicit intent to adopt and the exact reviewed mapping.

To recover PostgreSQL data in a managed cloud environment, set
`database.restoreCopy.at` to the requested time and review the normal plan.
For a standard Google Cloud backup, `database.restoreCopy.backupRunId` selects
the run instead. Explain that the separate server contains every database on
the source and incurs charges until removed. Keep app traffic on its existing
database unless the user separately asks to switch it.

## After a GitHub rename or transfer

Open the new origin with the published settings and bindings. A Google Cloud
project with private records needs its original computer, local infrastructure
state and verified release history. Preview with `hv_spec`, the project name and
`githubTransfer: { from: "previous-owner/repo" }`. GitHub must still resolve both
names to the same repository and confirm administrator access. Moving a recorded
project requires matching Google release history. Show the repository ID, old
and new names, settings edit, Google projects, project sign-in status and every
local connection whose scope will move. A saved preference does not verify an
active sign-in. Get approval for that exact list before
repeating with the returned `confirmation` in `githubTransfer.confirm`.

Publish the settings change for teammates. With shared state, each computer
verifies the transfer independently. Keep the original state bucket names and
release evidence.
This does not change Google sign-in, cloud resources or deployment permissions.
For a shared Google release identity, use `hv_launch` with
`stopAfter: "ci-workflow"` for one existing branch environment per Google
project. Review the old and new repository names, unchanged numeric ID and
published workflows in each access plan. Obtain separate approval for each
Google rule change before relying on releases from the new repository name. This step
stops before app deployment.

## Moving to another computer

Clone the project repository and connect GitHub and the project’s cloud account
using your own credentials. Hypervibe reads the project settings and resource
IDs from the committed `.hypervibe/spec.json` and `.hypervibe/bindings.json`.
For a new GitHub-linked GCP, AWS or Azure project, review the state storage and encryption key
in the first ordinary `hv_plan`, approve the displayed actions with `hv_apply`,
then plan the application. Commit the generated bindings after the first apply
and whenever a new state partition is recorded. A teammate can then plan and
apply with their own verified project cloud access.

For an existing app using local state, set the environment’s
`hosting.managementState` to `"project"` with `hv_spec` on the installation holding
its existing infrastructure state. Review setup and the following state transfer
as separate plans. Commit the resulting bindings after transfer. The original
files stay on that computer. The project pays its provider for storage,
retained versions and applicable encryption key usage. Personal credentials
and the Hypervibe database stay local.

## Domains and DNS

Select `environment.dns` independently of hosting: Cloudflare, Google Cloud DNS,
Amazon Route 53 or Azure DNS. Use an existing zone with its exact provider ID,
name and account/project/subscription scope, plus a verified connection. Infer
routine choices from existing evidence; never infer ownership from a name match.
Plan DNS through `hv_plan`, apply its saved stage, and plan again to continue the
consumer workflow. Hypervibe manages OpenTofu privately; no separate installation
or direct record-writing workaround is needed.

On Google Cloud, AWS and Azure, use `environment.domain` for the canonical
hostname and list additional names under `environment.domains`. Infer the
destination services from the app and its routes. For a website and a separate
API in the same environment the agent can record:

```json
{
  "domain": "example.com",
  "domainService": "website",
  "domains": [
    { "domain": "api.example.com", "service": "backend" }
  ]
}
```

Use the actual service names from the project. Additional hostnames inherit
the primary service unless they specify their own. When the environment has
one public web service, the hostname needs only its name. Each name has its
own DNS selection and HTTPS status. For an existing user-owned domain, start
with the requested hostnames. On `needs_dns`, save the connected zone selection
for every returned hostname (`hostnames` when batched, otherwise `hostname`) in
one `hv_spec` update, keeping the other routes, and continue. Pending DNS
changes for multiple hostnames are batched into one reviewed plan while still
verifying each hostname separately. Ask the user for access or a choice only
when discovery needs it.

For a public root such as `example.com` with Cloudflare DNS, leave `www`
out of the serving hostnames unless the owner wants it to serve a site.
Hypervibe defaults to a permanent redirect from `www.example.com` to
`https://example.com` at Cloudflare, keeping the path and query. Leave the
app alone. Once the root serves HTTPS, follow the suggested
`hv_plan scope="domain-redirects"` for the same project and environment.
Show the exact DNS and redirect changes and obtain approval before `hv_apply`.
Recheck the plan and verify the public redirect before saying both names work.
If www already carries traffic, explain the conflict and ask before changing it.
An explicit `domainRedirects` list replaces the default. Use `[]` to opt out
and review removal in that same scope if a redirect was already applied.

AWS uses CloudFront in front of the existing public web service. The estimate
includes requests and data transfer. A zone apex on AWS requires Route 53 or
Cloudflare DNS. Azure publishes the route before it can issue its free managed
certificate. Explain the possible HTTPS interruption if that hostname already
serves a site. Show the current and proposed destinations for a traffic change.
For a running app with HTTPS still pending, use `hv_plan` to check progress and
apply any remaining reviewed changes. Share the custom URL once it is serving.

SendGrid records wait for an observed domain authorization. For an existing, unambiguous traffic record,
the agent can save the proposed native ID and its current public targets, then
show the exact traffic change for approval. Conflicting record types or several
competing routes require separate review. Verification values stay private.
DNS ownership state currently requires the installation that managed the
records. Project-owned DNS state for teammates is tracked in
[the DNS ownership issue](https://github.com/davejohnson/hypervibe/issues/953).
One exception: the record of an address moved from another host to a Google
Cloud environment with `hosting.managementState: project` is shared through the
project's cloud storage, so a teammate's installation can plan that environment
and stop the forwarding. This is not yet verified against a live account. With
`managementState: local` it still needs the original installation. If
Hypervibe says this computer's record differs from the shared copy, ask the
user which to keep and pass their answer as `sharedRecord` on
`hv_plan scope="domain-handoff"`; never choose for them.

After a hostname serves HTTPS directly from Google, `hv_plan scope="domain-handoff" retireForwarder=true` reviews removal of its unused Cloudflare Worker script. Use this when the user requests cleanup. Hypervibe verifies the script, its callers and routes before deletion.

For SendGrid, read the capability evidence in `hv_inspect({})`. The October 15,
2026 Email Logs check covered one account search and one message timeline.
Sender, domain and webhook writes remain live-unverified.

Defaults are public DNS, required HTTPS, proxy off and no wildcards; preserve
existing DNSSEC and CAA policy. Required security settings block when evidence
is missing or unsatisfied. Zone creation, DNSSEC/registrar changes, automatic CAA
policy edits, private DNS and wildcard workflows are unavailable. For declared
Cloudflare Email Routing (`email.forwarding`), use `hv_plan scope="email-routing"`
to manage DNS activation, destinations, alias rules and catch-all through
OpenTofu (accepting Cloudflare's verification email for any new destination
before planning rules; offline pinned-provider coverage only, live unverified).
SendGrid email on Google Cloud, AWS and Azure remains blocked. A pending
certificate is not a completed deployment.

All four DNS backends have pinned-provider configuration and local lifecycle
coverage. Their installed live apply, propagation and teardown remain unverified;
describe that gap rather than claiming a proven live path.

## Present the next step accurately

- Follow `connectionSetup.setupMethod`. Use sign-in, existing native access,
  bootstrap or a private reference when indicated. Only `manual` and
  `prefilled` select a credential form. Verify a saved connection first.
  A failed check alone is no reason to request a new key.
- If a provider credential form needs setup guidance, request it through
  `hv_connections action="describe"` with the known `provider` and `scope`, plus `project` only
  when already initialized. Generic provider discovery is not completed scoped
  setup.
- Only when a new key is needed, check the public guide at `setupDocsUrl`
  for that key type. Read it directly, without searching or fetching the form.
  Lead with one clickable `recommendedSetupUrl` and the remaining choices.
  Preserve the entire query string, including name and description, unless
  current provider docs confirm a newer official HTTPS form or better prefill
  for exactly the same permissions and scope. Never guess parameters or put
  secrets in a URL. [If a link or field fails](references/onboarding-and-connections.md#checking-a-key-form),
  recheck the guide before offering a correction.
- Share the exact `verificationUrl` and any `userCode` or `comparisonCode`
  for pending approvals. Leave approval, credential and secret forms to the person. Never use
  browser automation to open, inspect, fill or submit them. Run Hypervibe's
  sign-in or private entry command when requested. Its local `url` is separate
  from the issuer's `recommendedSetupUrl`. Use `keySetup` for known app keys.
  A missing checkout secret does not mean a personal token is needed. Check
  existing access and share the returned `workflowAccess` review link only
  when both repositories are private.
- Prefer provider-owned bootstrap and local authentication when offered. Perform
  the agent's supported setup work; leave browser consent, MFA, payment details,
  and ambiguous account or billing choices to the user.
- To choose or switch a personal cloud login, run
  `hv_connections project="<name>" provider="cloudrun" action="login"`.
  Use `aws` or `azure` for those clouds. Share the returned sign-in link in
  chat (it shows the project and expected account before redirecting to the
  cloud), then call again once the person finishes. Each project remembers its
  choice on this computer. Never ask for a password or change the machine's
  default account. After a switch get a fresh preview. Read-only commands such
  as `hv_status` and `hv_health` never start a sign-in; they say one is needed,
  and this command provides the link. A sign-in for a chosen account is saved
  encrypted on the computer and renewed without a browser. `action="logout"`
  deletes it. AWS asks for a new sign-in after its console session ends, 12
  hours by default.
  [Working with two accounts](references/onboarding-and-connections.md#two-google-accounts-on-one-computer)
- GitHub: `hv_connections provider="github" action="connect"` is a browser
  sign-in. Show the short code and link it returns; the person approves and
  chooses repositories, then call it again. Repository sign-in needs no
  personal token. Only when `connectionSetup` requests a separate
  `read:packages` key for Railway to pull a private image, share the
  prefilled link and run its exact command
  (`hv_connections provider="github" action="connect" role="packageReadToken"`);
  the person pastes the key on the local page it opens.
- SendGrid, Railway and Cloudflare: `hv_connections provider="sendgrid"`,
  `provider="railway"` or `provider="cloudflare" scope="<domain>"` with
  `action="connect"` opens a local page that links to the provider's key page.
  The person pastes the key there; Hypervibe checks it and stores it encrypted.
  Share the returned link and call again when they finish. Do not ask them to
  put these keys in `.env`; a key already kept in a private file still works
  through `credentialsRef`.
- AWS: `hv_connections provider="aws" action="connect"` opens one AWS sign-in;
  the person approves the listed changes on that page. Hypervibe picks the region
  and account; do not ask. If AWS shows "400 Bad Request", it is an expired AWS
  session in that browser: tell them to click "Sign out of AWS" on the page and
  sign in again. `hv_launch` runs the selected environment end to end: it opens
  that sign-in when access is missing (or reuses the account's access), stops at
  `needs_confirmation`, and builds, creates and checks the app in one reviewed
  plan. Branch releases use
  the installed Hypervibe CI runner, applied native bindings and the workflow
  generated by `hv_launch`; verify the deployed workflow with `hv_ci_status`.
  The new AWS/Azure path still needs live qualification; do not claim it has
  deployed until the run and `hv_health` confirm that environment.
- Azure: `hv_connections provider="azure" action="connect"` opens one Microsoft
  sign-in (the page names it "Microsoft Azure CLI"; nothing to install) and the
  person approves the listed changes there. Hypervibe picks the region; ask only
  which subscription pays when it reports several. `hv_launch` runs the selected
  environment end to end: it opens that sign-in when access is missing, stops at
  `needs_subscription` (ask which subscription pays, then pass `azureSubscriptionId`)
  and `needs_confirmation`, and builds, creates and checks the app in one reviewed
  plan. Branch releases use
  the installed Hypervibe CI runner, applied native bindings and the workflow
  generated by `hv_launch`; verify the deployed workflow with `hv_ci_status`.
  The new AWS/Azure path still needs live qualification; do not claim it has
  deployed until the run and `hv_health` confirm that environment.
- When AWS or Azure setup asks for approval in chat, show the account or
  subscription, proposed access and cost. When the person approves, return the
  `setupPreviewId` and target from that preview as instructed. If the command
  asks for approval again, show the current preview before continuing.
- Choose routine settings and state them. For a new app, set `hosting.region`
  near the intended users when known, otherwise near the builder. If neither is
  known, let `hv_spec` use its local time zone hint or the cloud default.
  Keep existing placements. Only set `hosting.allowedRegions` for an actual
  restriction. Never ask the person to pick a region code.
  If every copy must stay in an area, check the data residency warnings
  before setup, importing secrets or deploying. Stop and explain any
  out-of-area or unverified copy. Never widen the allowed list to proceed.
- Read each result's `agentInstruction` as facts and limits, then decide. It
  says what is safe without the person (`continue`: the next call only reads,
  or its changes get their own review) and what is not (`ask_user`,
  `stop_and_report`: a retry, a different path or a missing input needs them).
  Within those limits, use the conversation, the project's rules and your own
  engineering judgement: carry on when that serves what the person asked for,
  check first when something in the conversation says to. When you do report,
  say in two or three plain sentences what is live, what did not happen and
  what you recommend, and offer to do it. Leave out resource names, tool names
  and internals the person does not need to act on. Continue independent,
  authorized steps through their own
  reviewed plans. When action from the owner is necessary, name the affected
  resource, the consequence and the decision or manual step they can take.
  Reuse an existing decision within its scope. Resume the blocked operation
  only through its permitted continuation. Never bypass its controls through a
  provider CLI, API or another connector.
- Keep credential values out of chat, logs, URLs, and repository files. Use the
  returned safe local reference or private handoff flow. Ask only for external
  secrets the current plan actually requires; let Hypervibe generate secrets it
  owns.
- Distinguish succeeded, failed, skipped, pending, and blocked work. Preserve
  known public URLs even when DNS is unmanaged; identify environment and endpoint
  source. Do not claim an omitted staging workload validates production.

This skill supplies workflow guidance. Hypervibe's schemas, permission checks,
action confirmations, and exact resource identities govern execution. Explicit
user instructions take precedence over workflow preferences without bypassing
those controls.
