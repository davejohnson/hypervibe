# Hypervibe Architecture

Hypervibe helps vibe coders deploy and operate apps on Google Cloud, AWS and Azure.
It owns the DevOps journey; OpenTofu is the chosen infrastructure lifecycle engine.
This document defines the target architecture and the boundaries that implementation
must preserve. GCP selects the managed OpenTofu engine automatically. No legacy
GCP infrastructure writer or opt-in engine choice is supported. Implementation
and local checks alone do not establish a verified live cloud journey.

Existing Railway apps, integrations and operations follow the same safety
boundaries. Focused rules cover [lifecycle](docs/development/lifecycle.md),
[connections](docs/development/connections.md), [CI](docs/development/ci.md) and
[recovery](docs/development/recovery.md); they do not prescribe a second cloud
infrastructure engine.

## Product Model

The [common cloud user journey](docs/development/user-journey.md) defines the
GCP/AWS/Azure milestone, build order and observable acceptance. This architecture
defines its technical and safety boundaries. Backend implementation notes and
historical evidence do not add requirements to that milestone or prove it complete.

A user describes the app they want to run. Hypervibe inspects the repository,
chooses sensible infrastructure, connects the authorized account, explains the
proposal and cost implications, then delivers a verified running app. Deployment,
rollback, recovery, observability, secrets and third-party integrations belong in
that same experience. Ask for access and meaningful decisions, not a DevOps setup
checklist. Follow the [product rules](docs/development/product.md).

### How Hypervibe chooses an environment

An environment name is an identifier. Renaming an otherwise identical proposal
must have no effect on capacity, availability, release checks, sharing or routing.
Cloud resource identifiers can include the label. Applied resources keep their
bound native identities. Changing a label in Git does not move infrastructure.

1. **Choose from intent.** For “put this site online,” inspect the app and existing
   routes, then propose a single live environment on the requested cloud. For
   “give me a copy to test,” propose a separate environment. Do not create a
   staging environment merely because a live one exists.
2. **Record the decision in Git.** `primaryEnvironment` identifies the normal
   target for operating the site. The environment's `production` flag describes
   its release policy. Its domain and DNS declarations identify the hostname
   that should serve the app. A hostname selects a public service within that
   environment. Additional names inherit the primary service or select another
   one, such as an API. A preview can have its own hostname. A change
   to the primary selection alone never transfers a hostname or copies data.
3. **Choose resources once.** Honor stated cost, latency and isolation needs.
   Give a new live database its own server by default. A test environment on AWS
   or Azure can use its own database and credentials on a shared server.
   Write the chosen capacity and placement into the spec. Use the existing
   project settings for logging and backups, and the deploy settings for branch,
   automatic releases and promotion. Explicit choices win. Changing a role
   does not silently rewrite an existing resource configuration.
4. **Run the recorded configuration.** The same target selector serves preview,
   launch, apply and rollback. An explicit target takes precedence. A project
   with multiple plausible live targets needs the agent to identify the intended
   one from the request before taking action. Provider adapters implement
   the selected resources. Teardown uses the recorded owners and checks for
   remaining tenants, including those still bound after a spec edit.
5. **Verify the result.** Report the reachable app URL. When a custom hostname
   was requested, distinguish an issued provider URL from confirmed HTTPS on the
   requested hostname. Review any paid allocation or DNS change before applying.
   The hosting engine supplies the native route and certificate requirements.
   The shared DNS engine owns the approved record changes. Launch reports the
   provider address while custom HTTPS is pending. Cloud Run, AWS and Azure use
   this workflow. AWS and Azure custom hostnames have offline coverage. Their
   live issuance, traffic switch and teardown still need a disposable run.

The acceptance cases are a fresh live site, adding a preview, two arbitrary
labels with identical settings, an explicit resource override, an existing
checkout on a second machine, and removing either environment while its sibling
continues serving. Test release and rollback against the same Git selection.

The central loop remains:

