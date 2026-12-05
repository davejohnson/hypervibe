# Database provisioning and persistence review

Reviewed 2026-10-24 against the eight database providers registered at that
date. Cloud SQL, RDS and Azure PostgreSQL creation has since moved to the
OpenTofu engines, so their rows below describe retired adapter paths. The machine-readable
[provider matrix](../test/provider-contracts/database-provisioning-provider-matrix.json)
records each native create API, storage model, identity, completion boundary,
recovery behavior, prerequisites and coverage gap. Official documentation was
read during this review; tests never download it.

## Shared contract and challenged assumption

A provisioned database must have a durable provider identity and storage that
survives replacement of its compute process. For a service-backed database,
the PostgreSQL data directory must be inside the exact service instance's
attached persistent volume. For a native managed database, the native database
resource owns storage. A successful create response, healthy process, familiar
service name, image name or dashboard icon is insufficient proof.

The counterexample is PostgreSQL running successfully from a container image
whose data directory is outside its persistent mount (or which has no mount).
It can accept writes and later initialize an empty database after a deployment.
Another counterexample is a managed database create that is rejected: falling
back to an ordinary hosting container would violate the declared database intent.

Provisioning must fail honestly when the provider cannot establish the required
identity/storage contract. Observation must preserve unknown evidence instead of
treating it as absence. Existing databases require preservation-safe inspection;
attaching a fresh empty volume or recreating a same-named database is not a
preservation-safe implicit repair. Explicit discard-data initialization is a
separate, narrowly scoped lifecycle operation described below.
Desired backup policy, available recovery points and a successful restore remain
three separate claims. No project incident cause is established by this review.

## Named provider findings

