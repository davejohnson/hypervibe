# GCP engine implementation notes

Google Cloud uses OpenTofu as its only infrastructure engine. Cloud Run selects
it automatically; there is no engine setting. Default planning routes
to the engine and unsupported work blocks without a legacy fallback.

This page records engine ownership, implementation decisions and dated evidence.
Product scope and future priorities belong to the
[common user journey](development/user-journey.md). It is not a complete support
claim or a separate roadmap.

The dated live evidence below describes earlier revisions. It does not establish
that the current cutover has been deployed live. Verification for a later change
belongs in that change's pull request; the historical results remain bounded to
the runs described here.

## Existing-zone DNS engine

DNS records now use the same saved-plan boundary with pinned Cloudflare, Google
Cloud DNS, Route 53 and Azure DNS backends. `environment.dns` selects the provider
and exact existing zone independently of hosting. Hypervibe retains read-only
scope/ownership checks, explicit adoption, consumer ordering and certificate
readiness; OpenTofu owns record changes and encrypted native state. Domain
and email workflows do not invoke the historical direct record writers.

See the [DNS setup examples](domain-security-readiness.md#explicit-dns-intent). Zone creation,
DNSSEC/registrar changes and automatic CAA security policy mutations remain
unavailable. All four pinned provider configurations and local boundaries are
checked in ordinary CI, but their installed live lifecycle is unverified. The
dated domain evidence below predates this DNS engine and does not validate it.

## Decision

OpenTofu and the pinned Google provider own GCP infrastructure lifecycle, while Hypervibe keeps the product:
deciding what to build, the spec, approvals, secret ownership, redaction,
builds/releases, data operations and operation history. Users keep using
`hv_spec` → `hv_plan` → `hv_apply` → verification and never see OpenTofu.

The engine is shared and cloud-neutral. Each cloud supplies a backend with its own
configuration, authentication, resource identities and deployment behavior.

## Ownership map

| Responsibility | Owner |
| --- | --- |
| Understand the app, choose infrastructure, desired spec | Hypervibe |
| Explain changes and collect approval | Hypervibe |
| Calculate resource changes for migrated GCP resources | OpenTofu + Google provider |
| Execute those reviewed changes (the exact saved plan) | OpenTofu |
| Provider resource state | OpenTofu (encrypted, Hypervibe-held key) |
| Secret ownership, generation and redaction | Hypervibe |
| Builds, releases, logs, DB queries, migrations, recovery, health | Hypervibe (retained adapters) |
| Project identity, bindings, approval records, history | Hypervibe |

## Implementation

The evidence column records the original engine work; it is not a fresh run of
every listed component on the current revision.

| Piece | File | Evidence |
| --- | --- | --- |
| Cloud-neutral engine contract | `src/domain/ports/infrastructure-engine.port.ts` | Type-checked; nothing Google-specific |
| Process runner (no inherited env, timeout, SIGINT cancel, exact-value + pattern redaction, version pin check) | `src/adapters/engine/opentofu/runner.ts` | Live tests |
| Private durable state, per-state key in Hypervibe's secret store, enforced state **and** plan encryption, generated lock file, refusal to mint a new key for existing state | `src/adapters/engine/opentofu/workspace.ts` | Live tests |
| Saved plan → Hypervibe actions; unmapped addresses and `forget` block the plan; replace/delete require confirmation; apply events → per-address outcome | `src/adapters/engine/opentofu/plan-mapping.ts` | Unit + live tests |
| Plan/apply of the exact reviewed artifact (plan digest, config digest, engine + provider versions, full-approval check) | `src/adapters/engine/opentofu/engine.ts` | Live tests |
| Executor **engine segment**: one saved plan runs once; each action gets its own receipt; members report real outcomes even after an earlier failure; external prerequisites must complete first | `src/domain/plan/converge.executor.ts` | `engine-segment.executor.test.ts` |
| GCP backend: Cloud Run v2 service + public invoker, Secret Manager *references*, digest-pinned images, narrow image ownership, pinned Google provider 8.9.0 | `src/adapters/providers/gcp/tofu/gcp-engine.backend.ts` | Validated by the real provider |

Pinned: OpenTofu **1.13.9**, `hashicorp/google` **8.9.0**, with archive checksums
(darwin/linux × arm64/amd64) and lock hashes recorded in source. `tofu init` runs
with `-lockfile=readonly`, so an unexpected package fails closed.

### Live evidence (2026-11-05)

`HYPERVIBE_TOFU_BINARY=<tofu 1.13.9> npx vitest run src/adapters/engine` ran the
real binary (no cloud account needed except the provider download):

- Generated Cloud Run configuration validates against the pinned Google provider.
- Create → apply → second plan is noop with no engine segment.
- Re-applying the consumed saved plan is rejected by OpenTofu as stale.
- A tampered plan file, or approval of only part of a saved plan, is refused before start.
- With three resources where one fails, receipts are `succeeded`/`failed` per address.
- A representative secret passed as a sensitive input never appears in the saved
  plan, the state file or diagnostics; the state file contains no plaintext at all.
- For interrupted Google Cloud bucket-copy job setup, Hypervibe records the reviewed plan ID,
  timestamp and SHA-256 digest of the prior encrypted state. The next apply or repair invalidates
  that evidence. Earlier installations can verify an interrupted setup using their existing files.
- Removing the key for existing state blocks instead of creating a new key.

Read-only auth probe through the saved `cloudrun` connection for
`davejohnson/hls-property-care`: OpenTofu authenticated as
`hypervibe-deploy@hls-property-care.iam.gserviceaccount.com` and read project
`hls-property-care`. Data sources only; no state written, nothing changed.

At this initial probe, real GCP resource mutations were not yet proven. The later
live journey below records create, update and delete results from the same date.

## Infrastructure management from a clone

On the first settings write for new GCP, AWS and Azure projects linked to GitHub, Hypervibe
sets `hosting.managementState` to `project`. A deliberate `local` choice keeps
installation-owned state. Reading or updating an existing spec preserves its
previous selection. A new environment on a cloud already using project-owned state
for all its environments inherits that choice. The ordinary plan first reviews a regional versioned store,
a project-owned encryption key and their permissions. GCP may first review
enabling Cloud KMS. AWS uses S3 and KMS, Azure uses Blob Storage and Key Vault,
and Google uses Cloud Storage and Cloud KMS. Storage, retained object versions
and key operations or retention can incur cloud charges. On GCP the setup also
reviews a project tag and deny policy to protect the tagged resources.

Google only allows that deny policy on a project inside a Google organization.
A project with no parent, the usual case for a personal Google account, gets the
same store and tag without the policy, and every review of it says that the
app’s own identities may be able to read or change the records. Hypervibe
decides this from the project’s own record; when the parent cannot be read it
plans the policy as usual. The committed binding records `denyPolicy:
"no-organization"`, which an installation older than this change cannot read.
If the project later joins an organization, the store keeps working unchanged;
adding the policy then is not built. A setup that stops part way keeps what it
created: review a new plan, which creates only what is missing.

AWS setup creates an IAM role for each project state store and attaches the
existing account-wide Hypervibe app deployment policy. An operator uses a
personal IAM user or IAM Identity Center sign-in with `sts:AssumeRole`
permission for the role ARN shown in the setup plan. Each plan and apply
requests a fresh role session. The state bucket and key deny the legacy GitHub
deployment role and application roles both data access and policy changes.
Administrators can revoke a person's ability to start another role session.
AWS role credentials already issued can remain valid until expiry or explicit
session revocation. [AWS role sessions](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_revoke-sessions.html)

On Azure, the normal connection setup reviews a separate resource group for
infrastructure records. GitHub keeps its existing deployment identity and roles
on the app's group. The first setup needs authority to create both groups,
identities and role assignments. On an established project, a teammate needs
Reader access to both groups and permission to add passwords to both Entra app
registrations. An Entra member with default user permissions can manage the
applications they own. The sign-in client needs the Microsoft Graph delegated
permission `Application.ReadWrite.All`. Hypervibe verifies the existing groups
and roles before issuing that computer's credentials. To revoke an operator,
remove their app ownership or equivalent credential-management permission and
delete their computer's passwords on both registrations. Already issued access
tokens may remain valid until expiry. The infrastructure plan separately
reviews storage and key creation.
[Microsoft Graph application credential permissions](https://learn.microsoft.com/en-us/graph/api/application-addpassword?view=graph-rest-1.0)
and [Azure Reader permissions](https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/general#reader).

A Google teammate signs in with their own Google identity. It needs Service
Account Token Creator on the recorded deployment service account. Hypervibe
requests a one-hour token for that account’s verified native ID. Google GitHub
releases use the separate `hypervibe-release` account. Removing the operator’s
impersonation grant stops new sessions. A previously issued token can continue
until expiry. For an older installation connected with its own service-account
key, disable that specific key in Google IAM to revoke the credential.
[Google short-lived credentials](https://docs.cloud.google.com/iam/docs/create-short-lived-credentials-direct)
and [service account key management](https://docs.cloud.google.com/iam/docs/keys-disable-enable).

For an existing environment, select `project` on the original installation,
apply the setup plan, then review and apply the transfer of its environment,
image/build, applicable shared resources and supported bucket backup partitions.
The exact source files and destination are bound to the approved plan.
Hypervibe verifies the state contents and lineage after transfer. Application
database rows and files remain in their existing services.

Commit `.hypervibe/spec.json` and `.hypervibe/bindings.json` after this step
and after first applying a new partition. A teammate clones the repository,
connects their own cloud credentials, then uses the normal plan and apply. Each
operator reviews their own newly generated plan. The cloud backend checks its
lock and rejects a stale saved plan when another operator has applied first.

When environments share infrastructure, the first transfer moves its shared
partition. A later environment verifies and reuses that cloud history and
transfers its own local partitions. Pull the committed bindings before working
from another checkout. A local-state environment must join the project store
before changing a shared partition that another environment has claimed.
A transfer stops if it cannot read the destination or finds different state.
An exact match allows an interrupted transfer to finish without uploading again.

The shared state covers the environment graph, its build or image resources,
AWS/Azure shared dependencies and declared archive-worker partitions. Sensitive
Google project setup and archive-admin records, account setup and auxiliary DNS
state retain their existing ownership. A fresh clone may need a Google project
administrator for separately managed access changes. A project must retain its
state store, cloud key and access to them. A missing or different recorded
lineage blocks changes. Setup and transfer have offline provider and
two-installation engine coverage. Live cloud setup, access and transfer remain
unverified. For older AWS and Azure workloads, the transfer checks the original
successful apply receipts, exact configuration and native resource identities.
It uses an OpenTofu refresh-only plan on a private copy to record the verified
declarations alongside the environment state. The original stays intact.
Missing historical proof keeps the affected removal blocked until ownership
is established through the supported workflow.

## Decisions made while building

- **Encryption config via `TF_ENCRYPTION`** (HCL), never a file, so the passphrase
  exists only in the engine process environment and is redacted from output.
  OpenTofu needs static references here; the JSON form with `${...}` is rejected.
- **Lock hashes must include `h1:`** entries, not only the upstream `zh:` archive
  checksums, or validation fails after init. The recorded list came from
  `tofu providers lock` for the four supported platforms.
- **Partial engine applies are refused.** Approval must cover every address in the
  saved plan. A smaller change set needs a new reviewable plan.
- **Only an `apply_complete` event proves success.** Started-but-unfinished work is
  `unknown` → a `pending` receipt that tells the agent to observe before retrying.
  There is no automatic fallback to direct API writes.
- **`deletion_protection = false`** on engine-managed services: Hypervibe's
  confirmation gate governs deletion; provider-side protection would only break an
  approved teardown.

## Teardown

`hv_plan scope="teardown"` removes a whole Google Cloud environment as one
reviewed plan; every action needs its own confirmation:

1. Hypervibe empties each storage bucket, every version of every file. It first
   checks the bucket's labels say it belongs to this environment, and stops
   without deleting anything if the environment changed since the plan was made.
   Buckets are created without `force_destroy`, so deleting files is never a
   side effect of another change.
2. OpenTofu destroys what it created: services, workers, jobs, schedules, queues,
   the cache, buckets, the database instance and the secrets Hypervibe generated.
3. Hypervibe checks services, jobs, workers, schedules, worker wake-up workflows,
   queue topics and subscriptions, the database, cache, buckets and secrets with Google.
   If a resource remains or Google cannot confirm its removal, the environment stays
   in the spec. Run the teardown plan again to retry the check.
4. Only then are the environment's bindings cleared and the environment removed
   from the spec, so the next plan does not recreate it.

The database is deleted with its backups, and so are the environment's secrets,
including values imported from another host. An environment with custom domains is refused until the domains
are removed from the spec and applied, because teardown does not change DNS. Environment
teardown leaves the project-level setup (the Google project, its identities, the
shared image repository and the build bucket) in place.

The last step also deletes the environment's release workflow (`.github/workflows/hypervibe-release-<environment>.yml`) from the local repository, when Hypervibe wrote it; commit and push that deletion, or the next push tries to release an environment that is gone.

### Removing the Google project

`hv_connections provider="cloudrun" action="remove-project"` with `project`, the
exact `gcpProjectId` and `adminAuth="default"` deletes a Google project that
Hypervibe's own setup created. It is a preview until it is called again with the
preview's `previewId` and `confirm=true`; a preview lasts ten minutes.

It refuses, and deletes nothing, when:

- Hypervibe did not create the project. The evidence is the project in its own
  saved setup state, with the same project number Google reports now. A project
  Hypervibe was pointed at is never deleted.
- Hypervibe still records an environment in the project. Tear each one down first.
- The project still holds a Cloud Run service, job or worker pool, a database, a
  bucket other than Hypervibe's build bucket, a secret, a Redis cache, a queue or
  queue subscription, a reCAPTCHA key or an API key.
- Any of those could not be read. A failed or partial answer is unknown, not empty.

Google will not list a kind whose API is switched off in the project, and
resources can outlive their API being switched off. The preview names those
kinds as not checked instead of counting them as empty. It does not look for
schedules, workflows, container images, regional secrets or Google sign-in
clients at all.

The preview goes to the user to decide; Hypervibe tells the agent to ask, and
does not hand back a ready-made confirm call. A preview is used once.

Every check is made again on confirm, immediately before the one delete call.
Everything else in the project goes with it; the preview says so.

Google keeps a deleted project for 30 days, during which it can be restored in
the Google Cloud console. Hypervibe reports success only once Google shows the
project as scheduled for deletion. It then removes its saved Cloud Run and Cloud
SQL connections and setup record for that project, and renames the saved setup
state (`project-shared.removed-<time>`) instead of deleting it. If the result
could not be confirmed, it says so and changes nothing locally; preview again.

AWS reaches the same action with `provider="aws"` and `awsAccountId`; there it
removes Hypervibe's account access, not the account
([details](opentofu-engine-aws.md#removing-hypervibes-setup-from-the-account)).

Not built: removing Hypervibe's setup from a project it did not create
([#103](https://github.com/davejohnson/hypervibe/issues/103)).

## Release ownership with CI (Cloud Run)

The engine ignores only `template[0].containers[0].image` plus the `client` and
`client_version` markers. Every other template field stays engine-managed, so an
infrastructure apply keeps whatever image is running instead of rolling it back.
Google provider ≥ 5 treats `labels`/`annotations` as non-authoritative, so the
release annotations CI writes are not reverted.

The current engine CI writer is
[`infrastructure-engine-ci.ts`](../src/application/infrastructure-engine-ci.ts).
It preserves the read container configuration, changes the image and includes the
service `etag` in its PATCH; workflow coverage is in
[`engine-ci-workflow.test.ts`](../src/application/__tests__/engine-ci-workflow.test.ts).
The release boundary still requires image/release-metadata changes only and an
`etag` on every write. The November 5–6 live runs below did not exercise CI
releases, so they do not verify this later implementation or concurrent
release/apply behavior live.

## Runtime secrets

OpenTofu owns secret containers. Hypervibe keeps credential generation, private
value storage and version publication inside its operational secret boundary.
The one container Hypervibe creates itself is the temporary secret of a
migration copy job, which exists only while that job does and never enters
OpenTofu configuration or state ([data migration](data-migration.md#railway-to-google-cloud)).
Raw credential values do not belong in public plans or generated configuration.
Cloud Run receives Secret Manager references.

If a Google Cloud service declares `databaseEnvAliases`, Hypervibe gives it
the target database connection under the names the app reads. For example,
`POSTGRES_DB_URL: DATABASE_URL` makes both names refer to the same version of
the Cloud SQL connection secret. A Railway migration carries each service’s
mapping into the proposed environment and skips those names when importing
settings from Railway. For a target saved by an older version, add any missing
mapping to the target service in the project spec and review its next
infrastructure plan. If a previous migration imported a source database
variable under that name, Hypervibe asks for the missing mapping before
resuming. If Hypervibe asks to replace an older saved plan, generate a fresh
infrastructure plan so the review includes the corrected workload bindings.

### Limiting a secret to named services

A secret declaration may list `services`. Its reference then goes only to those
services, workers and scheduled jobs, in every environment the secret targets,
and only their identities can read it from the cloud's secret store. Without
the list, every service receives it and nothing changes for an existing spec.

```json
"secrets": {
  "SOURCE_API_KEY": {
    "ownership": "delegated",
    "principal": "source system administrator",
    "environments": ["staging"],
    "services": ["catchup"]
  }
}
```

- Every named service must exist in every environment the secret targets.
- The release command borrows the web service's configuration and identity, so
  it holds a limited secret only when the web service does.
- A service that some limited secret names runs as its own identity. Services
  that no limited secret names keep the shared runtime identity.
- Railway cannot limit a secret. A spec that asks for it there is refused; the
  secret is never given to every service instead. `services` cannot be combined
  with `credential` tracking.
- People and tools that administer the cloud account can still read every
  secret: the deployment identity, the CI release identity (it can release a
  service that runs as the named identity), and account owners. The boundary is
  between an environment's own services.

#### Google Cloud

Setup grants the shared runtime identity Secret Accessor on the whole project,
so leaving a secret out of a service's environment is not enough. Two things
make the limit real, and both are project IAM that only an administrator can
change, so they are one reviewed setup step
(`hv_connections provider="cloudrun" action="prepare" environment="<env>" secretScopeAccess="lifecycle"`,
preview then confirm):

1. Each named service gets its own service account. The deployment identity
   (and the CI release identity, when CI is set up) may deploy as it. It
   receives the shared identity's Cloud SQL and Pub/Sub project roles, object
   access only on the buckets the service is wired to (`injectInto`), and
   project-wide Secret Accessor.
2. Every project-wide Secret Accessor grant that must not reach a limited
   secret carries an IAM condition excluding that secret and its versions: the
   shared runtime identity's grant, and the grant of every service identity the
   secret does not name. Changing a condition replaces the grant; the new grant
   is created before the old one is removed.

A grant is narrowed only once no workload that runs as that identity still
holds the secret, because Cloud Run cannot start an instance whose identity
lost a secret it references. Hypervibe records, from each refreshed plan and
each completed apply, what every workload runs as and references. So:

Which flow applies depends on whether the environment has ever created the
secret, not on whether you consider it new:

- **The environment has never created the secret** (it is not yet in Secret
  Manager for this environment), or the environment has no workloads yet: the
  first setup step already closes it to the shared identity. Run the setup
  step, check that its result lists the secret under `cannotRead` for the
  shared runtime identity and nothing under `notYetEnforced`, then `hv_plan`
  and `hv_apply`. The value is stored only after the secret is closed.
- **The secret already exists in the environment** (services hold it, or held
  it), or its list of services changes: three steps.
  1. Setup step. It creates identities and narrows nothing; its result says
     `NOT YET ENFORCED`.
  2. `hv_plan` and `hv_apply`. The named service moves to its identity; the
     others drop the reference. The plan warnings, the `hv_apply` result and
     `hv_status` all say `NOT YET ENFORCED` or name the next step, and further
     plans for the environment are blocked.
  3. Setup step again. It narrows the grants and verifies them.
  Until step 3 is confirmed and verified, every service that runs as the shared
  identity can still read the secret. **Do not store or rotate in the real
  value before then.** If the secret already holds a real value, treat it as
  known to the other services and rotate it after step 3.

A successful setup lists limits still waiting on the rollout in
`notYetEnforced`. Run `hv_plan` or `hv_status` for a current access check.

After a confirmed setup Hypervibe reads, with the administrator sign-in:

- the project IAM policy: each identity has exactly one Secret Accessor
  binding with exactly the reviewed condition, and no workload identity holds
  Owner, Editor, Secret Manager Admin, Service Account User, Token Creator,
  Service Account Admin, Service Account Key Admin, Workload Identity User, Security
  Admin, Project IAM Admin, Cloud Run Admin or Cloud Run Developer on the project;
- the IAM policy of each limited secret that exists: no excluded identity (and
  not everyone) holds any role directly on it;
- each service identity: present, enabled, and no other workload identity (and
  not everyone) holds any role on it, so none can act as it or mint its tokens.

Ordinary plans for a Google project with limited secrets repeat these reads.
Status and the apply result also check current access before reporting an
enforced limit. These checks use the deployment connection. The service identity
setup approval gives it read access to the project's IAM policy and the
policies on the service accounts in that setup. Its existing Secret Manager
role covers the secret policies. If an older setup already allows these reads,
planning continues. Otherwise preview and confirm the service identity setup
once to add the missing grants.

Planning stops when access has changed or any required policy is unreadable.
The check covers directly attached policies at the time of the read, including
grants to all service accounts in the project. A grant to service accounts in
a folder or organization can include the app, so Hypervibe cannot confirm the
limit from that policy alone.
Custom roles and policies inherited from a folder or organisation are outside
its scope.

A missing local workload record never reopens a secret: an exclusion the saved
setup already has is kept.

`hv_plan` is blocked whenever the verified setup is not exactly what the spec
and the recorded workloads call for: a missing identity, a secret the shared
identity can still read after services stopped holding it, or a lock that would
deny a service a secret the plan is about to give it. The record of verified
setup and of workloads is local to the machine that ran setup and apply.

Refused instead of weakened:

- a limited secret that names a SQL-polling on-demand worker (`onDemand.pendingWorkQuery`; its waker must act as the worker's identity). Queue-triggered `mode: "on-demand"` workers run as private Cloud Run services and support limited secrets;
- `gcpRuntimeSecretGrants` together with a stored secret limited to named services, and any per-secret
  grant to the shared identity that is still recorded;
- a project that carries the migration copy restriction on the same grant.

With project-wide grants, every identity can read secrets that name no services,
including those of other environments in the same Google Cloud project. Database access
is shared (one database login per environment). Pub/Sub roles are project-wide
for every identity. The shared runtime identity keeps project-wide object
access where storage setup granted it; only service identities are limited to
their buckets. A service identity stays in the project after its service stops
being named.

#### AWS

Each named service runs as its own IAM role (task and execution role), and only
those roles list the secret's Parameter Store parameter. Every other workload
keeps the shared runtime role, which in such an environment can no longer read
the parameter, start tasks, pass roles or change schedules: with those it could
start the named job with its own command and print the value. Scheduled jobs
and on-demand worker wakers are started by a separate control role that only
AWS's scheduler services can assume and that cannot read parameters. The CI
release role may pass exactly the roles of the workloads it releases. All of
this is in the environment's own plan; there is no separate setup step.

Limiting a secret on a live environment adds the roles, updates policies,
schedules and services in place and registers new task definition revisions.
No bucket, database or stored parameter is replaced. In such an environment
each role's inline policy and managed-policy attachments are declared
exclusive, so a policy attached outside Hypervibe is removed by the next apply
instead of widening the role; nothing reads live IAM between applies. A package token
(`NPM_TOKEN`, `NODE_AUTH_TOKEN`) cannot be limited. AWS has no release command.

Not isolated: storage buckets (every role keeps every bucket of the
environment) and the database login are shared by all services.

#### Azure

Each named service runs as its own user-assigned managed identity, the only
identity attached to that Container App or job. It holds Key Vault Secrets User
on each secret it receives, one assignment per secret. The shared runtime
identity keeps no role on a limited secret or on any scope that contains it.
All of this is in the environment's own plan. Each plan with a limited secret
also lists the shared identity's role assignments in Azure and is blocked if a
built-in role that reads vault secrets, changes access or uses other
identities (Key Vault Secrets User/Officer/Administrator, Key Vault Data Access Administrator, Owner, Contributor,
User Access Administrator, RBAC Administrator, Managed Identity
Operator/Contributor) sits at the secret, its vault, the resource group or the
subscription. Custom roles, roles held through a group and management-group
scopes are not checked.

Limiting a secret on a live environment creates the identity and its roles,
removes the shared identity's role on that secret and updates the apps. For a
minute or two during that apply a named service that restarts may fail to load
the secret. A package token and the on-demand worker's scale-rule login cannot
be limited. Azure has no release command. With a limited secret the shared
identity's role wait is tied to its role set, so removing a limit waits for the
new role before the other apps are updated.

Not isolated: the database login is shared. Services that keep the shared
identity keep storage-account-wide access; a named service has storage access
only when storage is wired to it (`injectInto`), so a named service that used
storage without being wired loses it.

#### On every cloud

All services of an environment run the same image, so the limit protects
against one compromised service, not against whoever writes or releases the
code. A value that other services held before it was limited stays known to
them: rotate it after the limit is in force. A named service can still pass
the value on, for example by writing it to the shared database.

## Cross-cloud boundaries

Shared: runner, saved-plan handling, encryption, state layout, approvals, engine
segments and receipts. Per cloud: configuration, authentication, resource mapping.

- AWS and Azure must never need a Google account or GCS bucket for state. Local
  state is keyed by `provider/project/environment/partition`. A future shared
  backend is chosen per cloud (S3 for AWS, Blob for Azure, GCS for GCP).
- Secret Manager references stay inside the GCP backend.
- The Cloud Run CI image split is a GCP decision, not a model every cloud must use.
- AWS decisions (access, runtimes, database network): [OpenTofu engine on AWS](opentofu-engine-aws.md).
- Azure decisions (access, shared testing resources, runtimes, costs, teardown): [OpenTofu engine on Azure](opentofu-engine-azure.md).

### Which workload is running?

Health, logs and masked setting reads resolve the saved workload address in
the selected environment. A worker can run as a service, a job or a native
worker pool. AWS and Azure retain the full provider ID and native resource
type. Google uses separate service, job and worker pool names. During an
interrupted conversion the infrastructure engine keeps the earlier service
for recovery. A read cannot choose between two active identities.

Deployment health checks a saved Google resource UID or AWS and Azure
creation time when one exists. A mismatch or an unreadable saved identity
leaves health unknown and omits activity counts. Existing records without
a creation time retain their previous checks. A successful infrastructure
apply records the creation time for ordinary ECS services as well as Express
gateways. Cloud Run needs a ready condition for the current service. Its URL
alone cannot establish readiness.

For Cloud Run, `hv_inspect` checks the [worker pool list](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.workerPools/list)
against the saved identities. A failed list or a replacement makes coverage
unknown. `hv_secrets` checks the [exact pool](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.workerPools/get)
and its owner before displaying setting names. A worker pool entry in
`hv_logs` deployment results describes its current status. It does not include
revision history. Neither healthy status nor setting names prove an external
provider accepted a token.

## User interaction

The [common user journey](development/user-journey.md) owns the product contract
for all three clouds. Project creation, API enablement, IAM, deployment identities,
storage, secrets, deployment and verification belong to Hypervibe. Payment
verification and organization admin consent may still need a person. The GCP
implementation notes below do not establish that every step of that contract is
available or verified.

## GCP ownership

Project bootstrap and preparation use a separate project-shared OpenTofu state
for project/billing setup, APIs, identities, IAM, private build storage, image
repositories and keyless CI trust. Billing choice does not approve these changes;
the saved setup plan has its own confirmation.

To put production in its own Google Cloud project, set
`environments.production.hosting.gcpProjectId` alongside `provider: "cloudrun"`.
With `hv_migrate`, pass `gcpProjectId` when proposing the new target environment.
Subsequent calls use that saved selection. Run `hv_launch` for that environment,
or select the same environment in `hv_connections` for bootstrap and preparation.
Hypervibe checks the selected project's own connection first. If none is saved,
it can use a verified Cloud Run or Cloud SQL connection for the exact repository
when the service-account key identifies the selected project. Project setup,
access reviews and environment resource ownership keep their existing scopes.
Environments that omit the field keep using the repository connection. If its
project changes, use `hv_spec` to set `hosting.gcpProjectId` to the project's
ID recorded in the environment binding. When migration proposes missing setup
for an already bound Google environment, the proposal retains its project and region.
Moving a deployed environment requires a separate migration target.

Environment resources use environment-owned engine state. Operational helpers
verify prerequisites and stop if they are absent or unknown. Builds do not
create repositories; one-off tasks do not create runner infrastructure. Preserve
sign-in, credential values, image builds/releases, logs, health, SQL and object
transfer operations. Existing Railway infrastructure continues through its
retained lifecycle.

### Prepare the target app's secret access

Before removing individual grants, use `hv_connections provider="cloudrun" action="prepare" environment="<env>" workerAccess="check"`.
Under `workerAccessObservation.runtimeBaseProjectGrants`, check the runtime account and the
[Secret Accessor role](https://docs.cloud.google.com/secret-manager/docs/access-control).
Only direct, unconditional project grants count as present. A failed policy read or
unverified account gives an unknown result. The separate `allPresent` field covers worker
wake-up only. Neither result proves that a running service can read a particular secret.

In the target environment's existing Cloud Run hosting settings, set
`gcpRuntimeSecretGrants` to `"per-secret"` with `hv_spec`. Run `hv_plan` with
`scope="infrastructure"` and review each `secret-runtime-access:` action. It
names the Google secret and the service account that will receive Secret
Accessor on that secret's enabled versions. Confirm the desired actions with `hv_apply`. The environment owns
these grants, so removing a secret reference from every workload or removing
the setting produces a reviewed removal.

Only secrets referenced by a service, worker, scheduled job or release job
qualify. A build-only token, an empty import slot or a container merely found
in the project receives no grant from this preparation. Existing direct grants
outside the environment's engine state block implicit adoption. Hypervibe also
preserves an existing grant if its local apply record cannot confirm the
original secret, including after an interrupted apply. Project-wide
grants still apply, and the private transfer still needs its own reviewed job
and isolated credentials.

#### Give a Cloud Run service its own account before connecting AI

A worker can have a [service identity](https://docs.cloud.google.com/run/docs/configuring/services/service-identity)
before OpenAI or Anthropic knows about it. Existing projects keep the shared
account and their existing grant addresses unless you opt in.

1. In a dedicated Google project using `hosting.gcpRuntimeSecretGrants: "per-secret"`,
   set `gcpRuntimeIdentity: "dedicated"` on the service in `hv_spec`. Leave the
   current credential in place. Choose a service that runs independently of the
   release command and does not run on demand.
   To limit the account's access to stored app secrets, set
   `gcpRuntimeAppSecrets` on that service to a list of secret names, such as
   `["MODEL_KEY"]`. Each name must be a stored app secret declared for this
   environment. This excludes unlisted keys, including values copied in during
   migration. Use `[]` for no app secrets. Omitting the field preserves the
   existing behavior. Database, cache, bucket connections and federated
   credentials keep their own wiring. Names must map to distinct Google
   secrets. For example, `MODEL_KEY` and `MODEL__KEY` map to the same secret,
   so Hypervibe blocks planning and collection until the conflict is resolved.
2. Preview `hv_connections provider="cloudrun" action="prepare" environment="production" secretScopeAccess="lifecycle"`
   with your environment name. Review the account, deployment permissions and runtime roles.
   Confirm this setup separately. It records the verified numeric Google account ID
   locally and leaves the shared account's project grants and transfer restrictions alone.
3. Review `hv_plan` and approve the intended `hv_apply`. Each account gets its own
   [secret grants](https://docs.cloud.google.com/secret-manager/docs/access-control)
   for the secrets its workloads reference. Changing the service account can restart
   the workload. Verify the running workload before connecting a provider.
4. Use `hv_connections action="connect"` with the AI provider, environment and
   service. Hypervibe checks the Google account, attached workloads and current
   permissions when opening the form and again before creating trust. Review the
   returned federated credential and its named services in a separate app change.
   When replacing a stored key with federation, remove its name from the list
   in that same change. Keep the empty list if that was the last key.

Individual grants cannot undo broader IAM permissions. Do not mix this setup
with project-wide exclusions for stored secrets limited to named services
in the same Google project.

### Replace a stored AI key with workload identity

Once the provider trusts the workload and the app supports keyless access,
change the existing credential to federated ownership in the target environment.
Review one infrastructure plan for the workload change and deletion of the
matching managed secret. Check every service that used the old key. The
workload can restart and an old revision may stop working without the key.

The plan names the key and the cloud store. Google Secret Manager deletes the
container and its versions. AWS deletes the Parameter Store parameter. Azure
deletes the Key Vault secret without purging recoverable versions. A missing
ownership record, a different conflicting key or a changed version can block
the switch. If a change is interrupted, make a fresh plan to check what remains.

Verify the app can use its new identity. Deleting the cloud copy does not
revoke the original key at the AI provider or change another environment.
Revoke the original at the issuer once all its users have switched.

To roll back, restore a working credential before removing the service's
federated configuration and dedicated identity. On Google, review the plan
that moves the workload back and removes its individual grants. The service
account remains in the project. Revoke unused trust separately at the AI provider.

### App secret access on AWS and Azure

The Cloud Run setting applies only to Google Cloud. The other engines grant app
access as part of the environment's existing infrastructure plan.

- **AWS.** ECS uses one environment role for task execution and for running
  containers. Its app-secret policy names individual Parameter Store parameters.
  With an on-demand worker, that same role can read any Secrets Manager secret
  under `hypervibe/<environment-prefix>/`, where the worker's database login
  lives. The account deploy role can manage
  parameters and secrets across Hypervibe's namespace. The setup permissions
  boundary caps what an app role can receive. [AWS engine](opentofu-engine-aws.md)
  · [AWS permissions boundaries](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html)
- **Azure.** Container Apps and jobs share an environment identity with Key Vault
  Secrets User on each named app secret, including the query credential for an
  on-demand worker. The project's deployment identity holds Key Vault Secrets
  Officer on the resource group. Permissions inherited from a parent scope
  still apply alongside individual secret grants. [Azure engine](opentofu-engine-azure.md)
  · [Azure role scopes](https://learn.microsoft.com/en-us/azure/role-based-access-control/scope-overview)

These identities live with the environment or its deployment setup. Neither
engine provisions a temporary identity to copy a private database or files.
`hv_migrate` can copy runtime settings to AWS. Azure migration is unavailable.

## Flow exercised by the early GCP implementation

1. `hv_spec` with `environments.<env>.hosting = { provider: "cloudrun" }`.
2. `hv_connections action="bootstrap"`: preview, choose a billing account, confirm.
   Hypervibe creates the project, deployment and runtime identities and connections.
   If Google creates the project but refuses its billing account, preview the
   same project with another open account. Hypervibe verifies that the project
   is still unbilled and offers to repair its local setup record if needed. If a retry
   with the first account also fails, you can still choose another account.
   Review and approve the billing plan for the account you want to use.
3. `hv_plan scope="infrastructure"` → `hv_apply` (with confirmations for billable or
   destructive actions). Hypervibe generates its secrets into Secret Manager;
   OpenTofu creates the services from a placeholder image (`cloudrun/container/hello`, pinned).
4. `hv_deploy` builds from the git remote and releases it: a recorded plan run under
   the environment lock that changes only the running image (etag-guarded), then
   checks the health path.
5. Teardown: `hv_plan scope="teardown"` → `hv_apply` with confirmations (see [Teardown](#teardown)).

The pinned OpenTofu binary is downloaded and checksum-verified on first use into
`~/.hypervibe/engine/bin`; providers are cached in `~/.hypervibe/engine/plugins`.

## Live journey (2026-11-05)

Fresh repository `davejohnson/hypervibe-engine-pilot`, fresh project
`hv-hypervibe-engine--eb0c996d`, separate Hypervibe data directory:

| Step | Result |
| --- | --- |
| Connect (bootstrap preview → billing choice → confirm) | Project, identities, verified connections |
| Plan/apply infrastructure | Secret generated + stored; service and public access created (per-address receipts) |
| Release v1 | Built as the deployment identity; image-only change; `/health` 200 with secret present |
| Release newer code (b2) | New digest running |
| Change config (`APP_VERSION` v1→v2) via OpenTofu | In-place template update; **b2 digest still running** |
| Plan with no changes | 0 actions |
| Plan → release b3 → apply old plan | **Refused** ("A service changed since this plan"); b3 kept |
| Unconfirmed teardown | Refused before any change |
| Confirmed teardown | Service then secret deleted; URL 404; next plan empty |

Not exercised in this November 5 run: CI releases (then blocked for engine
environments), concurrent multi-machine execution, Cloud SQL or domains. CI is
now implemented as described above; database and domain evidence follows below.

## Problems found and fixed along the way

- **New-project setup failed at step one.** Resource Manager answers 403 for a project
  id that does not exist; bootstrap treated that as an error. It now confirms with a
  project search and treats an invisible id as not yet created (creation is atomic on a
  globally unique id, so nothing foreign can be adopted).
- **Billing failures were opaque** ("HTTP 400"). Recognized Google conditions (billing
  account at its project limit, project quota, missing billing permission) now produce
  plain-language next steps.
- **Builds failed in new projects.** New projects build as the Compute Engine default
  account (Editor). Hypervibe never acts as it: setup now lets the deployment identity
  act as itself and write build logs, and builds fall back to running as that identity.
  This also affects the standard (non-engine) Cloud Run path.
- Pattern redaction could silently corrupt OpenTofu JSON; machine-readable output now
  uses exact-value redaction only, and every diagnostic gets the full scrub.
- An environment with no services generated invalid configuration, and deletions of
  removed services were flagged as unmanaged; both fixed for teardown.
- A saved plan could have rolled back a release made after it; applies now refuse when a
  service's generation changed since planning, and releases share the apply lock.

## Database, domain, storage, launch (2026-11-06)

| Capability | Ownership | Live evidence |
| --- | --- | --- |
| Cloud SQL Postgres | OpenTofu: instance (backups + PITR at creation; existing protection preserved), database. Hypervibe: login, generated password, `DATABASE_URL` secret | Created; login set; service wired in round 2; app writes/reads rows; later config apply kept login, data and image |
| Custom domain | Hypervibe: ownership proof (TXT + Site Verification API), DNS-only records, certificate wait. OpenTofu: Cloud Run domain mapping | `pilot.hypervibe.dev` verified and mapped with no Search Console step; certificate was still issuing when last checked |
| Cloud Storage | OpenTofu: private bucket, object access for the runtime identity | Validated and planned; not yet created live (see below) |
| Local-commit builds | Hypervibe: `git archive` of HEAD → private expiring bucket → Cloud Build as the deployment identity | An unpushed local commit was built and released |
| `hv_launch` | Orchestrates everything above | Stops at the cost/approval step with plain-language changes and estimates; the confirmed run was not executed (DNS for a new hostname needs owner approval) |
| Browser sign-in | Loopback OAuth + PKCE when no local Google login exists | Unit-tested; needs Hypervibe's registered Google OAuth client to run live |

Design notes:

- The database password never enters OpenTofu, so no engine apply can restore an old
  one. First deployments take two rounds (database, then wiring once the login exists);
  `hv_launch` runs both.
- The Google provider treats a pending certificate as success for domain mappings but
  fails when ownership is unverified, so verification and DNS precede the mapping.
- Hypervibe never overwrites DNS records it did not create and removes only the exact
  Google targets it wrote.

### Dedicated Cloud SQL application permissions

New dedicated Cloud SQL declarations written by `hv_spec` and newly proposed migration destinations record `database.appAccess: "database-only"`. Hypervibe creates two application logins with the ability to act as `app_owner` for migrations. They cannot administer PostgreSQL roles or create databases. OpenTofu manages a separate setup login on fresh instances. Its credential stays out of the app, the connection secret and OpenTofu state.

The policy removes privileges granted to every login through PostgreSQL's `PUBLIC` role on the environment's `app` database. The two application logins retain explicit connection rights. An on-demand worker uses its reviewed IAM login to connect and read the app's tables. Hypervibe checks for other logins that depend on public access and stops for review if their privileges would change. PostgreSQL's own maintenance accounts retain their access. Other databases on the server keep their own access lists.

An upgrade preserves existing database declarations and credentials. To change one existing dedicated environment, set `environments.<name>.database.appAccess` to `"database-only"` with `hv_spec`. Review the `database-access:postgres` action from `hv_plan` and confirm it with `hv_apply`. The action keeps the app's current password, `DATABASE_URL` version and object ownership.

On PostgreSQL 16 and later, a database initialized by an older Hypervibe release can carry an automatic grant that lets `app_a` grant `app_owner` to other logins. Hypervibe checks for this grant after Cloud SQL updates both logins. If it remains, the upgrade stops. Ask Cloud SQL support to remove the creator’s `ADMIN OPTION` while preserving ordinary `app_owner` membership for both logins, then run the permission plan again. [PostgreSQL creator grants](https://www.postgresql.org/docs/16/role-attributes.html)

A database moving from shared to dedicated placement finishes the move before a separate permission review. Moving a restricted dedicated database onto the shared server is currently blocked. The move cannot reproduce the dedicated database's explicit connection grants on the shared database.

### Automatic storage tiering

`environments.<env>.storage.<name>.autoTiering: true` turns on Cloud Storage
[Autoclass](https://docs.cloud.google.com/storage/docs/autoclass) for that one
bucket. It is off unless set, and a spec without it produces the same bucket
configuration as before the setting existed.

- The bucket is updated in place. `autoclass` is not a field the pinned Google
  provider recreates a bucket for, and it can be turned on for a bucket that
  already holds files. A plan that proposes replacing a bucket is still shown
  as a data-bearing replacement that needs its own approval, and buckets are
  created without `force_destroy`.
- The coldest class is Nearline (`terminal_storage_class`). Files of 128 KiB or
  more that are not read for 30 days move to Nearline and return to Standard
  when read. Every class is read instantly. Nearline is chosen over Archive
  because, if tiering is later turned off, files keep their class and Nearline
  has the smallest read fee and shortest minimum storage time.
- While it is on Google charges a management fee and no retrieval or
  early-deletion fees, plus a one-time enablement charge for a bucket that
  already holds files. The plan says so on the storage action, and turning it
  on or off needs that action's own approval.
- Versioning and the 30-day cleanup of replaced files stay. Google refuses
  Autoclass beside a lifecycle rule that sets or matches a storage class;
  Hypervibe writes only a Delete rule.
- Removing the setting turns Autoclass off in place. Nothing is deleted or
  moved: files keep the class they have, ordinary Nearline charges apply to
  those left there, and Google refuses to turn it back on for one day.
- Composing objects fails in an Autoclass bucket unless every source object is
  in Standard. An app that composes objects should leave the setting off.

On AWS the same setting adds a lifecycle rule that moves files of 128 KB or
more to S3 Intelligent-Tiering; only its automatic, instantly readable tiers
are used. Removing it stops new moves and leaves moved files where they are.
On Azure, the environment's containers share one locally redundant storage
account. Smart tier is generally available in regions with zone redundancy and
requires a zone-redundant Standard GPv2 account. Enabling it changes the default
for eligible block blobs in every container. Hypervibe therefore declines a
request to enable it on one container. Azure charges for monitoring objects
larger than 128 KiB and bills access operations at hot-tier rates. Smart tier
waives data retrieval fees. [Microsoft's Smart tier documentation](https://learn.microsoft.com/en-us/azure/storage/blobs/access-tiers-smart)

Hypervibe's pinned AzureRM 5.11.0 exposes Smart tier on the storage account.
[Account settings](https://github.com/hashicorp/terraform-provider-azurerm/blob/v5.11.0/website/docs/r/storage_account.html.markdown)
and [container settings](https://github.com/hashicorp/terraform-provider-azurerm/blob/v5.11.0/website/docs/r/storage_container.html.markdown).

The spec also refuses the setting for Railway and for buckets the environment's
engine does not manage.

No live run has been made of this setting on any cloud.

## One database server per app (opt-in, 2026-11-23)

Status: implemented for Google Cloud behind `database.placement: "app"`, verified
offline only (an in-memory stand-in for Google, a real local PostgreSQL for every
SQL statement, through the planner, the saved-plan check and apply). It has not
been run against Google Cloud. Without the field nothing changes: an environment
keeps a database server of its own. The plan is in
[#830](https://github.com/davejohnson/hypervibe/issues/830).

What the person gets: every environment that opts in has its own PostgreSQL
database and its own logins on one Cloud SQL server per app (per Hypervibe
project, Google project and region). The server is paid for once (the smallest
size, about US$10 a month plus storage, the same approximate list price quoted
for the smallest dedicated database), however many environments use it. Their
data is separate; the machine is shared, so heavy load in one can slow the
others, and a restore or a PostgreSQL upgrade covers the whole server.

| Piece | Owner |
| --- | --- |
| The server | OpenTofu, in a saved state of its own (`project-shared` partition), never in an environment's state. Its configuration holds the instance and nothing else |
| The administrator login | Hypervibe. Its password is stored nowhere: every workload of the app may read the project's secrets, so a stored one would let staging's code administer production's database. Each apply that needs the administrator sets a fresh random password through Google's API, uses it in memory and forgets it |
| An environment's database, owner role and two logins | Hypervibe, as SQL through the administrator login (`tenant-database.ts`), marked with the environment's id |
| `DATABASE_URL` | The environment's own secret, same id and labels as for a dedicated database. Services get the server's literal connection name; the environment's configuration contains no Cloud SQL resource |

All of it sits in `src/application/shared-database/`, and the Google planner
reaches it only through `index.ts`: plan (actions, the connection for workloads,
the secret version) and apply (run one action; the step itself says what to
record). Guard tests fail if the planner, the workload generator or the
dedicated-database module mention its internals, and the architecture test
refuses imports of its other files.

Rules it enforces:

- Plans read no database and set no password. Everything a plan needs comes
  from Google's list of servers, the environment's secret and its saved record.
  A list Google marks as incomplete (a region it could not reach) is "unknown",
  never "no server".
- An environment's plan creates the server only when Google lists none. A
  server that exists is never changed from an environment's plan.
- The database is written down before it is created, so an interrupted apply
  can always be finished or torn down. A new database is created only when the
  server itself says none exists and none was ever finished for that
  environment; a finished one that has gone missing blocks.
- A new password is proven to open that environment's database before it is
  published. When an earlier release already issued a replacement, a fresh
  plan can retire the previous login after every service and job uses the
  reviewed version. A credential write with a lost acknowledgement is repaired
  without replacing the login the app currently uses.
- Two applies at once is normal. Whoever is turned away (a replaced
  administrator password, Cloud SQL busy with another change) is told to run
  again; it is never reported as damage.
- Tearing down an environment, or removing its database from the spec, deletes
  only its own database after confirmation, and keeps its record until its
  logins are gone too. "Server not found" is never read as "database gone".
- Each new tenant database allows five simultaneous connections. Existing
  databases keep their allocation.

Removing the server has its own plan, apart from any environment:
`hv_plan project="<name>" scope="shared-database" intent="remove"`, then
`hv_apply` with the confirmation the plan asks for. It takes two rounds, each
planned and confirmed on its own: the first turns off deletion protection, the
second deletes the server and its backups. It is refused at plan while any
environment's saved record still has a database on the server, and each step
checks again at apply: it holds the lock every allocation needs, reads the
server's own list and refuses while any database is on it, marked by Hypervibe
or not. If an environment needs a database on the existing server while
protection is off, its normal plan offers to keep the server, turn protection
on, and add the database with one approval. Hypervibe confirms the setting
under the same lock before creating the database. A previous allocation plan
that did not include the protection change needs a fresh review.

When the last environment's database is released, the result says the
server is still running and billed and names this call;
`hv_connections action="remove-project"` does the same when a database is what
is left in the project. Add `env` when the app has environments in more than
one Google project or region. Verified offline through `hv_plan` and
`hv_apply`; not yet run against Google Cloud.

Not available on the shared server yet; each is refused with a plain message
before anything is requested or created: on-demand workers that count pending
work, migration from it (by spec or by saved record), migration to it from
anything but a Railway PostgreSQL database, declarative
`dataMigration`, direct queries (`hv_db_query`), `database.size`,
`database.version`, `deletionProtection: true` (only the server is protected;
removing an environment's database always asks for confirmation). Moving an
existing database onto it or off it is described below. Backups, checkpoints and restore drills
from the spec are refused for every engine database already. Extensions
cannot be installed by the app's logins there. `hv_migrate` from Railway
checks the source for them before exporting and refuses; an app that installs
one later, in its own migrations, fails there, so such an app must keep its
own server for now.

`hv_migrate` from a Railway PostgreSQL database into an environment's database
on the shared server is implemented and has not been run live
([what it does and refuses](data-migration.md#into-a-database-on-the-apps-shared-database-server)).

Run once against Google Cloud on November 23, 2026 (Hypervibe 0.1.52, a new
project in `us-central1`, a scratch app with one web service and two
environments). Each step went through `hv_plan` and `hv_apply` from the CLI and
succeeded:

- The first environment's plan created the server and that environment's
  database; the second environment's plan found the server and only added its
  own database. Both apps then read and wrote their database through the
  Cloud SQL socket, and a row written through one was not visible to the other.
- The administrator login created through the Cloud SQL Admin API could create
  the databases and roles, and setting its password through the Admin API on
  each apply worked. Cloud SQL accepted the pre-hashed (SCRAM) passwords and
  `PASSWORD NULL` for the environments' logins.
- In that release, rotation placed a new password on the idle login, services moved
  to the new secret version, previous login switched off. The app kept
  answering throughout and the other environment was untouched.
- Server removal was refused while both environments used the server. After
  tearing down one environment the other kept working. After both were torn
  down, deletion protection was turned off and the server was deleted in two
  confirmed plans.

That is one run. Not exercised by it, and still unconfirmed:

- Two environments applying at the same moment, and the HTTP 409 answer when
  the server is busy with another change.
- Taking over a server whose create was interrupted (the import id format).
- A list response carrying the warnings field for an unreachable region.
- That the smallest tier allows about 25 connections. Hypervibe budgets 20 of
  them across the app's environments (`database.connections`, 5 each unless
  set) and refuses a setup that asks for more.
- Approving a removal plan on the review page (chat approval was used).
- Deleting the Google project while the server's deletion protection is on.
- An app spanning more than one Google project or region.

Moving a database off the shared server to a server of its own is described
below; the opposite direction is not available and is still refused. Both rest
on the copy-and-verify job (`src/application/database-move-copy.ts`), tested
offline against two local PostgreSQL servers and run on Google Cloud once (see
the live run below). In order, it:

1. checks that each connection names one server and that the two reach
   exactly the two databases its caller named, the right way round, created
   with the same text encoding and sort order, before it reads or clears
   anything;
2. requires the new database to hold nothing, judged by PostgreSQL's own dump
   of it, and clears it only when its caller allows that and nothing in it
   belongs to another owner;
3. dumps the source and inventories it in one snapshot, and refuses what a
   copy cannot carry over: any privilege granted or taken away (named in the
   refusal, statement by statement), objects of another owner, settings made on the database or the app's role, access the
   database itself grants to other roles, subscriptions, extensions that keep
   data of their own and, onto the shared server, any extension. The one
   exception is a role named by the caller that holds exactly the access
   Hypervibe gives it again afterwards (use of the `public` schema, reading
   every table and view in it, and reading tables made there later) and
   nothing else;
4. only then clears the new database if allowed, checks it is empty again, and
   restores, stopping on any error;
5. compares every table's rows, every sequence, every large object's bytes,
   every extension's version and the whole dumped text of every definition
   with the source as it was at the dump. A comment on the `public` schema
   comes along with everything else.

Accepted limits of that job:

- The secrets holding both connection strings can be read by the app's own
  cloud identity, like every secret in the project. One person owns all of
  them, so the copy has no separate identity; the rule is only that neither is
  ever mounted into a service.
- Nothing stops another session writing to the new database while the copy
  runs. It is a database the move itself made, with no app login until the
  switch; the job checks it is empty right before the restore and does not
  lock it.
- Tables and sequences that belong to an extension are not compared unless the
  extension registered them as its own data, in which case the move is
  refused. An extension that keeps data without registering it is not noticed.
- On the shared server everyone but the environment's own role is shut out of
  its database; on a server of its own the database is open to that server's
  roles as PostgreSQL makes it. That difference is Hypervibe's own and is not
  treated as a privilege lost or gained.
- A database that hv_migrate once filled has its `public` schema without the
  usual access for everyone. That counts as a privilege taken away, so such a
  database is refused until moves handle it.
- The dump is held in the job's own scratch space, so a database larger than
  that cannot be moved this way.
- Security labels are copied but not compared.
- A sequence's value is outside any snapshot, so the copy is only made with
  the app paused; there is no rehearsal mode. The job always clears its
  target first: the target is a database the move made and no app wrote to.
- Not confirmed on Google Cloud: that the job's image runs the script (its
  shell is BusyBox `ash`; the tests use `dash` where there is one), that one
  job can mount two database servers, and that Cloud Run fails a run whose
  task exits non-zero, which is why every refusal exits 0.

### The shared server's PostgreSQL version (implemented, upgrade run live once 2026-12-04)

The server has one PostgreSQL version for every environment on it: the one
Google reports. Hypervibe has no default version: a new server is created at
the first environment's `database.version`, and a plan without one stops and
tells the agent to find Google's current stable version, save it and say which
it chose (the general rule is in `src/domain/spec/software-versions.ts`). A
later environment in the same app records the version the app already runs.
Which versions exist is read from Google when a server is created or upgraded;
that list includes previews, so it limits the choice and never makes it.

- `database.version` on an environment with `"placement": "app"` means "at
  least this version". When it is newer than the server, that environment's
  `hv_plan` shows one confirmed step, `shared-database:upgrade-server`, which
  upgrades the whole server in place and names every environment whose
  database is on it. Those databases are unavailable while Google does this
  (about 45 minutes on the smallest server in the live run). It cannot be
  undone: a server's version never goes down. The engine waits 30 minutes;
  when Google takes longer the step reports "still upgrading", Google carries
  on, and the next `hv_plan` shows nothing left to do once the server is ready.
- The step is accepted only when OpenTofu's plan is an in-place update of that
  exact server that changes its version and nothing else. A replacement, or a
  plan that carries any other change or unknown value, is refused.
- A version older than the server's changes nothing and is reported as a
  warning. Every other change to the server (protection, takeover, removal)
  uses the version Google reports and is refused if it would change it.
- `hv_migrate` from a source on a newer PostgreSQL offers to save that version
  on the target, which leads to the step above. When the app already has a
  shared server in the target's project and region, a newly proposed target
  joins it instead of getting a server of its own, so the app's environments
  cannot drift onto different versions.
- Not covered: the copy's restore tools use the version in the target's setup,
  which can be older than the server's. Restoring with older tools into a newer
  server is the supported direction, but it has not been run.

Live run, 2026-12-04, Invoice Perfect: the real OpenTofu plan (16 to 18)
passed the check and was applied. Google took about 46 minutes, during which
staging's database was unavailable; Hypervibe's wait ended at 30 minutes and
reported the step as not confirmed. Afterwards Google reported PostgreSQL 18
with deletion protection on, staging answered again without a redeploy, and a
fresh plan had nothing to do. Not run live: the "still upgrading" wording added
after that run, an upgrade with more than one environment on the server, and
17 as a target.

### Moving a database off the shared server (implemented, run live once 2026-11-25)

Removing `"placement": "app"` from the database of an environment that is on
the shared server plans a move to a server of its own. It is three ordinary
rounds of `hv_plan` and `hv_apply`, and which round comes next is read from
what exists, not from a saved stage:

1. **Prepare** (billable, confirmed like any new database server): first the
   database is read as the app itself, and a database the copy would refuse or
   that is too big is refused here, before any server is created. Then the
   environment's own server, database, two logins and connection are created
   by the same path as for an environment that always had its own server. The
   services are not touched: the generator keeps them on the shared database
   (`workloadDatabase`, below), pinned to the secret version they already run.
   The new login is stored as a new version of the environment's one
   connection secret; nothing uses that version yet.
2. **Switch** (confirmed; the plan says the app returns database errors until
   the copy is checked and its services have restarted, and that how long this
   takes has not been measured): one step shuts the
   app out of the shared database, runs the copy-and-verify job, and only when
   the copy is proven equal records the environment as one with its own
   server. The services' change to the new socket and secret version waits for
   that step. If setup fails before the copy, Hypervibe tries to restore app
   access. During a copy or a retry, the original database stays paused.
   Once the record has changed, the old database stays shut. If a
   service change then fails, the next `hv_plan` is an ordinary plan for an
   environment with its own server and finishes it.
3. **Clean up** (confirmed, deletes data): offered only when workloads are
   positively seen on the new connection, and checked again when applied: at
   least one must be seen, every one found, each service's newest revision
   must be the one Cloud Run reports ready (`latestReadyRevision` equals
   `latestCreatedRevision`, the signal the code already used elsewhere; traffic
   splits are not read), and all must run the new secret version. It
   deletes the old database and its logins from the shared server with the
   same step that removes any environment's database there. Until then the old
   data stays on the shared server, untouched. The app's two logins are
   switched off; the copy login stays switched on until this step deletes it,
   and its password exists only in the copy secret, which the first plan after
   the switch deletes.

For moves in either direction, Hypervibe records the temporary job before
asking Google to run the copy. If the reply is lost, the app stays paused on
its original database. Run `hv_plan` and `hv_apply` again to continue. If the
job is still running, the retry leaves it running. When Google confirms it
finished, Hypervibe can use its checked result if the same databases and
logins are still in place and the source stayed paused. A failed copy, a
missing result, or an older job without that evidence requires a fresh copy.
Hypervibe checks for other jobs that could still write to the new database
and confirms cleanup before starting another copy or switching the app.
Run the move from one installation at a time. The execution lock is local.

The environment's database record also keeps two notes about placement:
`move` (the own server chosen, while the app is still on the shared one) and
`movedFrom` (the shared record, from the switch until clean-up). There is no
rehearsal and no way back built in: moving back is the opposite move, below.

- While a move is under way, these are refused with the reason: putting
  `"placement": "app"` back, tearing the environment down, removing its
  database, removing the shared
  server, and any other step on that database from an older saved plan. A move
  cannot be cancelled once the own server exists; it has to be finished.
- Refused before anything is created or paused: a database not fully set up, a
  password change still in progress, a migration or `dataMigration`, a worker
  that counts pending work in the database, a `version` other than the one the shared
  server runs, a database over 2 GB (the copy job keeps the dump in 4 GiB of
  memory-backed working space; the limit is a cautious guess, not measured),
  services that do not all run one version of the connection secret, an
  environment with no service using the database, and, in the first round
  only, whatever the copy job would refuse that can be read beforehand
  (extensions with data of their own, settings on the database or role,
  subscriptions, grants to other roles, objects of another owner).
- An interrupted switch can leave the app shut out, and the copy secret with a
  version Hypervibe never heard back about. The next `hv_plan` still plans the
  switch. Applying it can set that version aside and finish preparing the
  copy login.
- If Hypervibe is stopped in the first round between Google storing the own
  server's login and Hypervibe recording it, the next `hv_plan` plans that
  round again: the version nobody recorded is set aside by ownership alone
  (both logins get new passwords, so whatever it held stops working) and a
  login is stored anew. The services stay on the version they run throughout.
  The login step's setup is repeatable for this: it acts as the login itself,
  not as the owner role the login defaults to after a first run. Tested
  offline, including being stopped twice; not run on Google Cloud. An
  environment that always had its own server and is stopped at the same point
  during its first setup is still refused at plan time, as before.
- The copy login's secret (`<connection secret>-copy`) is created in the first
  round and removed by the first plan after the switch. It is never mounted
  into a service; like every secret of the project the app's cloud identity
  could read it.
- A privilege statement the new database already has, word for word, before
  anything is copied does not count: the copy does not lose it. That is how
  what a provider grants on every database passes. Cloud SQL does this:
  `GRANT ALL ON SCHEMA public TO cloudsqlsuperuser` was on both databases in
  the live run below, whoever created them. The first round has no new
  database to compare with, so its check (the same catalog statement the copy
  job runs, `DATABASE_MOVE_PRIVILEGES`) leaves out that one grant by name and
  refuses every other grant to another role, naming it, before a server is
  created. What only a dump shows (a privilege taken away, kinds of object the
  statement does not list) is still found only by the copy job, in round 2.
- After a failed switch the app's login works again at once, but the app can
  stay down for a few minutes more: its instances lost their sessions and
  Cloud Run restarts them with a growing delay. The message says so.
- Run live once, on 2026-11-25, on a scratch project with a two-table app:
  round 1 passed (real OpenTofu planned the own server, its database, the copy
  secret and the login step, and no service change). Round 2 was refused by
  the copy job because of the provider's grant above; the pause was undone and
  the app came back with its data. The copy job itself ran as a Cloud Run job
  with both Cloud SQL mounts and read both secrets (about a minute from job
  creation to its result line). With the fix in place the same run
  was continued the same day from this build: round 2 copied and checked the
  database (2 tables, 5 rows) and repointed the service; the app answered
  errors for about 2 minutes 10 seconds (probed every few seconds) and then
  served the same 5 rows from its own server and accepted a write. Round 3
  deleted the old copy and the copy secret, and a further plan showed no
  changes. Run live a second time on 2026-11-26, after the code was
  restructured to share functions with the other direction: all three rounds
  again on a two-table scratch app, about 2 minutes 25 seconds of errors
  during the switch. Not run live: a failure after the service update has started, a
  lost answer mid-switch, a person-made grant refused in round 1, more than
  one service or environment, and a database of any real size. Offline it is
  tested through the
  planner, the saved plan, the saved-plan check and apply, with two local
  PostgreSQL servers that carry the same grant and the copy job's real script
  (`gcp-shared-database-move.postgres.test.ts`).

### Moving a database onto the shared server (implemented, run live once 2026-11-26)

Adding `"placement": "app"` to the database of an environment that has a
server of its own plans the opposite move, by the same module and the same
copy job. Again the next round is read from what exists:

1. **Prepare**: first the database is read as the app itself and refused,
   before anything is created, if the copy would refuse it, if it is too big,
   if its server runs another PostgreSQL version than the shared server
   really does (as Google reports it; one not created yet gets the setup's version, or 16), or if
   it uses any extension beyond `plpgsql`. What the spec cannot have on the
   shared server (`size`, a `version` below 16, `deletionProtection: true`, a worker that
   counts pending work) is refused where specs are checked. Move a newly
   defaulted database with `{"database":{"placement":"app","size":null,"deletionProtection":null}}`
   in its environment’s `hv_spec` patch. Then the shared server is created if the app has none
   (billable, confirmed) and the environment's database and logins are made on
   it. The new login is stored as a new version of the environment's one
   connection secret; services stay on their own server, pinned to the version
   they run.
2. **Switch** (confirmed): the app is shut out of its own server, the database
   is copied and checked, and only then is the environment recorded as one on
   the shared server. Its services wait for that switch. The same retry rules
   apply in both directions. After the switch its own server stays shut, and
   the next plan finishes any remaining service changes.
3. **Clean up**: the own server is deleted only when workloads are positively
   seen on the shared database (the same rule as the other direction). A
   server with deletion protection on takes two plans:
   one turns the protection off, the next deletes the server, confirmed. The
   deletion waits for a step of its own that looks at the workloads once more
   when the plan is applied. (The engine's own check that no service changed
   since the plan would catch a redeploy, but not a newest revision that
   stopped being ready.) Once protection is off it stays off: if a workload
   is later seen elsewhere, the plan waits and changes nothing. So this
   direction is three plans, or four for a protected server; each plan says
   which it is.

- Nothing is created in either direction unless at least one workload uses
  the database's connection and all of them run its newest version; one
  function asks this for both directions, before step 1 and before the switch.
- A write to the environment's connection secret that is cut short in step 1
  (Google stored the shared database's login, Hypervibe never heard) does not
  block the next plan: the step that makes the database sets that version
  aside and stores a login anew when it runs again.
- Saved about this move: `moveTo` (the database being made on the shared
  server, while the app is still on its own) and `movedFrom` (the own server,
  from the switch until it is deleted).
- Until the own server is gone it stays in the configuration exactly as it
  was, with the workloads pointed elsewhere (`workloadDatabase`, below). A
  plan that would also change it (for example because a `size` was dropped
  from the spec together with adding the placement) is refused: set the
  server back to defaults first, then move.
- Refused while this move is under way: taking `"placement": "app"` away
  again, teardown, removing the database, a password change, removing the
  shared server, and any other step on the database from an older saved plan.
- The shared server's database lets only its own roles in, where a server of
  its own lets everyone connect. That difference is Hypervibe's own doing and
  is neither refused nor compared.
- Tested offline in the same test as the other direction (the database
  is moved off the shared server and back again), with Cloud SQL's own grant
  on both servers from the start.
- Run live once, on 2026-11-26, on a scratch project, straight after moving
  the same two-table database off the shared server: round 1 made the
  database on the existing shared server and left the service alone (real
  OpenTofu planned only the copy secret); round 2 paused the real Cloud SQL
  server of its own, copied and checked (2 tables, 6 rows) and repointed the
  service, with about 1 minute of errors (probed every few seconds), after
  which the app served the rows from the shared server and accepted a write;
  the own server had deletion protection on, so one plan turned it off and a
  second deleted the server; a further plan showed no changes. Not run live:
  creating the shared server as part of this move (it already existed), the
  extension, version and size refusals, any failure path, more than one
  service or environment, and a database of any real size.
- Known gap: if the own server disappears without Hypervibe's record of the
  move being cleared (its saved state lost), the note stays and every plan
  keeps saying the move is finishing.

The configuration generator can point every workload of an
environment at a database that is named outright, with its socket and its
connection secret together, while the instance the environment itself creates
stays in the configuration exactly as declared (`workloadDatabase`,
`src/adapters/providers/gcp/tofu/gcp-workload-database.ts`). The caller also
lists the ids of every secret that holds a database connection, because the
generator cannot tell those from other secrets; a workload left reading any of
them other than the named one is refused. Only the first round of a move passes
that input; without it the generated configuration is unchanged.

Pausing a database exists as two calls, pause and its undo. The one for a
database on the shared server is what the switch above uses; during a move the
connection secret's newest version already belongs to the new server, so the
pause then relies on reading the pinned version itself. The one for a database
on a server of its own (`src/application/gcp-dedicated-database-pause.ts`) is
what the move onto the shared server uses, in the same way. Tested offline against real local PostgreSQL servers; not
yet run on Google Cloud.

- Paused means the app cannot connect with either of its two logins, their
  sessions are ended, and nobody else is connected to that database. The call
  succeeds only after it has seen all of that. On the shared server the whole
  pause runs under the lock every other change to the server takes.
- Everything that can be refused is checked before the app is touched, and
  then nothing was changed. From the moment the app is shut out, no outcome
  says otherwise: whatever goes wrong is reported as unfinished, with the app
  shut out and the two ways on (run it again, or undo).
- On the shared server the logins are switched off and keep their passwords.
  On a server of its own both logins get new passwords through Google's API;
  the app's own login is used for one last session first, so its other
  sessions can be ended even when the server has no free connection.
- The login the app does not hold becomes the copy login with a password made
  for the occasion. Its URL goes to one secret, named after the app's
  connection secret with `-copy` added, so a pause can never be pointed at
  another secret. That secret must exist, belong to the same environment and
  hold nothing but an earlier copy login; it must never be mounted into a
  service. Like every secret of the project it can be read by the app's own
  cloud identity; that is accepted.
- Undoing makes exactly the connection the services are pinned to work again,
  and proves it by connecting with that secret version. The copy login goes
  first, and while one of its sessions is still connected the app is not let
  back in. The value is read into memory, and on a server of its own handed
  back to the same Google API that set it in the first place; it appears in no
  result, message or log. The app's secret is never rewritten.
- Both calls can be repeated and follow each other in any order, whatever was
  interrupted, including Google storing the copy login without Hypervibe
  hearing back. Pausing again replaces the copy login's password.
- Refused, with the reason and with nothing changed: a database not fully set
  up, a password change whose previous login is not switched off yet, a
  connection secret that is not the newest version or not this environment's,
  a pinned version that is not the recorded connection, a missing login, and
  a copy secret that is missing, someone else's or holding something else.
- Not confirmed on Google Cloud: that a login created through the API may end
  its own other sessions and see other sessions' users, that a busy server
  answers HTTP 409, and how long setting two passwords through the API takes,
  which is part of the pause.
- On a server of its own nothing serialises a pause against another change
  made at the same moment; the last look before it reports success counts
  every session on the database.

Known limits of removing the server:

- What Hypervibe has saved is read from this machine. A checkout that loads
  older saved records, or an allocation that starts on another machine after
  the check and before the lock is taken, can leave a recorded database with no
  server. The step itself still refuses when any database is on the server.
- "No database on it" means no database beyond `postgres` and the templates.
  Tables someone made by hand inside `postgres`, or a template database of
  their own, are not noticed, and a database created by someone else's own SQL
  session between the check and the delete is not stopped by Hypervibe's lock.

## Evidence boundaries and later implementation

The November 5–6 evidence leaves browser sign-in, a confirmed from-scratch
`hv_launch` with database, storage and a ready custom domain, and concurrent
multi-machine execution unverified. The November 6 domain certificate was still
issuing; storage was planned but not created. Those limits remain part of the
historical record, not claims about every later revision.

CI releases, scheduled jobs, Memorystore and Pub/Sub are now implemented in
[`infrastructure-engine-ci.ts`](../src/application/infrastructure-engine-ci.ts) and
[`gcp-engine.backend.ts`](../src/adapters/providers/gcp/tofu/gcp-engine.backend.ts).
Their presence in source does not extend the live evidence above. The current DNS
engine also needs its own installed lifecycle evidence, as noted near the top.

GCP releases can also run without a local checkout using a verified GitHub
connection for the selected repository. Hypervibe resolves the deployment branch
(or requested revision) to one commit, downloads that commit's archive, and sends
the bytes through the existing private upload path. Cloud Build runs inside the
archive's validated wrapper directory and never receives the GitHub API token or
download URL. Missing repository access blocks before a build; there is no
anonymous clone fallback. AWS and Azure still require a local checkout.

Source downloads are bounded to 128 MiB compressed and 512 MiB expanded, with a
60-second deadline. Archives with multiple roots, unsafe paths or links containing
parent-directory traversal are rejected without local extraction. These controls,
the public deploy path and serialized Cloud Build request have offline regression
coverage; authenticated remote-source builds have not been run against live GCP.
See [GitHub's archive API](https://docs.github.com/en/rest/repos/contents#download-a-repository-archive-tar)
and [Cloud Build working directories](https://docs.cloud.google.com/build/docs/build-config-file-schema#dir).

The original follow-ups included Google OAuth client registration, database
password rotation without downtime, import, shared state across machines, retained
project/image cleanup and shorter connection guidance. This page does not certify
their current completion status or set their priority. Use the
[common user journey](development/user-journey.md) to decide scope, and record new
implementation and live evidence against the exact affected step.