1. `hv_spec` records the intended app and infrastructure.
2. `hv_plan` observes current state, resolves dependencies and produces an exact
   proposal, including changes, costs, risks and blockers.
3. `hv_apply` executes only the approved, current plan and records partial outcomes.
4. Verification proves the intended infrastructure and application behavior.

A fresh repository can be inspected without writes. Only explicit desired-state
submission initializes managed project state. Unknown project selectors, missing
provider choices or ambiguous account scope must not silently choose a destination.
Read-only inspection is distinct from explicit, mapping-based adoption.

## Provider Scope

New cloud development targets GCP, AWS and Azure. Those three always use the
managed OpenTofu engine and Railway never does; the engine is not a setting. Prove one complete cloud journey
before extending it; neither a registry entry nor a mocked test makes a provider
supported. Record implemented capabilities, verified paths and remaining gaps in the
[support matrix](docs/development/support-matrix.md), the single statement of scope.

Preserve Railway for existing applications, including established state, bindings,
data and working workflows. A change to the cloud engine does not authorize moving
an existing application or discarding its data.

Retain useful authentication, cloud bootstrap, image build, registry, log,
deployment inspection and data-operation clients. Replace custom cloud resource
create/read/update/delete reconciliation with the OpenTofu integration. Do not
recreate the full cloud provider schema or lifecycle inside Hypervibe.

## Provider Boundary

Hypervibe owns application intent, user choices, authorization, dependency policy,
secret custody, workflow coordination and evidence. OpenTofu and its pinned provider
plugins own the new cloud infrastructure graph, resource diff, execution and state.
Provider-specific modules translate supported intent into engine configuration and
expose narrow operational capabilities where the engine is not the right owner.

| Responsibility | Owner |
| --- | --- |
| Desired app, environment policy, exact approval and result reporting | Hypervibe application layer |
| New cloud resource lifecycle and native resource state | OpenTofu with pinned provider plugins |
| Records in an explicitly selected existing Cloudflare, Cloud DNS, Route 53 or Azure DNS zone | Shared saved OpenTofu DNS plan and encrypted state; Hypervibe owns scoped observation, consumer dependencies and exact adoption approval |
| Empty public Google DNS zone | Separate browser-approved Google project setup for a registered domain still served elsewhere. The zone survives app removal. Record changes require a separate selection and plan. |
| DNS security policy and certificate readiness | Hypervibe observation and blockers. DNSSEC/registrar changes and automatic CAA policy mutations are unavailable |
| Account discovery, sign-in and credential refresh | Hypervibe connection capabilities |
| GCP project setup, billing attachment, APIs, identities, IAM and build resources | Project-shared OpenTofu state with exact setup approval |
| Source build, immutable release, rollout, logs and app checks | Hypervibe deployment and operations capabilities |
| SQL tasks, backup/restore execution and third-party APIs | Explicit Hypervibe operational/integration capabilities |
| Existing Railway lifecycle | Retained Railway capability until explicitly replaced |

GCP bootstrap discovers access through read-only APIs and delegates infrastructure
prerequisites to saved OpenTofu plans. Billing selection and infrastructure/access
approvals are distinct. Builds and operational helpers may not create missing
repositories, buckets, job runners or permissions. Missing prerequisites block
until the reviewed engine workflow creates them.
Engine and API operations share exact scope, redaction, approvals and result stages.
Generic orchestration routes by capability, not provider-name branches. New plugins
must declare supported work and fail explicitly for unsupported work.

For a new cloud operation, choose the capability for the thing the user selected.
Hosting uses the environment's cloud engine. DNS uses the selected zone.
A saved plan applies to the app spec revision it was reviewed against. After
a spec edit, including a change of cloud, run `hv_plan` again. Execute a
current review against its recorded owner and native target. When the selected
implementation lacks the capability, stop before sign-in, secret collection or
mutation. A conflicting target requires a fresh review before execution. A
documented default for a new destination applies only while it is unspecified.