| Provider | Native storage and implemented creation path | Independent evidence and limits |
| --- | --- | --- |
| Railway | Reviewed creation uses the official PostgreSQL database template through `templateDeployV2`, then verifies its service and attached volume. Persistence depends on the actual data directory and mount, not its icon. | Railway documents [service construction](https://docs.railway.com/databases/build-a-database-service) and [persistent volumes](https://docs.railway.com/volumes). The [official image contract](https://github.com/docker-library/docs/blob/master/postgres/README.md) distinguishes version-specific data-directory defaults. Template or volume acknowledgement alone cannot verify the resulting attachment. |
| Cloud SQL | Native Cloud SQL instance, using provider-default database disk configuration; SQL Admin `instances.insert`. | [Instance API](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances/insert) and [storage settings](https://docs.cloud.google.com/sql/docs/postgres/instance-settings). No Cloud Run database-image fallback exists in this path. Default capacity and live recovery remain unverified here. |
| RDS | Native RDS instance with explicit encrypted 20 GiB `gp3` storage. | [CreateDBInstance](https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_CreateDBInstance.html) and [EBS-backed database storage](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Storage.html). Existing tests exercise SDK command inputs and lifecycle behavior; this review does not upgrade that evidence to create wire-schema or live certification. |
| Azure PostgreSQL | Native Flexible Server with explicit 32 GiB managed disk and auto-grow. | [Create API](https://learn.microsoft.com/en-us/rest/api/postgresql/servers/create-or-update?view=rest-postgresql-2025-08-01) and [managed storage](https://learn.microsoft.com/en-us/azure/postgresql/compute-storage/concepts-storage). Subscription/resource-group ownership and runtime access are prerequisites, separate from durability. |

The bounded review found no second image-without-volume provisioning path among
the other seven providers. That is a source-and-contract finding, not proof that
every deployed database is durable, correctly wired, backed up or recoverable.
This work does not alter application repositories or adopt/repair existing cloud
resources.

Legacy runtime-reference metadata uses the existing isolated `database-bindings`
stage. The optional provider-neutral database capability observes the exact
bound resource and returns only its direct-URL variable name plus a fingerprint
of identity and key presence. Railway implements this capability using its
[variable API](https://docs.railway.com/integrations/api/manage-variables) and the
recorded official PostgreSQL template. Cloud SQL, RDS and Azure
PostgreSQL explicitly do not implement this service-variable
metadata capability; their native URL projection is unchanged. The provider
matrix and ordinary CI require that distinction for every registered database.

The local repair requires independently observed native backup-source identity,
an exact reviewed action, unchanged binding metadata, and fresh matching variable
evidence. It merges only an absent `directUrlVariable` name, never overwrites an
explicit selection, and preserves the legacy private reference when it exists.
Valid partial legacy scope is completed only when the independently observed
native source agrees with every recorded key; malformed or conflicting scope is
preserved and blocked. The reviewed partial scope is checked again at apply.
The exact service's observed name must match the committed reference namespace;
a renamed database or stale reference name is blocked without automatic renaming.
An unknown read or unusable selected key blocks dependent work. It does not
change variables, credentials, volumes, workloads, or database contents, and its
fingerprint never includes credential values or credential-derived hashes.

Railway's official CLI at immutable revision
`f60f3a77b980c47f1136909fbd9a443e29a2b95f` distinguishes
[database addition](https://github.com/railwayapp/cli/blob/f60f3a77b980c47f1136909fbd9a443e29a2b95f/src/commands/add.rs)
from Docker-image services. Its
[template deploy implementation](https://github.com/railwayapp/cli/blob/f60f3a77b980c47f1136909fbd9a443e29a2b95f/src/commands/deploy.rs)
passes the fetched serialized configuration through to `templateDeployV2`,
preserving native fields and generators, and waits for workflow completion.
The checked-in [source excerpts](../test/provider-contracts/railway/database-template-source.json)
and [recorded public template response](../test/provider-contracts/railway/postgres-template.recorded.json)
provide independent evidence beyond the opaque GraphQL JSON scalar. The
recorded PostgreSQL 18 template explicitly puts `PGDATA` at
`/var/lib/postgresql/data/pgdata` and mounts `/var/lib/postgresql/data`, so its
explicit configuration outranks the upstream image's default. Template metadata
was read publicly without authentication; no database was created by recording
this evidence. Nullable template provenance fields are not storage proof.

## Railway replica configuration

Railway's legacy `ServiceInstance.numReplicas` field is nullable. A null value
does not mean one replica. The shared Railway configuration check can establish
the configured total from a nonempty `multiRegionConfig` map only when every
region and replica count is valid and explicit. Fresh database initialization
requires exactly one; the retained-volume boundary permits at most one.
Missing, null, empty or malformed regional evidence cannot replace an unknown
legacy count. Neither path changes replica settings to make admission succeed.

The [pinned source excerpts](../test/provider-contracts/railway/replica-configuration-source.json)
cover the schema, environment configuration model and official CLI inspection.
The CLI reads a deployment's manifest, while code configuration can override
dashboard settings for that deployment. Configured replica evidence therefore
does not prove the number or health of running containers. The CLI's legacy
manifest fallback and permissive display counts are not null-to-one defaults
for Hypervibe authorization.

New initialization snapshots include normalized replica topology in their
reviewed fingerprints, so a region change cannot retain approval merely because
the total remains one. Previously persisted pending snapshots retain their
original legacy validation and fingerprint semantics; new regional evidence
does not retroactively widen their authorization. The shared contract and the
eight-provider admission matrix above are unchanged: this is a Railway parser
correction. These source contracts and reconstructed boundary tests do not
establish BillForge's observed regional map or live initialization compatibility.

## Executable enforcement and evidence limits

`database-provisioning-provider-contracts.test.ts` compares the named matrix with
the complete database registry, so an added provider cannot bypass this review.
Its native API checks call the real Cloud SQL and Azure PostgreSQL
adapters through serialized HTTP. Reconstructed preflight
responses permit one native database create, which is rejected with HTTP 400.
The assertions require a failed receipt and no hosting-resource fallback or
follow-on mutation. Authentication is synthetic; no provider is contacted.
These checks supplement the existing provider
lifecycle tests. They do not validate complete response schemas, successful
creation, disk contents, restarts, or recovery. RDS has existing SDK-command
coverage rather than a new create-transport case in this test.

The regression suite is included by the ordinary `npm test` Vitest configuration.
The committed `hypervibe-acceptance.yml` workflow runs typecheck and `npm test`,
and the desired project spec declares `Hypervibe / acceptance` required.
Passing offline checks do not establish live branch-protection enforcement or
provider certification. Railway's persistence regression and its observed
before/after result belong in the accompanying implementation change; the
cross-provider audit tests are baseline conformance checks, not newly reproduced
bugs in those seven providers.

## Railway regression record

Before runtime edits, `railway.database-template.api-contract.test.ts` observed
`serviceCreate`, `variableCollectionUpsert`, `volumeCreate` and redeploy where the
user requirement and official CLI require one `templateDeployV2`. The real-client
persistence regressions observed a verified database noop both without a volume
and with `PGDATA` outside its mount; removing the disk did not change the plan's
observation fingerprint. Issuer-reference transport regressions rejected the
official composed URL as `unsupported_reference` and omitted `DIRECT_URL`.
These are reproduced code defects, not a proven cause of Billforge's incident.

The corresponding regressions now require official template deployment,
unchanged reference/generator definitions, exact persistent configuration,
blocked missing/unknown evidence and stale-plan rejection on volume changes.
Template tests cover failed/pending/uncertain workflows, malformed acknowledgements,
extra resource rejection, two environments, provider-assigned names, and raw alias
readback. Shared lifecycle tests cover confirmation, durable bindings, incomplete
provisioning recovery and mutation-free noop. Existing data is not automatically
adopted, attached to a new disk, migrated, restarted or deleted.

The official CLI establishes complete-workflow plus before/after service inventory
correlation. Hypervibe additionally requires matching template provenance and the
original template service key, exact environment/image and a unique new identity.
The schema permits nullable template provenance; the semantic equality between
`templateServiceId` and the serialized slot key remains unverified against a live
deployment. Missing/mismatched provenance therefore blocks with retained recovery
state rather than guessing ownership. The pinned schema validates GraphQL types;
the public recorded template and official CLI source separately establish opaque
serialized-configuration expectations. No live creation, persistence experiment,
backup, restore or customer repair was performed by this change.

The Railway retained-resource regression also challenges the assumptions that
every PostgreSQL image ends in `/postgres` and every durable database uses the
default mount. The official `railwayapp-templates/postgres-ssl` image and a
recorded valid nondefault mount are counterexamples. The real-client pinned-SDL
tests in `railway.database-retained.api-contract.test.ts` observed both failures
before the shared image predicate and exact recorded-mount checks were applied.
The retained path now checks provider scope, image and live volume identity,
preserves ambiguous/unsafe evidence, and remains idempotent after confirmed
absence. These are offline lifecycle results; no live database was deleted.

Explicit Railway adoption has a separate reference round-trip regression in
`railway-database-import.contract.test.ts`. The recorded current template has
`DATABASE_URL` without `DATABASE_PRIVATE_URL`; before the fix, a successful
real-client/MCP import omitted the selection metadata and projected the missing
private alias as `DIRECT_URL`. The test observed that missing metadata before
runtime edits. Import now privately reads only the confirmed mapped instances,
requires nonempty selected keys, and stores their names without their values.
Existing `DIRECT_URL` or `DATABASE_PRIVATE_URL` keys take precedence; an empty
present alias blocks instead of choosing a different destination. The passing
transport regressions include two environments, unreadable/malformed variables,
no writes on incomplete evidence, and preservation after a failed force-import.
This establishes configured key presence and reference projection, not SQL
authentication, successful runtime resolution or a live import.

Three additional serialized import counterexamples initially adopted observed
service names containing reference delimiters or a newline. Import now invokes
the shared reference builder before local writes and rejects those names with
value-free diagnostics. These tests exercise reference construction from a
provider response; they do not claim Railway permits creating every synthetic
name used by the negative cases.

The import round-trip also reproduced a missing environment ID in the saved
PostgreSQL scope. Import now retains both project and environment IDs, and the
same real-client test verifies that subsequent credential inspection accepts
each imported binding in its own environment.

Legacy bindings with complete provider scope and committed database identity also
need the URL-key metadata. The lifecycle regression initially returned a full plan
without the required repair; it now produces an isolated `database-bindings`
action, rechecks its evidence during apply, and reaches an ordinary noop afterward.
The real-transport cases cover denied reads, unusable present keys, changed scope
or selection, preserved explicit choices, export retries and deferred secret
inputs. Credential-value changes do not change this value-free metadata
fingerprint. Separate template regressions also reproduced a stale serialized
`value` taking precedence over the official `defaultValue`, and a composed URL
pointing at the wrong component references. Both now fail safely or use the
official default as appropriate. These checks do not establish live URL
resolution or database authentication.

## Public database access admission

Railway database operations no longer create public TCP proxies. Private-only
query and migration access returns a value-free limitation with operator SSH
guidance; existing endpoints and cleanup of earlier owned leases are preserved.
The recorded official template has empty `networking`. Before `templateDeployV2`,
Hypervibe rejects public endpoint entries and unknown or malformed networking
inside that opaque configuration. Private DNS and URL references remain intact.

Two real-client query/migration regressions first failed because they serialized
`tcpProxyCreate`; they now pass with no provider mutations. Six template
regressions first failed by sending deployment requests with public or unreviewed
networking, then passed after admission checks. Fixtures use the pinned official
GraphQL schema and independently recorded template metadata. These normal
acceptance tests do not establish live template deployment or CLI tunnel
compatibility. The operator workflow and secret-output limits are in the
[installed recovery guidance](../skills/hypervibe/references/deployment-and-recovery.md).

Review also reproduced lost existing-endpoint reuse in migration and credential
operations after creation was disabled. Both regressions failed, then passed
with a read-only resolver scoped to the exact component. It preserves the
configured identity, credentials and connection options, changes only the
transport address, and leaves runtime URLs and explicit connections intact.
Synthetic SQL responses in these route tests do not prove authentication.
