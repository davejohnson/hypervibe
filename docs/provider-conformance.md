# Provider conformance

This guide describes the implemented test harness and its profile coverage.
The [common cloud journey](development/user-journey.md) defines the broader product
acceptance target. A profile pass establishes only that profile's declared scope.

Registry and capability-matrix checks describe declared adapter boundaries; they
do not prove a cloud journey. The former opt-in `test:providers:roadmap` gate was
removed because it required every historical matrix entry to say `supported`
using metadata and synthetic credentials alone. Ordinary registry checks and
live lifecycle profiles remain. Unavailable-feature tests protect today's stop
points; replace them with behavioral coverage when the feature is implemented,
rather than treating the rejection as a permanent product requirement.

Provider support requires a disposable live fixture that creates its declared
resources through Hypervibe, serves the expected application response, updates
without replacement, converges to a noop, tears down, and independently confirms
the absence of every recorded native resource. An empty plan, missing binding,
HTTP health check alone, or passing offline tests cannot establish that result.

Normal CI runs the pinned [provider API contracts](../test/provider-contracts/README.md),
provider matrix checks, and behavioral lifecycle-harness tests. These checks do
not use cloud credentials or create infrastructure. Existing scheduled checks
remain read-only; this change does not enable scheduled billable fixtures.

## Recheck the running test apps

Run the same checks against all deployed, nonproduction Google Cloud, AWS and
Azure environments in a dedicated database fixture repository. This uses the
existing Hypervibe connection and HTTPS address for each environment. It makes
synthetic database and bucket writes through the app and queues one test job.

```sh
HYPERVIBE_LIVE_PROFILE=verify-existing \
HYPERVIBE_LIVE_PROJECT=disposable-fixture \
HYPERVIBE_LIVE_DATA_DIR=/absolute/hypervibe-state \
HYPERVIBE_LIVE_REPOSITORY_WORKTREE=/absolute/fixture-checkout \
HYPERVIBE_LIVE_VERIFY_RELEASE=manual-baseline \
npm run test:providers:fixtures
```

Each environment gets its own result. A pass requires the expected app response,
a database write, a bucket round trip, a recent worker write, a completed
on-demand job, and a recent scheduled execution. `HYPERVIBE_LIVE_VERIFY_ENVIRONMENTS`
can select a comma-separated subset. Set `HYPERVIBE_LIVE_VERIFY_RELEASE` to check
the release marker and the persisted database record. Set
`HYPERVIBE_LIVE_VERIFY_LOGS=1` on a deployment of the current fixture to emit a
unique line and require Hypervibe to retrieve it from the cloud log stream.
An empty log response does not pass the log check.

## Run the same lifecycle across the three clouds

Prepare the test connections and exact marker for each cloud as described below.
Put them in one local JSON file, keyed by `gcp`, `aws`, and `azure`. Each entry
contains `project`, `workspace`, `dataDir`, and `marker`, with absolute paths and a
separate new workspace per cloud. Use `region` to override the default where
needed. The file references the existing Hypervibe connection store. It carries
no credentials.

```sh
HYPERVIBE_LIVE_PROFILE=cloud-journey \
HYPERVIBE_LIVE_TARGETS=/absolute/targets.json \
HYPERVIBE_LIVE_RESULT=/absolute/preview-result.json \
npm run test:providers:fixtures
```

The default previews all three plans and saves the action list and cost breakdown
in each workspace’s `fixture-preview.json`. Apply requires the operator’s exact
approval of the test accounts, billable fixture lifecycle and destructive cleanup.
Record each `fixture-preview.json` plan ID as `approvedPlanId` in its target.
Run with `HYPERVIBE_LIVE_MODE=run`, `HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE=1`, and a
new result path. The first plan is refreshed and must match the preview for the
same native target. The report records the Hypervibe commit, the app release
commits and each cloud’s checks. The other clouds still run if one fails. The existing `HYPERVIBE_LIVE_CLEANUP_ONLY=1` mode uses the same
workspaces to recover and verify teardown, with a separate result file.