Define the user-visible result once. Put native identity, configuration and
completion checks in the implementation that owns them. For changes to shared
routing, exercise the same command on AWS, GCP and Azure in the boundary
tests. For an unsupported destination, check the blocker and zero calls to
setup or execution. Link dated live evidence from the
[support matrix](docs/development/support-matrix.md).

DNS selection is independent of hosting. The four existing-zone DNS backends
have ordinary CI configuration checks with their actual pinned providers; their
installed live lifecycle remains unverified. See the
[DNS evidence record](docs/development/provider-evidence.md#existing-zone-dns-evidence)
for the precise coverage. Direct DNS and Email Routing write methods have been
removed from the Cloudflare adapter; all DNS and Email Routing writes use saved
OpenTofu engine plans.

## Engine Runtime And Installation

Hypervibe must provision a pinned, private OpenTofu runtime automatically for the
supported OS and architecture. Verify the downloaded artifact against its trusted
release metadata and checksum before execution. Install atomically into a private
cache, use the verified absolute path and fail safely on unavailable or invalid
artifacts. Do not execute an arbitrary engine found on `PATH` as a fallback.

Pin provider versions and dependency lock data with the generated configuration.
Use controlled plugin resolution and verify integrity before executing plugins;
unreviewed executable downloads are not an implementation detail to hide in apply.
Engine upgrades are reviewed product changes with compatibility evidence, not
implicit latest-version resolution during a deployment.

Users should not separately install OpenTofu, Terraform, cloud CLIs or Docker to
deploy an app. Remote image builds and supported SDK/browser authentication belong
inside the managed journey. The current npm installation still requires Node.js
and npm; a packaged path removing those requirements remains to be proven.
Never restart or kill a user's MCP/client process to activate a build or update.

## State Ownership

Keep desired intent, execution state, credentials and evidence distinct:

- The repository spec records reviewed application and infrastructure intent.
- Generated engine configuration is derived from that spec and pinned component
  versions. The exact configuration used for a plan is frozen with that plan.
- OpenTofu state records the engine's cloud resource identities and dependencies.
  It may contain secrets; never commit it or expose raw state through MCP/CLI.
- New GitHub-linked managed-cloud projects keep environment state in their own cloud. Ordinary
  planning reviews the private, versioned store and project encryption key before
  creation. GCS, S3 and Azure Blob apply their native locks. Git records the
  repository, cloud scope, resource location and established state lineages.
  Existing local-state projects can transfer selected partitions through a
  reviewed plan. Each operator connects with their own cloud access.
- Non-secret bindings connect logical app resources to exact engine/provider
  identities and scope. They are references, not a competing lifecycle state store.
- Hypervibe local storage retains encrypted credentials and sensitive operation
  data, plus revisions, receipts and recovery metadata as appropriate.
- Live provider and application observations establish current reality. Cached
  state, an engine exit code or a prior receipt alone does not prove health.

Missing, unreadable, corrupt or incompatible state is not an empty deployment.
Block rather than replacing it with empty objects or creating replacement resources.
Keep state storage, encryption and locking explicit; do not introduce a remote
backend or credential-sharing service without defining ownership and authorization.

## Platform Bindings

Preserve native identity together with account/project, region and any required
resource scope. A name is a search hint, never proof of ownership or authority.
Map engine outputs to exact declared consumers through a bounded, validated binding
contract. Do not accept arbitrary output keys as app environment variables.

Repository exports contain only safe topology and identity metadata. Credentials,
connection strings, secret hashes and sensitive engine outputs stay inside the
protected boundary. Existing Railway bindings remain readable and authoritative
for their established resources; they do not dictate the new cloud state model.

## Plan Honesty

Persist the exact saved engine plan and the Hypervibe actions it participates in.
Bind approval to the project/environment, account scope, spec/configuration revision,
engine and provider versions, relevant state revision and exact external actions.
The human summary must cover the complete mutation set, including replacement,
deletion and costs; a friendly summary cannot authorize hidden engine actions.

Resolve the cloud once per operation. Review and apply read the same saved
target. Hosting, DNS and an app-wide database can have different owners, even
when their plans are filed under one environment. Each provider verifies its
live identity and resource against the selected target.

Apply the reviewed artifact, never silently generate and execute a new plan after
approval. Reject stale inputs, conflicting state or a different dependency set.
Do not downgrade an unsupported plan shape to an apparently safe summary.
A noop plan has no writes, including bootstrap, repair and secret synchronization.

Show `succeeded`, `failed`, `skipped`, `pending` and `blocked` honestly. Distinguish
missing access from unmet prerequisites. A successful sign-in, accepted request,
workflow dispatch or engine run is not a verified deployment.

## Reconciliation Safety Invariants

- Every mutation belongs to an exact reviewed action and its declared dependencies.
  Helpers may not ensure unrelated resources from the wider spec.
- Billable and data-bearing actions require exact action confirmation. Account,
  billing, invitations, secret import and apply approvals stay distinct; reuse
  unchanged authorization within its scope.
- Observation is present, absent or unknown. Only provider-confirmed absence proves
  absence. Permission errors, partial reads, malformed responses, timeouts and
  ambiguous identities remain unknown and block dependent mutation.
- Verify prerequisite convergence before dependent effects. Do not remove bindings
  until deletion is confirmed; teardown follows dependencies and stops on failure
  or uncertainty. An attempted request does not establish cleanup ownership.
- Persist uncertain writes and operation identities before retry. Re-observe exact
  targets; do not replay, recreate or compensate from a guess.
- Lock the affected environment and engine state for mutations. Coordinate deploy,
  rollback, secret updates and data operations with the same ownership boundary;
  overlapping operations must not invalidate each other's reviewed inputs.
- Failed, pending, blocked or confirmation-required stages stop dependent work
  unless an explicit bounded continuation applies. Read-only diagnosis does not
  authorize alternate provider writes or manual state/credential edits.

### Resource naming boundary

Keep logical names simple and provider identifiers valid. Generated uniqueness
must remain stable after binding. Never rename or adopt a durably bound resource
merely because a newly chosen default differs.

## Connections And Secrets

The [agent handoff contract](docs/connection-form-links.md#agent-handoff-contract)
defines how commands distinguish sign-in, credential forms, private entry,
approval and recovery. MCP and CLI present the same redacted result.

Discover required access early. Prefer verified scoped connections, supported
browser sign-in and safe credential references. Cloud login, billing attachment,
secret import and runtime credential delivery are different authorities.
Control-plane access does not authorize copying administrator credentials into an
app. Prefer supported workload identities with the least required permissions.

Secret values must not reach specs, repository bindings, public plans, logs,
receipts, error messages or interface output. Treat engine configuration, saved
plans, state, process environment and diagnostics as potentially sensitive.
Encrypt sensitive artifacts at rest, restrict filesystem access and process
inheritance, and redact before an interface or diagnostic sees content.

Keep source credentials separate from deployed app secrets. Scope every consumer
to its project, environment, service and purpose. Missing credentials are not
permission to widen access or silently create a new identity. See the
[connection rules](docs/development/connections.md).

One exception is accepted (owner's decision, 2026-11-26). While a migration copy
job runs in a Google Cloud project, the access it needs to the source is held in
a temporary secret in that project: a signed link to a database export, a source
database URL, or a source bucket's access keys. The target app's own identity can
read every secret of its project, so it could read these for as long as the job
runs. That is accepted because one owner holds both sides of a migration.
Hypervibe creates the secret directly, marks it as belonging to that one job,
records it before writing it, mounts it by reference at one pinned version, and
deletes it with the job or on the next run; Secret Manager also expires it by
itself. A database export file is deleted from the project's bucket when its
restore job ends. Its value still never reaches a plan, result, log, error, OpenTofu state
or job definition. The isolated route, a copy account of its own and a container
the app is denied
([#747](https://github.com/davejohnson/hypervibe/issues/747)), is not used by
this path.

## Runtime Secrets

Generate app-owned secrets within the encrypted lifecycle; request values only
when an external party owns them. Freeze approved replacements, preserve accepted
values across retries and verify delivery to the exact declared consumers.
Rotation with session, encryption or data consequences requires its own approval.
Write acknowledgement, value acceptance, activation and app health are distinct.

Do not expose secret-bearing engine output as a convenience API. Derive only the
needed runtime bindings privately and preserve provenance without secret values
or low-entropy hashes. See the
[runtime-secret rules](docs/development/connections.md#managed-runtime-secrets).

## Recovery Of Hypervibe State

Recovery must restore the managed system's identity, not infer a new deployment
from resource names. Define a versioned, encrypted recovery package containing
required Hypervibe metadata, engine state, pinned dependency information and
operation records. Keep the decryption key recoverable through an explicit,
separate custody path; never commit it or put it beside an unprotected export.

Retain the existing local encryption key when updating or restoring local state.
A missing key must produce a recovery blocker, not silent key regeneration over
existing ciphertext. Verify package integrity, schema and exact destination before
restoring; do not overwrite newer state or active locks. A recovery design is
unproven until a fresh installation can recover the same bindings and observe the
same resources without creating replacements. Infrastructure state recovery does
not itself restore application data.

## Project Runtime Desired State

Record runtime versions, build inputs, app commands and necessary environment
configuration in reviewed desired state. Infer sensible defaults from the repo;
preserve explicit user choices. Build reproducibly without requiring local Docker
or cloud tools. Do not promote a runtime or build change without fresh evidence.

A repository Dockerfile remains authoritative; do not replace it with a generated
build to bypass unsupported requirements. Generated builds must reject missing
or conflicting runtime and build commands. Scheduled jobs use their declared
command, never a substituted web or worker command. Isolated Hypervibe helpers
must not inherit application runtime settings.

## CI And Push Deploys

Keep one explicit deployment authority for an app environment. Provider-native
sources and managed CI must not race. Changing that authority is a planned change;
unknown source state cannot be treated as disconnected.

Build an immutable release from an exact repository revision. Record image digest,
build provenance, target environment, configuration contract and resulting native
deployment identity. Promote the verified artifact rather than rebuilding a mutable
branch. Required checks must cover the actual revision being deployed. Serialize
promotion and rollback with other environment mutations and reject stale evidence.

A dispatch is pending until observed completion and app checks prove the outcome.
Preserve repository-owned checks and user-selected review policy; another person's
merge approval is opt-in. See the [CI rules](docs/development/ci.md).

## Rollback And Observability

Rollback selects a known immutable release, verifies its provenance and current
compatibility, freezes the exact action, and checks the restored app afterward.
Do not redeploy the current checkout and call it restoration. Rollback does not
reverse database migrations or restore data; expose those limits before execution.

Give users scoped health, logs, deployment status and useful next actions. Keep
infrastructure convergence, deployment completion and endpoint health separate.
A healthy staging endpoint does not prove production or an integration is healthy.
Partial or unavailable evidence stays visible rather than becoming a green status.

## Database Provisioning And Persistence

Cloud database resources belong to the engine lifecycle. Keep SQL authentication,
connectivity, migrations and data operations in explicit operational capabilities.
Treat persistence, backup coverage and teardown dependencies as data-bearing
boundaries. Do not open public database access to bypass missing private access.
A managed database must not be reachable from the internet by default; Google
Cloud, AWS and Azure meet this. Azure has no API for running SQL, so Hypervibe
opens the server to its own single address only while an approved plan step
creates or drops a login, then closes it
([Azure notes](docs/opentofu-engine-azure.md#database-network)).
Preserve exact-identity cleanup of previously recorded access.

## Database Resilience

Report recovery protection separately from deployment health. Optional backup
setup or a new archive destination must not block ordinary deployment. Preserve
existing native protection; changing retention, replacing a datastore or creating
billable recovery resources requires a concrete approved action.

A successful backup request is not a recoverable backup. Verify artifact integrity,
source identity and usable restore evidence. Restore into isolated destinations
when supported, verify the restored data and app, and require explicit approval
before repointing consumers or overwriting live data. Unknown restore or cleanup
results stop dependent actions. See [recovery rules](docs/development/recovery.md).

## Database Tasks And Seed Data

Execute reviewed tasks against the exact environment and immutable application
release. Preserve acknowledged operation identities, bounded retries and scoped
secret delivery. Lock against conflicting deployment/data work. A seed command
must not silently become a recurring deploy hook or a production data reset.

## Third-Party Integrations

Retain integrations such as GitHub, DNS, Stripe and email behind explicit
capabilities. Integrations that only need an external API key or callback should
use declared secrets and webhooks rather than a new generic cloud lifecycle.
Keep management credentials separate from runtime keys; prove the exact account,
endpoint and required permissions before mutation. Engine adoption is not a reason
to rewrite useful integration clients.

See the [integration rules](docs/development/lifecycle.md#integration-action-ownership)
and [mobile release contract](docs/api-mobile-releases.md). Optional integrations
do not become onboarding prerequisites merely because they are available.

## Interface Boundary

MCP and CLI are thin adapters over `src/application`. Define command metadata,
validation, handling, redaction and results once; expose the same structured result
and safety contract through both. Interface code may parse, prompt and render,
but it must not call cloud APIs or invoke the engine independently.

Use the shared result defaults for agent instructions. When a specific read or
review is safe, use `continueWith` and pass only the inputs needed for that step.
Never carry approvals forward or infer permission from message text or a list
of suggested commands. Keep partial writes and uncertain outcomes stopped.

Resolve repository and environment context per request. Ambiguous roots or a
mismatched repository identity fail closed. The agent installer remains a CLI-only
bootstrap exception: it installs the skill and matching MCP registration before
opening infrastructure state. It does not authenticate clouds, approve tools or
start/restart the user's client. See [installation](docs/agent-installation.md).

## Code Map

- `src/application/`: shared commands, context, results and application entrypoints.
- `src/interfaces/mcp/` and `src/interfaces/cli/`: transport adapters.
- `src/domain/spec/`, `src/domain/plan/` and `src/domain/services/`: intent, policy
  and orchestration; refactor cloud execution around the engine boundary.
- `src/adapters/providers/`: retained connection, operational and integration
  clients plus existing Railway behavior; avoid a parallel cloud CRUD framework.
- `src/adapters/db/repositories/`: protected local persistence and validated reads.

The code layout alone does not prove a complete cloud journey. Verify the managed
engine through the installed interfaces and the intended running application.

## Enforced Boundaries

`src/__tests__/architecture-boundaries.test.ts` runs in ordinary CI and fails on a
new violation of these rules. Existing violations are listed in its baseline file,
which may only shrink:

- `src/domain` does not import adapters or application code.
- Cloud SDKs are imported, and cloud API hosts are called, only under `src/adapters`.
- Tools and interfaces do not import provider adapters or per-cloud modules.
- Nothing new depends on the Railway adapter.
- The source check counts calls to `isAwsEngineEnvironment` and
  `isAzureEngineEnvironment`. Direct provider comparisons and fallback paths
  need review at the command boundary. For managed hosting, reuse the selected
  [cloud engine](src/application/cloud-engines.ts). Extend it when a shared
  caller needs a new operation. Native details of an existing capability stay
  with its implementation.
- Copied code stays under the ceiling in `.jscpd.json` (`npm run check:duplication`
  lists the clones). Lower the ceiling as duplication is removed; never raise it.
- An exported function is not defined in two files. Shared engine helpers live in
  `src/application/engine-shared.ts`.

### Hosted consumer

Hypercloud, the hosted view that runs continuous health and CI checks, consumes
this package. It imports `@hypervibe/hypervibe/hosted` in production and a few
built modules by path in its tests (`dist/application/cloud-request-client.js`,
`cloud-pairing.js`, `cloud-connections.js`, `cloud-secret-import.js` and
`dist/utils/env-parser.js`). The boundary test pins those paths and exports.
Anything Hypercloud needs at runtime belongs in `src/hosted.ts`: keep it free of
side effects and of local state, and coordinate a breaking change with that
repository.

## New Provider Checklist

Prove one integrated path first: clean installation, authorized connection,
real generated configuration, pinned engine execution, an exact reviewed plan,
apply and a working app. Include the meaningful update, failure and recovery cases
for that path before expanding the supported surface.

Validate generated engine configuration with the real pinned binary/provider
versions. Keep boundary regressions in required CI: noop freedom, action scope,
stale plans, unknown reads, secret redaction, concurrency and confirmed teardown.
Use official provider evidence for retained API clients. Do not require bespoke
cloud CRUD/schema implementations or live support on every provider before one
usable path can ship. See [provider evidence](docs/development/provider-evidence.md).

## Tool And CLI Policy

Use supported Hypervibe commands for managed infrastructure. MCP agents call
available `hv_*` tools; the CLI reaches the same application and state. Neither
interface may bypass a blocked plan using direct provider writes, ad hoc scripts,
credential edits or resource recreation. Read-only diagnostics remain available.

Internally managed OpenTofu and its pinned plugins are allowed engine dependencies.
A separately user-installed provider CLI is not a deployment prerequisite. The
explicitly authorized Railway private SSH diagnostic exception remains narrow;
it does not authorize infrastructure changes or an automatic fallback.

## Optional Plugins

Non-core integrations (such as temporary test inboxes like `@hypervibe/plugin-testmail`
under `plugins/testmail/`, declarative Cloud Run GPU extensions like `@hypervibe/plugin-gcp-gpu`
under `plugins/gcp-gpu/`, Apple App Store Connect like `@hypervibe/plugin-appstoreconnect`
under `plugins/appstoreconnect/`, Cloudflare DNS/Registrar/Turnstile/Email/Redirects/Workers
like `@hypervibe/plugin-cloudflare` under `plugins/cloudflare/`, SendGrid transactional email
and Email Logs like `@hypervibe/plugin-sendgrid` under `plugins/sendgrid/`, and Stripe payments
and Stripe Projects secret references like `@hypervibe/plugin-stripe` under `plugins/stripe/`)
belong in optional plugins rather than core Hypervibe so GCP, AWS, and Azure deployments run
with zero plugins.
Plugins target the versioned `@hypervibe/hypervibe/plugin` contract (`apiVersion: 1` for
providers and log sources; `apiVersion: 2` adding declarative `serviceExtensions` whose
allowlisted OpenTofu patches, IAM review, and cost estimates execute strictly inside core;
`apiVersion: 3` adding opt-in commands and narrow App Store Connect iOS hooks; `apiVersion: 4`
adding provider capabilities, generic plugin `secretManagers` with dynamic URI scheme routing,
and narrow Cloudflare, SendGrid, and Stripe transport hooks while core retains all planners,
OpenTofu execution, Registrar purchase safeguards, email-log allowlisting/error normalization,
Stripe mode/scope guardrails, and the authoritative `cloudflare/cloudflare` `5.19.1` lock pin),
are installed per-user in `<dataDir>/plugins.json` via `hypervibe plugin add|list|remove`,
and load fail-soft at CLI/MCP startup (while any spec declaring a `serviceExtensions` key
or Cloudflare/SendGrid/Stripe/iOS integration fails closed with `plugin_missing` guidance if its
providing plugin is absent so infrastructure settings are never silently stripped). Plugins execute
in-process with the local user's Node privileges—users should install only trusted plugins.
The host provides least-privilege API contexts (`PluginReadContext` for read-only operations
and `PluginConnectContext` with live-verified atomic persistence and host-owned paste-page
keys for `hv_connections action="connect"`) for cooperative plugins, reserves all built-in
provider and secret-manager names, validates plugin schemas against MCP JSON Schema
conversion, and leaves the core MCP surface unchanged when no plugins are installed.
