# CI, releases, and execution evidence

Read before changing managed CI, release/task execution, workflow publication, promotion, or iOS release behavior.

These are normative maintainer rules, complementary to `ARCHITECTURE.md`,
which remains the infrastructure model's source of truth. Load only the sections
relevant to the task. Paths in code spans are relative to the repository root.

Related contracts: [CI And Push Deploys](../../ARCHITECTURE.md#ci-and-push-deploys), [GitHub infrastructure](../github-infrastructure.md), and [API/mobile releases](../api-mobile-releases.md).

Rule IDs remain stable for references. These files are for developing Hypervibe;
the distributed user workflow lives in
[`skills/hypervibe`](../../skills/hypervibe/SKILL.md).

## DG-056

Generated CI may build an application image and update or execute exact provider resources that a reviewed apply already created and bound. It must never create a same-named registry, service, job, database, or other infrastructure resource on demand.

A teammate can release code from a clean clone with the committed spec, native workload bindings and their own deploy access. Verify all selected workloads and the builder's scope and ownership before uploading source or starting a build. A new checkout's local database ID only identifies its local release record. AWS package-token paths and dedicated Azure registries belong to the applied cloud environment. Preserve runtime secret references when switching images. AWS Express services and Azure apps and jobs require the provider creation time recorded after the reviewed infrastructure apply. Verify each AWS scheduled job’s enabled EventBridge schedule, cluster and revisionless task-family target before the build and again before reporting the active revision. If an older export lacks creation or schedule evidence, run `hv_plan` and `hv_apply` from the checkout holding the engine state, then commit the refreshed bindings before deploying from another checkout. For an older Cloud Run export without its resource UID, the release can recover the ID from the project's private infrastructure state. If that state is stored locally, use the original workspace. Commit the refreshed bindings for teammates.

## DG-057

For auto-deploy workflows, a first push with no applied desired-state marker must end as a neutral no-deploy bootstrap. Once a marker exists, any desired/applied contract mismatch remains a hard failure until the exact plan is applied.

## DG-062

For existing-project CI savings, follow the project template's [adoption guide](https://github.com/davejohnson/project-template/blob/main/docs/ci-efficiency.md) and [testing skill](https://github.com/davejohnson/project-template/blob/main/.agents/skills/project-template-testing/SKILL.md). Preserve repository-owned setup, required check names, and full-suite gates; do not duplicate those checks with managed `github.actions`. Keep deployment/settings changes in spec/plan/apply. The unreleased `deploy.promotionTests.workflow` integration must always run the full candidate suite; opt into `packageReadToken` only for private packages and publish support before adoption.

## DG-063

Evaluate CI conditions only where their required context exists. Execute generated gates and compare committed check workflows with desired triggers/commands; a spec-only assertion does not prove the safeguard is running.

## DG-064

Treat a managed GitHub Actions workflow's reviewed content hash plus semantic input hash as its lock. Environment values and generator implementation changes alone must not rewrite a deployed workflow; change the renderer revision for an intentional template migration. Publish executable changes separately and re-observe the installed files before dependent runtime changes. An already verified DNS attachment can be reviewed independently.

A reviewed revision 9 server workflow can keep its original deployment
record format when it still matches the exact target, trigger, migration,
provider and production source checks. Promotion, API and mobile consumers
of earlier evidence still need a reviewed gate that understands both formats.
Revision 10 workflows can likewise
stay pinned. Newly rendered gates can use a narrower marker for forward
releases. The planner and job share one projection that excludes valid DNS
TTLs on the environment, aliases, HTTPS load balancer and redirects. Keep
zone, routing, service, runtime, migration, secret and unknown fields in the
contract. Recheck the observed workflow and previous marker before writing
the new format. Until a reviewed workflow update installs this gate, older
jobs still require their original record. Never project TTLs out of the
source fingerprint used for release evidence, promotion or rollback.

## DG-065

Require a managed GitHub Actions deploy branch to equal the provider-observed repository default branch. GitHub registers `workflow_dispatch` workflows on the default branch; publishing only to another branch creates a workflow that cannot be dispatched reliably.

## DG-066

Treat a project-level generated CI program as one shared multi-environment contract. Publish it only when every desired target has complete bindings from its selected provider, retain the reviewed proposal on every matching environment binding until teardown can finish in any order, and retire only variables whose stored ownership hash still matches after the replacement program is accepted.

## DG-102

For push deploys, `deploy.trigger: "ci"` is the portable default. Provider-native deploys are explicit opt-in and may require provider-specific external app access.

The project's environment setting `production` identifies where the real app runs.
Hypervibe records the intended role in the repository during setup. A live
environment gets a branch-head check regardless of its label. If an older
spec has no role, checkout and release default to the same protection. Accepted
managed workflows can retain their recorded trigger and promotion policies
when the installed files and reviewed inputs match. Git-backed
release and infrastructure commands read this setting from the published default
branch so a stale checkout cannot skip a live environment's release checks.
This lookup requires Git access even for preview deploys. Inspection and local
spec editing still work offline. When making an existing preview live, finish its
in-flight releases, apply the new role and publish the updated workflow. Jobs
already running use the workflow and settings from their original commit.

For a new Google Cloud, AWS or Azure preview with app services and supported
GitHub Actions releases, `hv_spec` records branch CI with deploy-on-push when
release settings are omitted. The branch comes from the matching clone’s origin
HEAD or the verified GitHub repository. If neither has branch evidence, the
preview stays manual. The agent can configure branch CI with an explicit spec
edit once it verifies the branch. The default follows the environment’s recorded
role. Live sites default to manual release. Existing environments keep their
release policy, and the owner can set either policy explicitly. The workflow takes effect after its
access is approved and its files are published.
Set `deploy.promoteFrom` to require the exact verified artifact from another environment.
An existing workflow keeps its staging requirement until the owner merges a reviewed workflow change.
If that workflow predates the production branch-head check, Hypervibe can still
use it for verified immutable rollback when its live files and recorded inputs
match. A new production release requires the reviewed workflow upgrade.

## DG-103

For a task that explicitly includes CI deployment or deployment verification,
use the following workflow. A merge-only task or the user's report of a merge
does not start deployment monitoring.

Dispatch Hypervibe-managed CI deploys only through `hv_ci_trigger`. Inspect them through `hv_ci_status`: list definitions/workflows, then runs, jobs, and bounded log tails as needed, followed by `hv_health` after success. Do not dispatch, monitor, or inspect them with `gh`, code-host connectors/apps, browser/UI inspection, or direct CI/provider APIs; if `hv_ci_trigger` or `hv_ci_status` is blocked, stop and report its connection/error guidance.

## DG-104

Automated repair must fail closed when its declared failure evidence is absent or incomplete. Never invoke the repair agent or publish a patch from an empty artifact download; keep runtime labels and pull-request metadata derived from the configured agent instead of hardcoding a model name.

## DG-114

Portable execution authority must compare its source against a current, strict non-secret binding export. Refresh that export on component creation, replacement, binding updates and removal; checking only the provider name permits an obsolete resource to keep producing apparently healthy receipts. For an already-authorized portable storage binding, re-observe its exact native identity and account/project scope; a checkout's local ID must not replace either.

## DG-124

A shared container image default is distinct from each workload's runtime command. Preserve explicit web/worker/cron commands when selecting a generated image default; test the real spec-to-workflow path with different workload commands and execute the emitted Dockerfile-generation shell. Never require workers to use the web command just to build a shared image.

Managed CI publication creates a complete commit from the reviewed default-branch
files, then creates a fresh branch at that commit. The publication receipt binds
the repository, environment branch, base, workflow inputs and immutable head.
Retries reobserve the exact branch and PR even after an unclear response or an
edited PR description. Closing or merging a PR permits a new proposal from the
current default branch. The prior branch stays intact.

Discover active work from GitHub's matching branch refs and open pull requests,
including legacy branch names. Follow every page of open reviews. Do not walk
the chain of deleted branches. A retained tip must match its latest closed proposal,
an exact active proposal or a verifiable unfinished publication. Check the
actual repository, branch, base and head. A renamed PR is still the same PR.
Changed or unrecognized live work must be reviewed before proceeding.

A new proposal uses the current default-branch SHA in its name. Skip occupied
names and names used by closed proposals on that same base. Never move or
delete a ref. On loss of the local receipt, the deterministic publication
commit on this base can prove the full reviewed change. Resume only if that
exact commit matches the live head and recheck the pull request.
Review or finish the existing PR and run a fresh publication plan. Publication
only prepares repository changes for review.

## DG-125

Generated-workflow tests must execute the emitted shell and JavaScript against a realistic multi-service fixture. Substring assertions may supplement those contract tests, but cannot stand in for proving target selection, provider calls, evidence writing, rollback, and fail-closed behavior.

## DG-126

Keep workflow-source provenance separate from deployed-source identity. A dispatch input can select a different application commit than the workflow run's head SHA. Discover releases by their versioned artifact identity, correlate artifact metadata with its actual successful managed run, then validate the requested deployed commit in the evidence contents. Authenticate that producer independently of public artifact fingerprints: require the configured source branch, same repository, supported event, completed success, correlated artifact/run metadata, and workflow-commit membership in the exact branch ref. A dispatch may name a tag, so an unqualified branch label alone is not trust. Cover untrusted same-path producers, differing commits, and bounded pagination through the emitted consumer.

## DG-127

Version release evidence and operational receipts from their shared validators and migrate every producer, generated consumer, runtime consumer, and fixture together. Enumerate success gates as well as failure alerts; execute actual producer results through every generated consumer instead of maintaining separate hand-written success fixtures. Validate historical provenance against the exact source revision; compare current program/resource compatibility separately so a compatible env-only update preserves immutable rollback. Execute a generated consumer against producer-shaped evidence so stale schemas cannot pass on matching mocks.

The optional v4 `credentialActivation` extension is owned by
`templates/managed-ci/credential-activation.mjs`, exposed to TypeScript and
renderers through `managed-ci-evidence.ts`. Producers, iOS eligibility/runtime,
and App Store submission must share its exact-resource validation. Retained
artifacts without the extension and valid empty or populated operations remain
compatible; malformed metadata never becomes permission to proceed. Execute
producer output through these consumers in ordinary acceptance tests.
A versioned credential operation needs a provider observation of the version
adopted by each exact deployment. Current managed workflows cannot establish
that fact and reject versioned requests before deploying. Railway continues to
emit native deployment IDs for unversioned operations.

A TestFlight environment can retain its app identity and signing environment
while declaring `ios.release.serverEnvironment` for a different Cloud Run
backend. The named backend needs a published Hypervibe branch release workflow
and applied workload identities. The generated mobile workflow verifies the
producer at the deployed commit, selects the exact successful run attempt and
checks the receipt against the recorded Cloud Run resources and image digests.
It verifies the same evidence again before upload and records the digest of the
original receipt. Existing deployments keep their v4 evidence contract.
The Cloud Run receipt mode covers TestFlight builds and distribution. App Store
review submission and API-version promotion still require their existing proof.

## DG-128

The managed iOS runtime (`templates/ios/hypervibe-ios-release.mjs`) must validate server evidence before provider effects and must never reuse an existing Apple build solely by version/build number. Without original-upload identity proof, retries and collisions fail closed before distribution or success evidence. Advance the iOS-only renderer revision in `ios-release-workflow.service.ts` for intentional runtime migrations; the shared workflow input hash must preserve server-only projects. Keep source/emitted-runtime HTTP-boundary regressions and the deliberately old-contract workflow-lock regression in ordinary acceptance tests.

## DG-129

The managed iOS runtime owns build-number selection from a complete paginated App Store build listing; unknown, malformed, unsafe, or exhausted evidence must block rather than guess. A checkout-free preparation job supplies `HYPERVIBE_BUILD_NUMBER` to the credential-free project build job, and the emitted IPA validator must require that exact `CFBundleVersion`. Projects consume the number without choosing it or receiving App Store credentials. Selection is not an atomic reservation; retain collision guards on retries. Keep executable emitted-command and IPA-plist mismatch regressions in ordinary acceptance tests and coordinate project handoff support before publishing this workflow migration.

## DG-130

Keep generated iOS `run` scripts within GitHub's 21,000-character limit. Embed the managed runtime as step-local data, not a growing shell literal; execute the emitted materializer and enforce the limit in the ordinary workflow regressions.

## Branch rules in rulesets

GitHub enforces classic branch protection and rulesets together, so Hypervibe
reads both and reports their combined effect. When a ruleset already holds a rule,
apply changes it there instead of adding classic protection beside it. Only
repository rulesets that cover the target branch alone are edited. A ruleset
that spans other branches or belongs to an organization is left untouched: if it
is stricter than the project settings, apply stops before writing and names it.
Rules and rulesets are never deleted. Repositories with no rulesets keep using
classic protection. Ruleset writes are covered by reconstructed responses in
ordinary tests; only the read path and a no-change plan were run against a real
repository.

## Google Cloud release identity

For a declared Cloud Run web health path, direct release, rollback, generated
GitHub releases and `hv_health` treat HTTP 4xx and 5xx as failures. A private
service uses its native URL as the identity token audience. The workflow
refreshes GitHub federation before that service and uses the federated token
to request an ID token for the existing release account. This uses the
[Workload Identity User](https://docs.cloud.google.com/iam/docs/service-account-permissions)
and [Cloud Run Developer](https://docs.cloud.google.com/iam/docs/roles-permissions/run)
grants below, independent of service extensions. No new grants are needed.

[Google IAP](https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run)
uses a different audience. Leave the request unauthenticated and redirects
unfollowed. A sign-in redirect allows the rollout to finish but cannot prove
the app works for a signed-in user. Existing workflow files keep their prior
behavior until the generated update is published. Recorded older workflows
remain eligible for rollback against the same workload and release command.

The project-shared OpenTofu plan grants the release account `roles/run.developer`
and `roles/artifactregistry.writer` in the Google Cloud project. It grants
`roles/iam.serviceAccountUser` on the runtime service account and
`roles/iam.workloadIdentityUser` on the release account to the named GitHub
repository's numeric identity. Review the complete list of environment,
workflow, branch and triggering-event combinations in the access preview.
Each Google project trusts the branch workflows assigned to it. Hypervibe checks
the environment’s declared project against its recorded native and portable
bindings. An unbound environment with no project selected can join the verified
repository connection’s project. Launch reuses an environment’s CI receipt
when it matches the project’s confirmed setup. Before changing trust, Hypervibe
clears the project confirmation. A failed change requires another preview.
On a new installation or upgrade without a confirmation, the Google setup
identity previews the current access. A verified no-change plan records it
without an approval. Subsequent matching launches use that record locally.

After a verified GitHub transfer, review release access for each Google project
with a shared release identity. The repository ID stays the same, but Google
checks the owner in both the repository name and the workflow path. Hypervibe
checks every participating environment’s local transfer record, the published
workflows, and the existing Google grants. The plan can update only the owner
and repository name in that provider condition. Changed branches, triggers,
service accounts or missing grants require separate review. A retry can accept
the exact new condition if the first run already applied it.

If an earlier installation created keyless release access outside the current
project state, the preview verifies its published app binding, Google's account,
sole GitHub provider, trust condition, and existing grants. It imports matching
resources through the saved plan. The old repository-name grant can be replaced
with a grant to the numeric GitHub repository ID. An extra provider, user-managed
key, unknown grant or unverifiable identity stops the review.

Before narrowing repository-wide trust, launch checks the previously bound
release workflows on GitHub. If a published workflow uses a different branch
or lacks its declared GitHub environment, reconcile that workflow and the
project's release declaration first. Launch keeps the current access in place
until the published and declared release scopes agree.

For an upgraded multi-project installation, run `hv_launch` for a branch
environment in each Google project with existing grants and review the revised
workflow list. Grant changes take effect on approval. If a project no longer
has any branch environment, `hv_launch` cannot revoke its last grant.
Production defaults to manual dispatch. GitHub environment protection rules
apply to the release job. No credential is retired during this setup.

## Execution authority and rollback

Observe the effective privileged CI configuration, including imports, and the
scope and precedence of variables that can override release controls. Unknown
configuration or overrideable commit, applied-spec or renderer gates block secret
synchronization, dispatch and acceptance of release evidence. Dispatch only the
bound reviewed definition and provider-observed revision, never replacement
configuration. Feature-specific executors cannot acquire the application's
release, promotion or rollback authority.

Managed CI and manual promotion require provider-confirmed disconnection of
native repository deploy sources. Source reconciliation is an isolated reviewed
stage; unknown source state cannot authorize other infrastructure changes.
Default production promotion is explicit and uses the exact verified artifact.
A required candidate test gate runs before migrations and provider effects.

An existing Railway service may keep its native repository connection for
manual releases. Observe the automatic deployment switch on the exact service
instance. A repository link alone cannot establish whether a push will release
code. Pause the switch from the published configuration before merging a change
to the production release policy. Railway can omit its trigger branch after a
pause. An explicit disabled result for the same service instance and repository
can verify that pause. An absent trigger alone proves nothing. Enabling pushes
or releasing code still requires a live branch match. When an older native
configuration omits the switch and the paused branch is absent, record
`deploy.autoDeploy=false` before a full plan or apply can reconnect the source.
A manual native release requires the current
published branch commit and a deployment receipt for that commit and instance.

For a normal production deployment, the run revision and the selected application
revision must both equal GitHub’s current commit on the configured production
branch. Check inside the release job after queueing or environment approval, and
again before migrations and workload updates after a build. A missing branch or
an inconclusive read stops the release. Reviewed immutable rollback keeps its
separate evidence requirements below. Existing Actions runs keep the workflow
and runner they started with. Install the updated managed workflow on the release
branch and start a fresh run to use these checks.

For AWS and Azure, ordinary launch keeps a recorded release wrapper when
its exact bytes still render for the applied policy and its stable runner is
supported (0.1.54 through the installed 0.1 patch, subject to the binding
reader floor). Bump the compatibility floor when a prior runner cannot read
the full project or safely release it. The 0.1.53 runner needs the original
deployment hash and rejects newer service fields even in other environments.
To adopt the
installed runner explicitly, including when using a newer spec feature, prepare
the CI workflow with `hv_launch` and `stopAfter: ci-workflow`. Review and publish
the workflow and corresponding bindings together. Receipt recognition for
rollback does not make an old wrapper suitable for new releases.

Rollback freezes the selected artifact, successful producing run, immutable
source, target identities and current execution state, then re-observes them
before dispatch. Pin the latest and source workflow attempts when dispatching.
For a rerun, require exactly one release artifact created during the successful
`deploy` job in that same attempt and re-read the source run to detect another
retry. An older run can redeploy after a newer one. Read the complete workflow
history and verify the order of deployment attempts for current and automatic
previous-release selection. Newer or running work, workflow drift and ambiguous evidence
block. A dispatch remains pending until completion and application checks.
Engine release workflows record the exact workload identities and image digests
after deployment. An explicit SHA can select the original successful receipt
for an image-only rollback through the same local cloud connection used by
`hv_deploy`. Verify the producer against its committed workflow, spec, bindings
and release attempt, including the application SHA's membership on the release
branch. Keep data, current runtime settings and the release-command job out of
the rollback plan. Application data compatibility requires separate verification.

Direct-provider receipts and an old spec revision cannot authorize rollback
without an immutable release capability. [Read-only recovery preparation](../rollback-recovery-preparation.md)
does not create that authority or certify historical artifacts as executable.

### Resuming an interrupted Google Cloud web release

If a local release stopped after submitting the release command, check the
original apply in `hv_runs` and its execution in `hv_logs`. Use the same checkout,
project, environment and single web service with `hv_deploy resumeRunId=<apply ID>`.
Check that the installed tool advertises this option. Omitting it requests a
fresh release, which may start a build and another release command.

The original local plan must match the current commit, configuration and
workloads. Hypervibe reads the original version of the build archive from
Cloud Storage, compares the bytes and build steps, and verifies the successful
execution on the bound Cloud Run job. This can incur normal storage read
charges. The only permitted Google write is switching the selected web service
to that verified image. An uncertain switch keeps the original recovery record
until verification succeeds. Reuse the same apply ID to check again.

Workflow run IDs, multi-service releases, migrations between environments,
private build tokens, worker pools and scheduled jobs are outside this path.
A branch workflow keeps its own trigger, review and release rules.

## Mobile release isolation

Keep project build code and signing inputs separate from App Store submission
credentials. Before admitting a build, verify both the server workflow commit and
the selected application commit belong to the configured release branch in the
reviewed repository. A manual force request retains this requirement.
Preparation and release jobs do not execute project checkout code;
the isolated release job revalidates the IPA, exact server evidence and original
upload identity before provider effects. Require successful jobs and artifact
timestamps correlated to the exact run attempt, and recheck immediately before
Apple mutations. A successful overall run or matching build number cannot prove
that provenance. Preserve app-scoped concurrency and the current
[API/mobile contract](../api-mobile-releases.md); optional mobile capabilities do
not become prerequisites for a server deployment.

## Cloud Monitoring alarms

Cloud Run, AWS ECS and Azure Container Apps environments with `alarms: true`
provision native cloud dashboards and alert policies read on demand by
`hv_status` with no scheduled GitHub Actions polling workflow.

On Google Cloud, use `hv_plan` and `hv_apply` (or `hv_launch` with
`stopAfter: "infrastructure"`) to review and apply Google monitoring changes
after infrastructure settles. Cloud Monitoring tracks services, jobs, dedicated
Cloud SQL instance CPU, shared Cloud SQL tenant deadlocks, Redis memory
utilization, Pub/Sub subscription backlog age and Cloud Storage server errors,
and grants the deployment identity read-only `roles/monitoring.viewer` so
`hv_status` can read alarm state. A worker pool also has a separate alert for
the Cloud Run out-of-memory log message. Metric alerts notify on opening and
closing. Google [log alerts](https://docs.cloud.google.com/monitoring/api/ref_v3/rpc/google.monitoring.v3#alertstrategy)
can notify again on repeat events and never send closing emails. Set
`alarmEmail` to one address or a list of 2–16
distinct recipients within the [Google policy limit](https://docs.cloud.google.com/monitoring/quotas).
Turning off `alarms` removes the dashboard,
alert policies, monitoring viewer grant, and any legacy observer resources.