This runs the local release and deliberate readiness failure drills, checks an
emitted log, and restores the earlier verified image. Both healthy releases and the rollback must return the original database record. If a Cloud Run generation change blocks the Google fixture update before any
writes, the runner refreshes the plan once and continues if it shows the same actions. The fixture requires a
fresh inventory after teardown. GitHub workflow publishing and releases,
Cloudflare DNS, SendGrid delivery, and isolated backup restores have separate
prerequisites and are not covered by this command.

## Checks to run before retiring the fixtures

| Capability | Live evidence to collect |
| --- | --- |
| Local and GitHub releases | Check the initial app, a committed update, and the published workflow. Verify the expected release marker and same database record after each update. Exercise a failed release and immutable rollback separately. |
| Infrastructure changes and environment isolation | After an update, verify the next plan has nothing to change. Add a second environment with its own data and permissions, then remove it and verify the first app still works. |
| Queues and caches | Where configured, process one queued job and read back a cache entry from the app. Verify the app handles an empty queue or cache. |
| Custom HTTPS and DNS | Run the [DNS lifecycle fixture](../test/provider-conformance/DNS-LIFECYCLE.md) against an authorized Cloudflare test hostname and a running fixture. Verify routing, certificates, a record update and removal, and preservation of a neighboring record. |
| SendGrid | Use a disposable sender or [test inbox](disposable-inbound-email.md). Verify management and an actual send or inbound parse separately, then verify the matching delivery or receipt and retire the test route. |
| Secrets and access | Verify the running app reads its saved secret, an unrelated workload cannot read it, and the intended app operation works after a reviewed update to an outside key. |
| Backups and restore | Check the configured database and bucket policies. Use synthetic data for a separately selected restore into an isolated destination and compare the recovered contents. |
| Logs and runtime status | Require an emitted marker in Hypervibe's log results. Check the worker and scheduled-job status. Exercise a known failure before relying on logs or status alone. |
| Costs and limits | Check that the initial estimate names the billable resources and any usage-dependent charges. Verify a configured spend warning against its actual provider alert in the test account. |
| Teardown | Save provider inventory and release evidence first. Apply the reviewed teardown, check each recorded native resource is gone, and record retained snapshots and shared setup with their costs. |

## Implemented live profiles

The explicit registry is
[`live-fixture-profiles.ts`](../test/provider-conformance/live-fixture-profiles.ts).
The ordinary CI guard requires a profile for each non-planned infrastructure
provider contract. A profile records intended coverage; it does **not** promote
provider status or assert that a live run has passed.

