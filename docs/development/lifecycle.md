# Lifecycle, identity, and reconciliation

Read before changing spec, plan/apply, observations, resource identities, naming, runtime changes, import, or destruction.

These are normative maintainer rules, complementary to `ARCHITECTURE.md`,
which remains the infrastructure model's source of truth. Load only the sections
relevant to the task. Paths in code spans are relative to the repository root.

Related contracts: [State Ownership](../../ARCHITECTURE.md#state-ownership), [Platform Bindings](../../ARCHITECTURE.md#platform-bindings), and [Reconciliation Safety Invariants](../../ARCHITECTURE.md#reconciliation-safety-invariants).

Rule IDs remain stable for references. These files are for developing Hypervibe;
the distributed user workflow lives in
[`skills/hypervibe`](../../skills/hypervibe/SKILL.md).

## DG-026

Keep known public endpoints separate from desired DNS management. Hosted monitoring may use exact committed public-service bindings and scoped provider observations; never infer a domain or DNS provider from a project name, discard known URLs because DNS is unmanaged, or turn read-only discovery into adoption or mutation. Preserve endpoint source, environment, public-service defaults, and safe URL filtering across import and refresh.

## DG-035

Keep the desired-state loop central: `hv_spec` defines intent, `hv_plan` computes drift and blocked work, `hv_apply` converges a specific plan, and `hv_status` verifies convergence.

## DG-036

Lifecycle infrastructure changes belong in spec/plan/apply. Do not hide creates, attaches, purchases, migrations, deploy-source changes, DNS changes, schedules, or destroys inside CI, diagnostics, or helper tools.

When ordinary planning finds a verified, unchanged hosting attachment,
review its DNS separately before unrelated CI publication. Keep registration,
maintenance, migration, handoff and attachment changes in their dependency
order. A missing DNS prerequisite must not block an independent workflow
publication. On AWS and Azure a serving route can also precede independent
data resource updates. Keep each saved OpenTofu plan whole. Recheck the
attachment, verification, DNS requirements and exact provider identities
when applying the DNS plan. No release or infrastructure update accompanies it.

An approved record update or creation on that verified attachment can survive
a change to another environment's runtime settings. Compare every saved revision
since review, including intermediate edits. Preserve the project, the entire
target environment and sibling routes, service names, visibility and workload
kinds. Keep the original approval, saved segment, expiry, production commit
and zone locks. Missing evidence or a change to a dependency requires a fresh
plan even if the change was reverted. Adoption, removal (including retiring a
value from a shared record), handoff and replacement still require their exact
original revision. Check the admitted revision and verified bindings together
when recording the DNS attempt after provider reads.

## DG-037

Treat the persisted plan as an authorization boundary. An apply handler may mutate only the resource and operation named by its current non-noop action; dependencies must be explicit plan edges. Never let a service, environment-variable, secret, deploy, or diagnostic action implicitly create, repair, attach, or destroy a database or another unrelated resource.

## DG-038

A noop action must cause zero provider mutations. When a live resource exists but its local binding is missing, plan explicit adoption/binding reconciliation or block with guidance; do not silently adopt it and do not create a replacement from a shared bootstrap path.

## DG-039

Treat observation as present/absent/unknown. Only a provider-confirmed not-found response proves absence. Permission errors, unsupported observation, partial reads, timeouts, rate limits, and provider failures must block or preserve affected state; never turn them into an empty list/null/false that can plan a create or destroy. A response that omits a selected field is incomplete evidence, even when its HTTP status succeeds; distinguish omission from a contract-permitted null or false value before comparing desired state.

## DG-040

Hosted observation must verify exact source provenance and independently authorized provider scope. Never repair a stale binding by choosing a same-named resource. Bound work before per-resource reads and retain explicit unknown/unsupported field coverage; the existence of a recent report does not establish convergence. Redact exact supplied credentials even when a provider echoes them in ordinary labels.

## DG-041

Test first deployment with no local environment row as well as existing and partially bound environments. When generated-secret observation depends on an absent hosting identity, isolate the reviewed project bootstrap and re-plan before authorizing workloads or secret writes; never mark unknown destinations absent to break the dependency cycle.

## DG-042

Resolve resource identity by durable provider id first. Name matches are adoption candidates only; detect and block multiple matching services, databases, buckets, queues, projects, apps, or domains instead of choosing the first.

## DG-043

Keep resource naming in the shared deterministic naming policy. Provider adapters supply only documented namespace, length, alphabet, and reserved-name constraints; generic orchestration must not branch on provider names or duplicate naming formulas. Use plain logical names inside native environment namespaces, and one short scope discriminator where the namespace is shared. Do not concatenate the parent hierarchy into child names.

## DG-044

Treat naming changes as lifecycle changes, not cosmetic string edits. Audit spec, plan, apply, observation/status, import, uncertain-write recovery, runtime wiring, generated CI, and teardown together. Existing provider IDs, recorded physical names, explicit names, and recovery markers outrank new defaults; never automatically rename or replace them. Legacy-name discovery is read-only and must block unknown or ambiguous ownership before a new create.

An environment rename is a desired-state edit. The committed top-level
`environmentNames` maps an immutable environment key to its public name. Keys
remain authoritative for provider and CI identities, including GitHub environment
secret destinations, dotenv files, release contracts, ownership records and
engine partitions. CLI and MCP show public names in the editable spec and accept
them as environment selectors. The companion selects its existing release workflow
by immutable key. Hosted v1 receipts keep their authorization key in `name` and
supply `displayName` for a renamed environment. An occupied destination is
blocked. A Google teardown row may retain its history under the original key
after verified cleanup with empty resource bindings. Other retained bindings
require a different public name or their own verified retirement.

## DG-045

A cross-provider naming change is incomplete until tests cover the affected native namespaces, two environments with the same logical names, normalization/truncation collisions, preserved legacy bindings, and mutation-free noop. Exercise real adapters and shared plan/apply paths with independently sourced provider contracts where available; a formatter snapshot, source-string assertion, or matching mock alone is not lifecycle or live API evidence. Extend these cases when adding a provider instead of copying its predecessor's naming code.

## DG-046

When a provider resource id is scoped by project, account, region, or environment, preserve the provider-native id and present its scope beside it in bindings, observations, and human output. Matching unscoped ids alone must never imply that two environments share the same data instance.

## DG-047

When a new prerequisite rejects legacy metadata, provide a reviewed, preservation-safe normalization path where independent observation can prove the missing identity. Route it through the existing isolated metadata repair before requiring that repaired field; never bypass unresolved state into unrelated full-plan actions. Preserve unsupported-capability and pending-recovery vetoes. Do not recommend re-import as a narrow repair when it replaces accepted state. Test repair followed by ordinary observation and noop reconciliation; the repair and every existing reader must agree on the complete scope. Also exercise re-entry into full planning with deferred secret inputs and runtime overrides; a correct isolated prerequisite plan does not prove that ordinary work resumes.

## DG-048

On request-scaled platforms, background workers must explicitly receive continuous/instance CPU and a nonzero runtime floor; web services must explicitly preserve request-based CPU when the provider requires a value. Provider contract tests must cover both shapes and ensure one-off jobs do not inherit service-only CPU settings.

## DG-049

Treat health probes as per-service runtime configuration. Apply and verify a declared probe for web or worker services across direct and generated-CI paths; only one-off jobs categorically omit HTTP probes.

## DG-050

Release commands must run from the exact candidate image with its reviewed runtime configuration before any runtime workload changes. Correlate the provider's exact execution identity, fail before rollout on missing or failed evidence, store only a versioned command hash for drift, and keep direct, GitHub, and portable CI behavior aligned.

## DG-051

Any reviewed plan that asks a provider to build from a mutable branch must freeze the full source commit first and require provider-resolved provenance to match it before creating or updating release resources. Never treat a branch name, caller-supplied digest, or unverified build result as immutable release evidence.

## DG-058

Keep application workload kind separate from provider resource type. A cron workload may be a provider service; derive `service` versus `job` only from the durable provider binding and cover mixed web/worker/cron topology through the real spec-to-workflow path.

## DG-059

For scheduled workloads that require an initial CI release, separate untriggered resource preparation from reviewed trigger activation. Preserve pending identity through failures, keep activation out of the applied-marker prerequisite cycle, and require exact release evidence plus a fresh resource-identity check before activating. Exercise emitted CI updates as well as plan/apply; a later identity check cannot excuse an earlier write to a same-named replacement.

## DG-067

Make creates and destroys retry-safe and honest. Billable or data-bearing actions require exact action-id confirmation; deletes must treat already-absent as success, wait for realistic provider completion, verify terminal absence, and only then remove local bindings. A helper resource created before its durable parent binding must be exact-identity compensated on later failure or retained as explicit recovery state; a retry must never silently adopt it. A successful provider mutation is acknowledgment, not convergence: boundedly re-observe the exact identity, revision and changed fields before issuing dependent mutations or storing convergence. A successful skipped receipt cannot prove an update or authorize clearing its binding.

## DG-068

Order multi-resource destroys by dependency and stop on unknown or failed deletion. Never delete a datastore volume, bucket contents, security group, credential, or other dependent resource after deletion of its owning resource failed or could not be verified.

## DG-070

A storage provider id is supported only with a registered adapter covering private creation, ownership-safe observation, runtime wiring, streaming list/get/put, and confirmed teardown. Schema acceptance or an S3-shaped example alone is not provider support.

## DG-071

Storage placement belongs in desired state, not connection credentials. Reuse an explicitly compatible primary cloud connection for storage and derive provider runtime credentials during apply; never require operators to fetch a second bucket/account/HMAC key when the connected cloud identity can create it safely.

## DG-074

Generic commands such as `hv_inspect` and `hv_import` must not default to, narrow their schema to, expose identifier fields for, or dispatch directly to one provider. Accept registered provider names, route through declared capabilities/provider-owned drivers, and return explicit `UNSUPPORTED` for a missing capability. Keep provider names, API shapes, and provider-specific mapping logic out of `src/tools`; contract tests must scan the full registered tool surface for regressions.

## DG-075

Report honestly. Do not return success unless provider receipts, health checks, logs, or live observation prove the intended state. Use explicit failed/skipped/pending/blocked receipts for partial progress.

## DG-077

Read-only inspection must not adopt repository edits, bootstrap legacy desired state, or write local environment files. Exercise changed and absent spec journals through the real command boundary; a helper named `get` may still write.

## DG-078

Run-to-completion markers must be standalone provider log entries; caller-controlled values echoed in ordinary output cannot prove an exit. Named CI tasks share their environment's deployment lock, never sweep another operation's resources, and reject reruns of an uncertain workflow execution. Prove credential scope during owner-authorized reconciliation rather than requiring CI's minimal token to list secret metadata.

## DG-080

Carry every declarative provider field through validation, observation, fingerprints, drift, action stale checks, create/update requests, receipts, and durable state; partial field support is not reconciliation.

## DG-090

Stale-plan fingerprints must include both environment-variable hashes and sorted key presence. Providers may mask secret values, so a newly present or removed key is meaningful state even when no hash is available.

## DG-091

Saving the same validated settings as the latest stored document keeps its revision. Ignore object key order and formatting, preserve list order, and leave an equivalent checkout document untouched. Still check the checkout and prepare local environment files. Every recorded change, including a revert, supersedes the previous review. Applying a saved plan still requires fresh evidence for its targets and dependencies.

Consequential confirmation is part of mutation authority, not a caller-only flag. At apply time, recompute the transition from fresh provider and binding evidence, then require both the persisted `requiresConfirm` marker and the exact caller-confirmed action id before any write.

## DG-095

Before writing repo-backed desired state or derived files, prove the current checkout belongs to the selected project using its committed spec or normalized repository identity; a spec-less unrelated checkout is not an empty canvas. When the selected project has a known remote, require a readable normalized exact remote match and never fall back to the checkout basename. When one operation journals desired state and derives repository files from it, order or stage writes so a derived-file failure cannot advance the authoritative spec or revision. Keep failure-injection and wrong-checkout regressions for these boundaries.

An explicit GitHub transfer is a separate ownership decision. For Google Cloud projects with shared or private records, verify both [repository identities](https://docs.github.com/en/rest/repos/repos#get-a-repository) and administrator access before moving local connection scopes. Check the files at the published default branch revision and repeat the checks on confirmation. A [GitHub transfer](https://docs.github.com/en/repositories/creating-and-managing-repositories/transferring-a-repository) can lose its redirect if the previous name is reused. Match the GitHub ID against the local project's earlier Google release record before moving connections. Stop when continuity cannot be verified.

For a [renamed repository](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository) with private Google state, verify each deployment on the computer that owns it. Match the Google connection, region, recorded GitHub release and published bindings. Check the encrypted workload IDs and every available environment label, and bind the review to both the encrypted state and its key. A mixed installation must stop before moving any connection. Older settings can identify the repository through `github.repository` when the saved origin agrees. Keep each approval local to that project and environment. Consume it only when the [Google release rule](ci.md#google-cloud-release-identity) is confirmed for the new name. A fresh checkout cannot recover private state.

Each installation keeps its own proof for the original store, never imported from the repository. Only the desired GitHub name changes in version control. Keep release identity and cloud access changes in separately reviewed infrastructure plans.

## DG-098

A successful administrative database query does not validate a workload's connection URL. Compare the actual credential sources and database targets privately, return only bounded alignment outcomes, and distinguish provider configuration from running-container state and SQL authentication. Unknown or unresolved inputs never establish a match. Exercise diagnostics through the public command response: secret redaction must preserve value-free outcomes without exposing their inputs; an adapter-only test cannot prove that an operator can read the result.

## DG-099

When a provider rotates a canonical database password, bootstrap its dependent credential aliases and connection URLs using supported references rather than copied password literals. Verify the serialized bootstrap contract against the provider's documented rotation behavior; changing a configured password alone does not prove that SQL authentication changed.

## DG-100

Repair existing credential aliases through an exact database action with raw-reference and resolved-value readback. Preserve the canonical value and every URL target, encrypt reviewed inputs, and reconcile uncertain writes without repeating them. Configuration convergence does not establish SQL authentication or running-container adoption.

## DG-105

Do not use temporary release-command changes for one-off data operations. Use declarative `database.seedCommand` for first seed/bootstrap. Schema migrations belong in container startup or durable declared release configuration; database moves, resets, and other lifecycle operations must be modeled through spec/plan/apply rather than exposed as imperative tools.

## DG-111

Deployment gates must enforce actual release dependencies without making optional backup setup or health a prerequisite for ordinary deployments. Test normal and all-noop direct deployment, generated GitHub release paths, and cross-environment repository publication with missing backup evidence. Separately reviewed backup stages must not admit workload or data writes. Carry creation-only authority through provider execution and reject an existing workload before environment or configuration mutation; an earlier observation cannot authorize a later update. Preserve explicit destructive-operation checkpoint safeguards and their exact confirmation boundary. Deployment convergence does not imply recovery readiness; report backup evidence independently.

## DG-112

Dependency edges must represent actual prerequisites. Exercise initial data-resource provisioning while accepted CI workflows still need credential or binding synchronization; removing those actions from a fixture hides bootstrap deadlocks. Keep workload gates and real namespace/database dependencies intact. Follow the real credential and repository-publication planners through to a runnable recovery workflow, including a separate canonical repository environment; a blocked rollout alone does not prove setup can finish.

## DG-113

Classify prerequisite failures separately from missing connections at their source. Plan, apply and deploy must preserve that distinction; only actual connection failures may produce credential setup instructions, including when both kinds are present.

## DG-131

Distinguish failed execution from work that was never attempted. When confirmation is missing or an earlier action fails or blocks progress, report subsequent unattempted actions as skipped or aborted and name the prerequisite or confirmation that stopped them. Reserve failed for actions actually attempted that failed; preserve confirmation-required, pending, or blocked for the action awaiting that condition. Apply this distinction consistently to receipts, structured results, summaries, and human output.

## DG-139

Local edits, inspection and staging can use a feature branch or an older checkout. Before a checkout-backed production change, compare its exact commit with the configured production branch on the project's origin. Read the branch selection from the published setup on the default branch. A detached checkout at the right commit works. Unpublished setup, bindings or workflow changes must be published before they can affect production. A rollback can use this device’s exact release export when only the selected workload’s release observations changed and its published resource identities still match. Losing access to the remote stops a production change.

Record the repository, branch and commit in a checkout-backed production plan. Recheck them when applying the saved plan, including after the checkout has pulled newer work. If the branch advanced, review a fresh plan. Existing checkout-backed plans made before this check also need a fresh preview. Local builds use the admitted commit. Managed production CI checks the branch again as described in [CI](ci.md).

When staging uses a production database host, planning and applying still check the host’s published commit. If the local and published setup both mark staging as non-production, the only unpublished change allowed for that host check is this device’s exact export of staging’s bindings. This lets a DNS cleanup continue without publishing an intermediate commit. A direct production change still requires the staging export to be published.

A committed Git revert can restore an earlier desired setup. A new clone can import committed provider bindings offline. When an existing device would replace recorded provider identities, check that the published bindings descend from the version that device imported.

Track publication separately for each environment. When a private update leaves the environment’s public values unchanged, keep its previous publication evidence, including any pending export. A change to the exported identities invalidates that baseline even if an older checkout happens to match the new values. Matching the recorded values with the published bindings establishes it again.

On an existing checkout, compare or import only the selected environment’s bindings and those it depends on for independent inspections, direct releases, rollbacks and local archive imports. Include the source of an inherited Google project and members of a shared Aurora cluster. Always validate the whole file, repository owner and shared state identities. Keep the full comparison when planning across environments, selecting a shared Railway project or checking a hostname transfer. Health can report other verified deployments. Show conflicting ones as unknown without contacting them.

When a teammate has since published a replacement, the device can also verify that its last exported values for that environment appeared as a change in Git after both the recorded source and the checkout used for export. If the export was interrupted or those commits cannot be ordered, keep the local identities until publication can be verified. Status can inspect recorded workloads when their published resource identities agree. File modification times play no part in choosing which resource to manage.

Planning and source inspection use the recorded setup and provider identities. Review and record changed checkout inputs with `hv_spec` before planning from them. Migration reviews a new destination or a required target database version before saving that change and preparing local dotenv files. Planning may journal a plan in Hypervibe’s local store.

## Records shared between computers

Several people work on one app, and every environment is treated the same. Hypervibe's code does not single out an environment by its name. How much an environment matters is a judgement: Hypervibe reports the signals (name, addresses, age, traffic, database size, what the person said it is for) and the assistant weighs them together before a risky change such as a deletion. People coordinate their own changes. Hypervibe adds one basic guard: a write to a shared record replaces exactly the copy that computer last read, so two changes cannot both land.

When something was changed at a provider outside Hypervibe, Hypervibe does not guess. It says what it found, suggests what to do, and follows the person's decision. Before asking which copy to use, it uses what the person has already said they are doing to suggest the answer.

For an environment with `hosting.managementState: project`, the copy in the project's cloud storage is the one everyone works from, and a computer's own records are a working copy. A computer with no copy uses the shared one and says so. A computer holding the only copy publishes it. When both exist and differ, Hypervibe does not work out which is right: it stops and asks one question, use the shared copy or keep this computer's copy, and the answer is given explicitly (`sharedRecord="use-shared"` or `"keep-local"`). A shared copy that cannot be read is unknown, never absent, and stops whatever depends on it. Changes made by hand at a provider are not modelled.

This covers the record of a moved address on Google Cloud ([data migration](../data-migration.md#stop-forwarding-a-moved-hostname)). The other records kept outside the repository, AWS, Azure and environments with `managementState: local` still live on one computer.

## Runtime configuration ownership

Existing Railway services can retire specific names with `services.<name>.removeEnvVars`. Shared configuration still applies to other services. A filtered plan may retire only the names explicitly selected for its services. Review and confirm retirement after a compatible release is running. OpenTofu-managed clouds currently block service-specific retirement.

Ordinary environment configuration is additive and preserve-only. Omission is
not deletion. Explicit `removeEnvVars` tombstones need exact confirmation and
must reject collisions with desired values, secret slots and integration-owned
keys. Renames use two releases: add the replacement and deploy compatible code,
then retire the old key in a later reviewed change. Do not remove keys while
service configuration is unconverged; deletion may activate a provider revision.

Deferred code deployment does not prove whether runtime configuration activated.
Preserve the provider's explicit rollout requirement and exact post-write
baseline; pending activation keeps status out of sync. An ordinary rollout needs
a different successful deployment identity.

## Existing Railway data resources

Preserve Railway's exact environment-scoped instances, database references and
persistent volumes. A project-level bucket definition does not establish an
instance in another environment. Reusing that definition may create only the
confirmed-absent target instance through its reviewed action; do not duplicate
it or adopt a data instance by name.

Database creation uses the official PostgreSQL template and verifies exact
service, environment, image and volume evidence. Unknown
creation outcomes retain recovery identity and block another create. Missing or
ambiguous persistence must never trigger replacement, restart or an empty-volume
repair.

Railway can detach a datastore volume when its service is deleted. A reviewed
PostgreSQL or Redis teardown can resume using the bound volume ID after verifying
service absence, the original project, environment and mount, and an explicit
null service ID. Check every project environment for other active instances
before deleting that disk. Verify the project no longer lists the exact disk
before reporting completion. A retained datastore or saved volume target without
a disk ID cannot establish which disk the teardown covers. Preserve its binding
and service until the original disk identity is recorded and reviewed.

After a partial database teardown, `hv_status` checks the bound disk without a
provider write. An explicit deletion marker on its recorded instance proves
pending deletion. A remaining project disk without an active instance has no
project-level deletion status. Railway documents a recoverable deletion window
of up to 48 hours. Neither the missing instance nor elapsed time proves the disk
is gone or establishes its billing status. Once the project confirms disk
absence and the service is gone, a new plan can clear the local record.
Applying that plan rechecks both identities without another provider delete.
An older plan that did not review disk deletion requires a fresh plan before
a Railway database teardown can delete a recorded disk.
[Railway volume deletion and restoration](https://docs.railway.com/volumes/reference#deletion-and-restoration)

Keep database issuer references intact and reconcile missing legacy identity
metadata through the isolated reviewed repair, preserving every recorded field.
Service filesystem mounts remain retain-only: omission preserves their data and
bindings, and bound mounts block teardown, replacement or rebinding until a
supported reviewed transition exists. See [service volumes](../service-volumes.md)
and the [shared recovery contract](../recovery-contract.md).

## Integration action ownership

Integration management credentials, runtime keys, provider objects and runtime
projection have separate owners. Generic deploy or service actions cannot set up
an integration as a side effect, and ordinary env deletion cannot retire its keys.
Observe exact account, mode, endpoint and consumer identities before action.
Unmanaged matches are explicit adoption candidates; ambiguous matches block.

Google reCAPTCHA website SCORE keys use a separate encrypted local OpenTofu
partition per app environment. The exact Google project, immutable key ID and
ownership label bind changes independently of hosting. After a verified GitHub
transfer, keep the original label for the key already in private state when
the local transfer receipt matches the current repository and the active
Google project store for that environment. If private state is missing,
restore it before managing that key. A name match blocks creation and never
authorizes adoption. Import an explicitly selected key in
place before reviewing ownership and allowed-domain changes. Disallow destroy
and replacement. Native assessments use only the website key. Review the
destination change directly and leave existing server secrets untouched.
Declaring a legacy secret keeps separate approvals for private retrieval and
installation. Verify Google settings and all declared runtime values before
reporting convergence. See the
[customer workflow](../../skills/hypervibe/references/onboarding-and-connections.md#google-recaptcha-for-a-website).

Cloudflare Turnstile widgets follow the same shape: a separate encrypted local
OpenTofu partition per app environment, bound to the exact Cloudflare account
and immutable site key. A widget has no labels, so its locally built name is
the ownership record. A name or hostname match blocks creation and never
authorizes adoption. Import an explicitly selected widget in place before
reviewing its name, mode and hostname changes. Send the widget's other live
settings back unchanged on an update. Disallow destroy and replacement. Reviews
read the widget list, which omits secrets. The private read of the secret and
its installation into the two declared runtime slots have separate approvals.
Only Google Cloud, AWS and Azure environments are served; Railway is refused
before any Cloudflare request. See the
[customer workflow](../../skills/hypervibe/references/onboarding-and-connections.md#cloudflare-turnstile-for-a-website).

Stripe price replacement must move declared consumers to the new price before
confirmed archival of the old one. Customers, subscriptions and test fixtures
remain application data. Webhook creation must durably account for its one-time
signing value and exact endpoint: verify consumer delivery before accepting the
binding, or verify cleanup of that exact new endpoint and retain uncertain state.
Webhook deletion verifies absence before removing its owned runtime key and
binding. Existing endpoints are not recreated because a signing value drifted;
update the signing secret directly via `hv_secrets` or `hv_plan scope="secrets"`.
A seed consuming new integration configuration waits for those actions and the
verified exact-source application release.

Email separates runtime metadata, sender authorization, DNS, inbound routes,
delivery events and forwarding into explicit action authorities. Cloudflare
Email Routing (`email.forwarding`) uses its own encrypted OpenTofu state
partition per environment (`hv_plan scope="email-routing"`), backed by the
pinned Cloudflare provider for DNS activation, destination addresses, alias
rules and catch-all. DNS activation and shared account-wide destinations carry
`prevent_destroy` and are not implicitly deleted; removed alias rules are
destroyed through OpenTofu after import/adoption. Preserve an
accepted inbound callback when its domain, service and path are unchanged and
exact attachment evidence remains valid. Unknown attachment or signing evidence
blocks route changes, and an account-level delivery-event webhook has only one environment owner.
External sender verification remains pending until observed complete. Follow
[sender readiness](../email-sender-readiness.md),
[delivery-event signing](../sendgrid-webhook-signing.md) and
[Inbound Parse signing](../sendgrid-inbound-signing.md); their unsupported security
transitions must not be replaced with deletion and recreation.

Declared generic webhooks are configuration only; they do not authorize vendor
API calls. Compose callbacks from the exact public-service binding and a
query-free declared path. Keep secret-bearing supplied URLs out of output.
[Webhook readiness](../webhook-readiness.md) distinguishes configured HTTPS and
verification material from application signature verification and event handling.