| Profile | Declared disposable resources | Release and verification |
| --- | --- | --- |
| `gcp-engine` | One public Cloud Run web service and its public-invoker IAM member | Committed local fixture archive through the installed Hypervibe release path; exact JSON body and `create`/`update` revision; encrypted engine-state identity projection and exact Cloud Run GET after teardown |
| `gcp-environment` | One testing environment in a dedicated Google project: public web service, always-on worker, on-demand worker, scheduled job, a bucket and a Cloud SQL database; a second environment with its own database for part of the run | Same fixture and checks as `aws-engine` and `azure-engine`, including `hv_plan scope="teardown"`, with one difference. The database keeps a public address (#799), so the check is that no network is allowed to connect and that a connection from the test computer is refused. The fixture app leaves its test file in the bucket, so teardown has to empty the bucket before removing it. **One passing run on 2026-11-20 in us-central1 at 3fdaf2d8 (44 minutes), after a run that lost its network connection while the second environment's database was being deleted; a cleanup-only run then removed both environments with the teardown plan. An earlier run included a cache on 2026-11-20 at 18420790 (49 minutes). Cleanup of that fixture can still check its cache. A queue is not in the fixture, so queue teardown has not been run live.** |
| `aws-engine`, `azure-engine` | One testing environment: public web service, always-on worker, on-demand worker, scheduled job, file storage and PostgreSQL database, plus whatever the project shares between testing environments (network, app environment, database cluster or server, registry) | Committed local fixture through `hv_plan` → `hv_apply` → `hv_deploy`; exact JSON body with the `create`/`update` revision, a database write from the web service, recent ones from the worker, the scheduled job and the on-demand worker, and a file written to storage and read back; the database must refuse a connection from the test computer; `hv_plan scope="teardown"`; between create and update a second environment with its own web service and database is added, must answer from its own database on the same shared server or cluster, and is removed again while the first keeps answering with no pending changes; on AWS the image has its own entrypoint and the web service starts as the image says, gains a start command, changes it and drops it, reporting each time how it was started, with no changes left to plan at the end; then everything in the dedicated account is compared with what was there before the run. **Azure: two passing runs on 2026-11-18 in West US 2, at d4cf72a0 without and at 2cdcb6a9 with storage, the scheduled job and the on-demand worker; one passing run with the second environment on 2026-11-19 at 3cec56fd, after an attempt whose two environment names were cut to the same cloud name (fixed in #773, not yet run live). AWS: one passing run with the second environment and the wider leftover inventory on 2026-11-19 in us-east-1 at 070adb62, after an attempt that mistook a restarted container's new network interface for a new resource; one passing run with the web start-command steps the same day at 048f9852 (126 minutes); before that, one passing run on 2026-11-19 in us-east-1, with the changes in b129c5a6, after seven attempts that found a zero build limit and two ordering faults.** |
| `gcp-collaboration`, `aws-collaboration`, `azure-collaboration` | One testing environment (`hosting.managementState: "project"`): public web service and PostgreSQL database, plus the project's shared state store if created on the first run | Two separate Hypervibe data directories and checkouts sharing one Git remote: owner creates and deploys `alice-create` (writing a PostgreSQL marker UUID), commits `.hypervibe/` and pushes; teammate clones fresh, adopts via `hv_spec`, confirms noop, edits code + spec and deploys `bob-update` while preserving owner's PostgreSQL UUID, and pushes; owner's pre-teammate saved plan must be rejected as stale; owner pulls, syncs and confirms noop; teammate runs `hv_plan scope="teardown"` and independent inventory confirms every environment resource is absent while recording any retained project state store. **Implemented with offline harness and two-installation OpenTofu coverage only; not yet run live on any cloud.** |
| `railway` | Web service, PostgreSQL, existing Redis (kept and removed, never newly created), object bucket, associated volumes, PostgreSQL-backed queue wiring | Prepared repository and managed GitHub workflow, exact commit and release artifact; exact JSON revision and SQL probe; complete native project service/volume/bucket inventory before teardown and after deletion |

The `gcp-engine` profile is deliberately **web-only** (`gcp-environment` is the wide one). It does not prove Cloud SQL,
Memorystore, storage, queues, secret containers, scheduled jobs, or their complete
live teardown. Adding one to its fixture must first add an exact native absence
reader; unknown resource types fail closed. Its project-level APIs, IAM,
Artifact Registry repository, runtime identity, and build storage belong to a
separately prepared test platform and remain after the fixture environment is
empty. This is not a claim that an entire cloud project or account was deleted.

Railway queue wiring uses the declared PostgreSQL database; it does not create a
provider queue resource. The fixture checks that database and every native
service, volume and bucket in its dedicated initially empty Railway project.
It does not claim every Railway workload kind, custom-domain, data-transfer or
backup feature has passed live.

The AWS and Azure profiles check leftovers differently from the GCP profile. They
do not read engine state. Before the first change they record everything in the
dedicated account, and after teardown the account must match that record:

- **Google Cloud (`gcp-environment`):** in the marker's project and region, Cloud Run
  services, jobs and worker pools, database instances, buckets, secrets, schedules
  and workflows. Not covered: images in the shared repository, build storage and
  the project's own setup, which stay. Passed once, 2026-11-20 (`us-central1`).
- **Azure:** every resource in the project's resource group, whatever its tags.
- **AWS:** in the connection's region, networks, their endpoints and NAT gateways,
  database clusters, instances and kept snapshots, container clusters, image
  repositories and buckets; schedules, state machines and event rules (scheduled
  jobs and the on-demand worker's waker); Parameter Store entries and log groups.
  The fixture uses the account's default network, which is always there, so the
  check also lists network interfaces (held by any load balancer, container or
  database still attached) and security groups. Not covered: Secrets Manager secrets (the
  deploy role may not list them) and IAM roles (Hypervibe's own teardown checks the
  roles). The checks beyond the first sentence were
  added after the passing run of 2026-11-19; a read with them that day, after eight
  runs, found only the default network, its default security group and one AWS-managed rule.

This needs an account or subscription that holds nothing else that changes during
the run; another project created there mid-run reads as a leftover. Neither profile
proves moving an older project to the current layout, a second environment sharing
the project's pieces, CI releases, or that an on-demand worker starts only when work
is queued and stops afterwards: the fixture sees that queued work gets done, not what
started the worker.

Legacy GCP adapter lifecycle registrations are planned: GCP live deployment uses
the separate OpenTofu engine profile. Cloud SQL resilience/restore-drill workflows
are unavailable after the engine cutover. Selecting an unregistered profile
fails; it is never counted as a passing live fixture.

## Opt-in runner and dedicated platform

Build and select exactly one profile:

```sh
HYPERVIBE_LIVE_PROFILE=gcp-engine npm run test:providers:fixtures
HYPERVIBE_LIVE_PROFILE=aws-engine npm run test:providers:fixtures
HYPERVIBE_LIVE_PROFILE=azure-engine npm run test:providers:fixtures
HYPERVIBE_LIVE_PROFILE=railway npm run test:providers:fixtures
```

Selection is explicit. Missing credentials, repository access, marker, or platform
setup fails the selected run instead of silently skipping it. Ordinary `npm test`
skips all live runners unless their selector is set. Do not set live selectors in
ordinary or scheduled CI without separate credentials, budget and approval setup.

All profiles use the installed CLI for infrastructure changes:
`hv_spec` → `hv_plan` → exact confirmed `hv_apply`, then the supported release
path. Provider calls in the harness are read-only. No cloud CLI, direct provider
creation/deletion, manual state edits or alternate deployment script is used.

Prepare a **dedicated reusable test platform** through Hypervibe first. It must
have working scoped connections and exact ownership in the supported lifecycle
state. Existing resources without current engine ownership are a prerequisite
blocker, not permission to adopt them. A legacy pilot with matching names is not
automatically eligible. Keep its installed Hypervibe database, encrypted state,
secret store, and the disposable checkout in persistent directories.

`HYPERVIBE_LIVE_FIXTURE_MARKER` names an operator-reviewed JSON file declaring
that exact platform is dedicated to these tests:

```json
{
  "version": 1,
  "purpose": "disposable-provider-conformance",
  "profile": "gcp-engine",
  "project": "the-dedicated-hypervibe-project",
  "internalProjectId": "the-existing-hypervibe-project-id",
  "nativeProjectId": "the-existing-gcp-project-id",
  "repository": "owner/dedicated-fixture-repository",
  "region": "us-central1",
  "runtimeServiceAccountEmail": "runtime@the-existing-gcp-project-id.iam.gserviceaccount.com"
}
```

The runner checks every field against the actual selected target. For Railway
omit `region` and `runtimeServiceAccountEmail` and include `nativeEnvironmentId`.
The [DNS lifecycle runner](../test/provider-conformance/DNS-LIFECYCLE.md) has its
own marker for the exact DNS zone and hostname. Markers identify the approved
test target. Hypervibe still checks ownership and plan scope.

## GCP preview, continuation and cleanup

Required inputs are `HYPERVIBE_LIVE_PROJECT`,
`HYPERVIBE_LIVE_DATA_DIR` (existing prepared state),
`HYPERVIBE_LIVE_FIXTURE_DIR` (a new absolute persistent directory), the marker,
and the marker’s exact native project, region and runtime service-account identity.
The runner reads the existing **verified repository-scoped connection** from that
state directory and verifies its native project and runtime identity against the
marker. A global connection is insufficient. Bootstrap prepares that scoped
connection; the user does not export credential JSON or copy secret values.
Credentials and raw engine state never become evidence artifacts.

The default mode is **preview only**. It creates a unique `fixture-*` environment
in the desired specification, preserving other environments, commits the tiny
local application fixture, and saves `fixture-plan.json`. That file contains the
exact persisted Hypervibe plan ID and safe action metadata. Preview does not
apply or release, and is not a passing lifecycle result.

Review the exact plan, intended lifecycle, billable actions, and disposable data
scope before continuation. Continue the same checkout and journal with:

```sh
HYPERVIBE_LIVE_PROFILE=gcp-engine \
HYPERVIBE_LIVE_MODE=run \
HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE=1 \
HYPERVIBE_LIVE_APPROVED_PLAN_ID='<the-reviewed-saved-plan-id>' \
npm run test:providers:fixtures
```

The lifecycle flag explicitly authorizes the declared create/release/update/teardown
sequence. The first apply consumes that saved plan without replacing it with a new one.
The application rejects expired or stale plans. This opt-in lifecycle then
plans/applies the declared update and teardown with exact action IDs. The initial
preview freezes service/IAM addresses and native identity fields. Every later plan
must stay inside those exact addresses and allowed stage operations before apply;
replacement, adoption, extra services or IAM changes require another reviewed
workflow and are refused by the fixture. A failed
prerequisite requires a new reviewed preview, not automatic migration or
resource recreation.

The journal saves deterministic, scoped service identities from the reviewed
configuration before apply, then projects only allowlisted `address`, `type`
and native `id` from readable encrypted engine state after attempted applies.
It independently checks those native identities afterward. Missing, ambiguous
or unreadable evidence stops cleanup and preserves recovery state.

## Google Cloud wide profile (`gcp-environment`)

Runs like the AWS and Azure profiles below, with `HYPERVIBE_LIVE_PROFILE=gcp-environment`.
Prepare once, through Hypervibe:

- A Google connection belongs to a GitHub repository, so the test project's spec
  must carry `gitRemoteUrl` (a repository name used only as an identity; nothing
  contacts GitHub). A project shared with AWS or Azure tests that has no remote
  cannot be used; make a separate one.
- `hv_connections provider="cloudrun" action="bootstrap"` with that project, the
  repository as `scope` and a dedicated `gcpProjectId`, then `action="prepare"`
  with `gcsAccess="lifecycle"` and `workerAccess="lifecycle"`.
- In the marker, `nativeProjectId` is the Google project ID, `region` the region
  to use (the connection has none) and `repository` the `owner/name` of the
  identity above. Omit `runtimeServiceAccountEmail`.

An apply that is cut off can leave the environment unable to be emptied until the
full environment is applied again (fixed in #802).

## AWS and Azure preview, run and cleanup

Prepare once, through Hypervibe: connect the dedicated AWS account or Azure
subscription (`hv_connections provider="aws"` or `"azure"`, `action="connect"`) and
create a project with a saved spec in `HYPERVIBE_LIVE_DATA_DIR`. The project needs
no environments of its own.

Inputs are `HYPERVIBE_LIVE_PROJECT`, `HYPERVIBE_LIVE_DATA_DIR`,
`HYPERVIBE_LIVE_FIXTURE_DIR` (a new absolute directory) and the marker. In the
marker, `nativeProjectId` is the 12-digit AWS account or the Azure subscription ID,
`region` is the region the fixture is approved to use, and `repository` is the project's
GitHub repository, or the project name when it has no remote. Omit
`runtimeServiceAccountEmail`. The runner uses the saved connection whose account
matches the marker.

```sh
HYPERVIBE_LIVE_PROFILE=azure-engine \
HYPERVIBE_LIVE_MODE=preview \
npm run test:providers:fixtures
```

Preview adds the fixture environment to the spec, prints the first plan's changes
and removes the environment again. Nothing is applied.

```sh
HYPERVIBE_LIVE_PROFILE=azure-engine \
HYPERVIBE_LIVE_MODE=run \
HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE=1 \
npm run test:providers:fixtures
```

Set `HYPERVIBE_LIVE_REGION` to place the environment somewhere other than the
connection's region. The Azure test connection was set up in East US 2, which
refused the database size on 2026-11-13 and again on 2026-11-18 (`westus2` worked the
first time), so its runs set `westus2`. New connections default to `westus2`.

A run confirms every action of each plan it makes. Unlike the GCP profile it does
not wait for a person to approve one plan ID, so that it can run unattended: the
marker, the dedicated account and `HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE=1` are the
whole authorization. Use it only where that is acceptable. It creates billable
resources for the length of the run and deletes the AWS final snapshot at teardown.

A run that stops early leaves `fixture-evidence.json` and `fixture-baseline.json`
in the fixture directory. Keep both and run again with
`HYPERVIBE_LIVE_CLEANUP_ONLY=1`; it plans the teardown again and repeats the
comparison. A `cleaned` journal with `created`, `noop`, `updated`, `absent` and
`databaseClosed` all true is one passing run.

## Two-person collaboration tests

Ordinary CI runs two offline collaboration suites with no cloud credentials:

- [`test/collaboration/collaboration-workflow.test.ts`](../test/collaboration/collaboration-workflow.test.ts)
  exercises two independent Hypervibe installations (`alice` and `bob`, with
  separate SQLite databases, encryption keys and checkouts) sharing a local bare
  Git remote exposed under a canonical GitHub remote URL. It verifies app
  creation, `managementState: "project"`, clone hydration, teammate spec and
  binding updates, stale production checkout/plan rejection, Git reverts, and
  divergent-binding conflict detection.
- [`src/adapters/engine/opentofu/__tests__/opentofu.engine.live.state-handoff.test.ts`](../src/adapters/engine/opentofu/__tests__/opentofu.engine.live.state-handoff.test.ts)
  (in `heavy-2`) exercises the real pinned OpenTofu binary across two
  installations sharing an encrypted state file to verify create, teammate
  addition, stale-plan rejection, lineage checks, and resource removal.

For live cloud proof against real remote state and two distinct cloud
identities, select `gcp-collaboration`, `aws-collaboration` or
`azure-collaboration`:

- Prepare two separate, non-overlapping Hypervibe data directories once:
  - `HYPERVIBE_LIVE_DATA_DIR_OWNER`: signed in with the owner/admin cloud
    connection and containing the dedicated GitHub-linked project spec.
  - `HYPERVIBE_LIVE_DATA_DIR_TEAMMATE`: signed in with a second cloud identity
    holding only teammate access (GCP personal sign-in with Service Account
    Token Creator on the deploy account; AWS personal IAM/Identity Center
    session with `sts:AssumeRole` on the project state role; or Azure personal
    connection with Reader on both resource groups and Entra app credential
    ownership).
- Provide `HYPERVIBE_LIVE_PROJECT`, a new absolute `HYPERVIBE_LIVE_FIXTURE_DIR`,
  and `HYPERVIBE_LIVE_FIXTURE_MARKER` (with `profile` set to the selected
  collaboration profile). By default the two checkouts sync through a local bare
  remote inside `HYPERVIBE_LIVE_FIXTURE_DIR` under the project's GitHub remote
  identity; set `HYPERVIBE_LIVE_GIT_REMOTE_TRANSPORT=real` to push and pull
  against the real GitHub remote instead.

```sh
HYPERVIBE_LIVE_PROFILE=gcp-collaboration \
HYPERVIBE_LIVE_MODE=preview \
HYPERVIBE_LIVE_PROJECT=disposable-collab \
HYPERVIBE_LIVE_DATA_DIR_OWNER=/absolute/owner-data \
HYPERVIBE_LIVE_DATA_DIR_TEAMMATE=/absolute/teammate-data \
HYPERVIBE_LIVE_FIXTURE_DIR=/absolute/collab-run \
HYPERVIBE_LIVE_FIXTURE_MARKER=/absolute/marker.json \
npm run test:providers:fixtures
```

Review the preview plan, then run the full authorized lifecycle with
`HYPERVIBE_LIVE_MODE=run` and `HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE=1`. Resume an
interrupted run with `HYPERVIBE_LIVE_CLEANUP_ONLY=1`. Teardown must leave zero
environment resources behind; any newly created `hv-state-*` project state
bucket is recorded explicitly in `fixture-evidence.json` under
`retainedProjectState`. None of the three live collaboration profiles has been
run against a live cloud account yet.

## Deliberately unhealthy web release

`aws-engine`, `azure-engine` and `gcp-environment` can also submit a failing
web-only commit after the healthy update. Select `HYPERVIBE_LIVE_FAILED_RELEASE=1`
from the first preview and keep it set for the approved run. This costs one
additional web image build, registry storage and rollout time. Use a new
disposable target with explicit approval for that failure, the existing profile
costs and teardown. The live drill has not been run on any of these clouds.

The fixture saves the original hostname, baseline and candidate commits and
observation times in `fixture-failed-release.json`. It checks both committed
Dockerfiles and records when the candidate changed `CONFORMANCE_FAIL_READINESS`
from unset to forced failure. The readiness endpoint then returns 503. The probe requires
a terminal, health-related failure from Hypervibe and then reads the same hostname
without redirects. A success requires the baseline image marker, its original
startup settings and the same previously written PostgreSQL UUID. A new 200 page,
a newly created record, an unknown rollout or a build rejection fails the drill.
An empty final verification timestamp means the previous release was not verified.
Teardown still uses the profile's normal cleanup and native inventory comparison.

The combined journey also sets `HYPERVIBE_LIVE_ROLLBACK=1`. The fixture then
selects the exact earlier healthy commit through `hv_rollback`, verifies the
original release marker, startup settings and database record, and requires a
noop plan. The two fixture images share a schema. The separate managed workflow
drill still needs successful workflow run evidence and a current schema
compatibility check for the earlier app. See [the rollback issue](https://github.com/davejohnson/hypervibe/issues/789).

## Railway prerequisites

Railway additionally requires `HYPERVIBE_LIVE_REPOSITORY_WORKTREE`,
`HYPERVIBE_LIVE_DATA_DIR`, `HYPERVIBE_TEST_GITHUB_REPOSITORY`,
`HYPERVIBE_TEST_GITHUB_API_TOKEN`, `HYPERVIBE_TEST_RAILWAY_TOKEN`, and the exact marker.
The test repository must contain committed files from
[`fixture/`](../test/provider-conformance/fixture/) and a committed normalized
`.hypervibe/spec.json` declaring the managed profile in
[`provider-matrix.ts`](../test/provider-conformance/provider-matrix.ts):
`production`, public `web`, PostgreSQL, Redis, `files` bucket in `iad`, `jobs`
queue wiring, revision `create`, and branch/CI deployment on `main` with automatic
deployment disabled. Generate the normalized spec with Hypervibe. Prepare the
native project/environment before the run; all native services, volumes and
buckets must initially be absent. Do not use an application project.

Railway also defaults to preview-only and saves
`railway-<project>-fixture-plan.json` in the persistent state directory. Review
that exact initial plan, then set `HYPERVIBE_LIVE_MODE=run`,
`HYPERVIBE_LIVE_APPROVED_PLAN_ID` to its saved ID, and
`HYPERVIBE_LIVE_AUTHORIZE_LIFECYCLE=1`. Later actions are restricted to the typed
web/database/cache/bucket/queue fixture and its exact managed repository/workflow
operations; replacement, extra resources during update, and creation during
teardown are refused. Cleanup-only retains the same explicit lifecycle consent.

The runner publishes required managed workflow changes through Hypervibe's
reviewed PR flow, waits for those PRs to be reviewed and merged, dispatches
`deploy-railway-production.yml` at the fixture's exact commit, and checks its
release artifact and running response for both revisions. Repository access,
Actions credentials and an available reviewer are fixture prerequisites.

## Failure recovery and evidence

GCP and Railway share the tested lifecycle driver in
[`lifecycle-live-harness.ts`](../test/provider-conformance/lifecycle-live-harness.ts).
Cloudflare and the other DNS providers use the
[DNS lifecycle runner](../test/provider-conformance/DNS-LIFECYCLE.md).
All preserve private durable inventory before deletion and after attempted
applies. Normal failures and handled interruptions attempt dependency-ordered
cleanup. A hard process kill can require a separate cleanup run; the journal and
encrypted state remain available. Unknown provider reads, partial inventory,
unrecorded creates, or a still-present resource fail cleanup. No empty local
state is accepted as proof of provider absence.

For GCP/Railway, rerun the same profile, target, checkout, credentials and journal
with `HYPERVIBE_LIVE_CLEANUP_ONLY=1`. The DNS runner also takes that flag and
requires its original marker and journal. Keep
failure evidence for diagnosis. A new fixture uses a new dedicated journal only
after prior cleanup is independently verified.

A completed GCP/Railway journal must record all four checks: created, noop,
updated, and provider-confirmed absent. A preview or cleanup-only run cannot
supply missing create/update proof. DNS requires native record checks and a
successful HTTPS response during the lifecycle. Record the date, tested
commit, exact profile, safe native inventory and outcome with live evidence;
never include tokens, credential files, raw provider logs, full plans or state.

No new live run is established by the harness implementation alone. Missing
access remains explicit. Broader provider capabilities require their own declared
fixture resources, native absence readers and successful live evidence before
support claims expand.
