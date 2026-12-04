# Daily backup protection

Hypervibe reports requested daily backup coverage for an environment's databases,
persistent service volumes and object buckets independently from deployment.
Ordinary planning, direct apply and generated GitHub releases do not
require backup setup, an archive bucket, a recovery point or a tested restore.
Read coverage and recovery health through `hv_status` or an explicit
`hv_plan scope="backups"`. Ordinary plans do not run recurring-backup health
checks or read recovery archives. Explicit destructive-operation checkpoints
remain separately reviewed. Missing or unknown coverage is not deployment drift
or proof that a backup has run.

New cloud projects enroll their native PostgreSQL databases and application buckets when the resources
are declared. An existing project can opt in with `projectCare.backups`. An explicit environment
exclusion (`backups.mode: "disabled"`) skips enrollment of new resources.

- Review the database's native protection with the ordinary infrastructure plan.
- After the source bucket exists, run `hv_plan scope="backups"` for its environment. Review and approve
  the separate archive, access and daily copy job. The archive keeps seven completed daily copies.
- Use `hv_status` to check freshness. Each enrolled source is reported independently. A recovery point
  up to 26 hours old is current, allowing two hours for variation in daily completion times. Unavailable evidence is unknown. Database points cover the provider's
  server or cluster. Shared Cloud SQL instances currently report unknown. File copy freshness uses
  the completion time. Status also shows the start time when available and names the archive.
  For dedicated Cloud SQL, Hypervibe checks the point-in-time recovery window and completed automatic
  backups on the current instance. Aurora reports the cluster's latest restorable time. For Azure,
  Hypervibe reads the bound server's completed automatic full backups.
  [Cloud SQL backup runs](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/backupRuns/list)
  · [Aurora recovery window](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Backups.html)
  · [Azure server backups](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/concepts-backup-restore)
- The OpenTofu engines currently have no scheduled, isolated application restore test. An executable
  backup plan or fresh data point leaves application recovery untested.

## Separate managed recovery program

The following `backups.mode: "daily"` policy describes the separate managed recovery workflow.
Google Cloud, AWS and Azure use the native settings above. Their OpenTofu engines cannot deploy
the managed recovery workflow. Older projects using a supported workflow may declare daily intent:

```json
{
  "backups": { "mode": "daily" }
}
```

Omitting `backups` means backup management was not requested. Its effective
`mode: "disabled", source: "default"` describes Hypervibe intent, not observed
provider protection; existing snapshots remain untouched. It does not authorize
backup mutations or infer an archive bucket. To configure the managed daily program,
request the separate `hv_plan scope="backups"` workflow and review its exact
actions. Coverage reads do not insert fields into older specs or change their
existing deployment-contract hashes.

A disposable environment may opt out with a reason:

```json
{
  "backups": {
    "mode": "disabled",
    "reason": "Disposable preview data can be recreated from fixtures."
  }
}
```

This excludes the environment from Hypervibe's daily coverage intent. It
does not disable a provider's existing backups, delete recovery points, remove
PITR, or shorten retention. The exclusion remains visible in coverage output.
To retire an existing managed backup workflow after declaring this exclusion,
run `hv_plan scope="backups"` for that environment and review its exact removal.
An ordinary deployment plan preserves the existing program.

## Separate backup setup from deployment

Backup setup follows `hv_spec` → `hv_plan scope="backups"` → `hv_apply` →
`hv_status`. Coverage includes declared resources and retained database,
mount and object-bucket bindings. Previous or unresolved targets remain visible
as unknown coverage until their exact sources are reconciled. A provider
capability must establish the exact source identity and observe its current policy before a policy change
can be planned. Unknown observation is a gap, never proof that protection is
absent or that it is already sufficient.

A requested backup resource first receives a durable binding in an isolated
provisioning plan. Subsequent backup-scoped plans configure protection and
publish the reviewed backup program. The tool reports incomplete backup stages
as pending. An unsupported source, unknown read, missing point or expired
restore proof prevents a claim of healthy recovery coverage; it does not block
ordinary deployment. Skipping optional backup setup never marks it complete.

Accepted deployment workflows can still need credential or binding
synchronization. That downstream work must not prevent an independent backup
archive from receiving its reviewed storage binding. Archive provisioning keeps
its real namespace dependencies and does not synchronize CI credentials, wire
application services or authorize a rollout in the same stage.

Once the deployment workflow is accepted and its resource prerequisites exist,
`managed-ci-credentials` prepares its environment credentials and records the
accepted workflow binding. This may create the named GitHub environment if it
does not exist. It does not deploy the application, update the applied deployment
contract or count as backup evidence. Missing access and unknown credential
observations remain blocking.

A recovery-readiness blocker applies only to explicit backup work. Tool output
preserves the protection gaps without requiring another environment to repair
them before deploying. It does not request a new provider credential unless a
separate connection failure was observed. Ordinary repository publication
preserves every accepted backup program and never publishes a new one, even
when it is ready. Backup program changes require explicit backup-scoped review
for the selected environment. This does not authorize unrelated repository
policy updates or another environment's program. Explicit program removal does
not delete provider snapshots, backup storage or retained recovery sets.

Supported adapters add daily protection while preserving existing weekly or
monthly schedules, longer retention and PITR. Native retention is reported as
observed; the default does not promise the same retention window on every
provider. Existing stronger protection must not be replaced by a smaller
Hypervibe default. Policy operations do not restore data, change the source
image, redeploy workloads, or create a one-time checkpoint.

### Use the cloud's automated database backups

Set `database.automatedBackups` to `true` in the environment's `hv_spec`, then
review `hv_plan scope="infrastructure"` and apply any proposed change. This
requests the provider's own PostgreSQL backups. Removing the setting leaves
existing protection in place.

| Database | What the setting does |
| --- | --- |
| Google Cloud SQL | Enables standard automated backups on the environment's dedicated instance. Enabling them can incur storage charges and requires approval. Existing retention, backup windows and point-in-time recovery settings are preserved. An environment on an app-shared server can use backups already enabled on that server. [Cloud SQL backups](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backup-options) |
| AWS Aurora PostgreSQL | Aurora always backs up the cluster. Hypervibe creates its shared cluster with a one-day recovery window and preserves longer retention. [Aurora backups](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Backups.html) |
| Azure Database for PostgreSQL | Flexible Server automatically backs up the whole server. Hypervibe starts it with seven days of retention and preserves existing retention and redundancy. [Flexible Server backups](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/concepts-backup-restore) |

This setting covers PostgreSQL only and creates no recurring Hypervibe job.
Independent copies, uploaded files and restore tests need separate protection.
A confirmed backup setting describes the schedule. A retained recovery point
and a successful restore each need their own evidence.

Cloud SQL instances using Google's enhanced Backup and DR service have a
separate backup plan. Hypervibe currently verifies standard backups only.

Without the setting, ordinary engine plans preserve the existing Cloud SQL
backup configuration and edition, Aurora retention, and Azure retention and
geo-redundancy. Missing retention fields are preserved.
Ordinary sizing that conflicts with a retained Cloud SQL Enterprise Plus edition
is blocked at planning; supported Enterprise size changes remain available.
The real pinned-engine regression in
[`database-backup-preservation.test.ts`](../src/adapters/engine/opentofu/__tests__/database-backup-preservation.test.ts)
uses mocked cloud operations to cover existing protection, incomplete settings,
and creation defaults in ordinary CI. This establishes plan behavior, not live
backup availability or successful recovery.

Policy changes are separate reviewed, billable actions with exact confirmation.
A durable reservation records each attempted write before contacting the
provider. An uncertain result permits observation and reconciliation, but never
an automatic repeat of that write. Recovery also compares a provider-owned hash
of the native schedules and settings that must survive the change. Observing
daily scheduling alone cannot clear an attempt if previous protection changed.
Hash mismatches remain a coverage gap for review, even when an external change
may have strengthened protection.

An outstanding named database checkpoint keeps its existing isolated priority.
Daily-policy work cannot bypass that checkpoint or be bundled into its apply.
The checkpoint and recurring policy answer different questions: a backup for
this change versus protection that continues tomorrow.

Temporary container filesystems and request scratch directories are not
persistent volumes. They are not covered by a mount backup. Application-owned
files awaiting user review may still need preservation: the application must
place those bytes in durable storage or account for them in its recovery plan.
Hypervibe cannot infer that a directory called `tmp` is disposable.

### Restore a PostgreSQL copy

Choose a time when the data was good. Ask Hypervibe to restore a separate copy
for the environment. It saves `database.restoreCopy: { at: "2026-05-01T12:30:00Z" }`
in the app settings. Use a time the cloud still retains. On Google Cloud, a
standard automated backup can also be selected with `{ backupRunId: "123456" }`.
`hv_status` shows the ID when that backup is the latest available recovery point.

Review the named source and destination in `hv_plan`, then approve `hv_apply`.
The provider creates a separate billable server or cluster. A shared server
includes its other databases. App connections still point to the original.
Use the restored server from the project's existing network and database access
to inspect or recover the data you need. On AWS the copy includes a private
Aurora writer. On Azure it includes a private endpoint. Google Cloud retains
the source network placement. The generated destination name starts with
`hv-recovery-` and appears in the plan.

Remove `restoreCopy` from the settings and review and approve the deletion when
finished. Keeping the copy incurs provider charges. Selecting another recovery
point while a copy exists replaces it. The plan names both copies. Both can incur charges during the replacement.

## What a status means

Keep these facts separate in receipts and operator guidance:

| Fact | Required evidence |
| --- | --- |
| Daily policy configured | Fresh native policy observation, or the exact published and active managed backup workflow, for the bound sources and destination. |
| Recovery point available | A completed, usable point on that resource, with its identity and retention checked. |
| Restore tested | An isolated restore and its declared data/application checks actually succeeded. |

Native policy adapters establish the first fact only. The managed recovery-set
runtime below supplies separate completed-point and restore evidence. Status
reports policy, available recovery points and restores independently. Unsupported
adapters, missing prerequisites and unknown reads remain explicit gaps.

Independent daily database and bucket backups let an operator recover each
resource separately. An application that needs a single recovery point across
both can request a compatible database/file recovery set, with coordinated
writes or another verified consistency mechanism where needed.
See the [shared recovery contract](recovery-contract.md) for the separate
verification checks and the distinction between code rollback and data restore.

## Back up a storage bucket

Set `storage.<name>.automatedBackups: true` on the environment that hosts
the files, using the bucket name from the project spec. Run `hv_plan` for
that environment with `scope="backups"`. Review the source, separate archive,
daily job, access and charges before applying the plan.

On Google Cloud, an app's service account can have permission to change or
delete files in every bucket in its project. When the app has that grant,
the first plan excludes the proposed archive from it. The app can still
manage uploads in its own bucket. After applying that change, plan backups
again to review the archive and daily job.

The job copies the files once a day and keeps the last seven successful daily
copies as history builds. Each completed copy has its own manifest listing
the original file names and where their bytes live in the archive. Once setup
is complete, `hv_plan scope="backups"` lists the retained dates and manifest
paths. Use `hv_backup_file` with the same environment and `storageName` to see
available dates. Select a `date` to browse original file names. Download with
`action="download"`, that date, the exact `objectKey` and an absolute
`outputFile` for a new local file. Hypervibe checks the retained revision,
length and SHA-256 before saving the file.

During a migration, each backup covers the files in its own source bucket.
Keep backing up the live environment for as long as it receives uploads. A
backup on the destination covers files that have reached that bucket. Keep
the old archive available for recovery dates that precede the move.

One daily copy supports up to 100,000 objects, 5 GiB per object, 100 GiB of
files in total and a 32 MiB manifest. Allow for storage and requests for the
manifest and one small tracking object per file. An interrupted run
keeps earlier completed days available. Later runs reclaim partial copies
they can identify. If unresolved files reach the size or count limit, the
job stops writing new copies until the archive can be checked.

## Managed retained recovery sets

The baseline is daily execution, retaining seven completed sets as history
builds, and restore evidence no older than seven days. The first verified set
can satisfy backup readiness; seven prior runs are not an activation prerequisite.
Retention removes older sets only after preserving seven complete sets and the
latest tested restore. The initial implementation performs
the isolated restore during every successful backup, which is stronger than
the weekly minimum. It uses a published, immutable Hypervibe helper image;
no application deployment or public database URL is required by the admitted
Railway private-task path.

Ordinary deployment never derives a backup bucket from application storage.
For requested backup setup, declare a separate bucket with `purpose: "backup"`
and select it in `backups.destination` when ambiguous. This supports a chosen
application-specific name. With explicit daily intent and `scope="backups"`,
the planner may instead propose `hypervibe-backups` using an existing application
storage provider and region. That proposal is a separately reviewed, billable
action requiring exact confirmation, with no application credential injection.
Existing names are never repurposed. Removing the policy retains its backup
bucket and historical sets.

Activation requires `backups.mode: "daily"`, `backups.runnerImage` set to the
actual published helper digest, and complete source/destination bindings. A
combined database/files set also declares one `fileReferenceQueries` entry per
application bucket, each returning one text column named `key` from the restored
database. A digest placeholder is not runnable infrastructure. The reviewed
backup workflow and exported database identities must be committed before its
controller accepts a run.

Database bindings must include valid durable `providerScope` coordinates. A
legacy binding with wholly absent scope may receive a separate, confirmed
`database-bindings` plan. Its native backup observer must independently prove
the exact bound database and all scope coordinates, which must agree with the
existing legacy bindings. Apply rechecks that evidence and saves only the missing
scope; it does not change provider resources, desired state, credentials or
checkpoint history. Re-plan after this prerequisite. Conflicting, incomplete or
unobservable identities remain blocked; see the
[provider review](recovery-contract.md#legacy-database-scope-reconciliation).
Hypervibe never substitutes an assumed hosting placement for database evidence.

The managed program currently covers at most one bound PostgreSQL database and
declared application buckets. Retained databases or buckets outside that target
remain visible coverage gaps; they do not inherit the current target's healthy
receipt. This program does not implement restore verification for those retained
sources, so their recovery readiness remains incomplete without blocking
ordinary application deployment.

For initial setup, follow the plan's stages in order:

1. Declare the published helper digest, backup destination and any database
   file-reference queries through `hv_spec`. Run `hv_plan scope="backups"`, review and
   confirm its prerequisite actions, then apply them with `hv_apply`. Re-plan
   after each prerequisite stage so resource bindings and native policies can
   be observed before dependent work.
2. Continue `hv_plan scope="backups"` for the environment whose backups are
   requested. Once resource binding and CI credentials are ready, the plan
   reports `backup-program-publication`. This works when the canonical GitHub
   environment is different or has backups disabled. The proposal contains only
   the selected environment's backup program; unrelated repository policies and
   other environments' programs remain separate.
   Confirm and apply the repository action to open the infrastructure pull
   request. This proposes the program; it does not merge, dispatch a backup or
   deploy the application. Review and merge the program, current spec and latest
   `.hypervibe/bindings.json` export into the repository's default branch.
3. Use `hv_ci_status` to discover the published
   `.github/workflows/hypervibe-backup-<environment>.yml` definition. Dispatch that
   exact definition on the default branch with `hv_ci_trigger` and
   `inputs: { "operation": "backup" }`, then inspect the run with `hv_ci_status`.
   An uncertain backup execution is inspected with `operation: "health"`;
   rerunning its backup attempt is rejected.
4. After a completed recovery set and cleanup are verified, inspect `hv_status`
   and re-plan with `scope="backups"` if backup work remains. `backup-readiness`
   reports missing, stale or unknown recovery evidence only in that explicit
   workflow. Ordinary application deployment remains independent. A successful
   backup prerequisite apply is neither an application release nor proof of a
   completed backup or restore.

The runtime holds a read-only SQL snapshot, archives it, reads the stored bytes
back and restores them into an owned local PostgreSQL instance. Object streams
use native revision conditions, retained per-run keys and SHA256 read-back.
Files are restored into a fresh temporary location and independently checked.
Every database-referenced key must be present in the matching file manifest.
A combined completion marker is written last; a second controller marker records
successful completion and verified cleanup of the private task or controller-local
run. Partial sets cannot count toward health or retention. Retention deletes only conditionally matched,
manifest-owned keys after preserving seven complete sets and the latest tested
restore. It never propagates source deletions into retained history.
SQL archives and copied files record the native revisions observed during their
checksum-verified read-back. Health and retention compare those revisions with
current inventory, including the final inventory used for conditional deletion.
A same-size replacement with a changed native revision invalidates the prior restore proof. This remains a
native-validator check, not a continuous byte audit. Provider soft delete or
version history may retain older billable bytes after a current key is removed;
this policy does not purge that history.

SQL, object and joint completion manifests now use evidence format 2. Existing
format-1 proof cannot certify the current program because it lacks retained
revision evidence. Historical target contracts remain readable as stored JSON
and are left untouched; they neither certify nor block a newly completed current
contract. A new helper digest requires a reviewed program update and a fresh
successful backup. Missing historical proof is never synthesized.

This establishes referential compatibility, not a global transaction across
arbitrarily mutable files and SQL. Applications that overwrite keys in place
need a stronger version/snapshot contract before calling that combination
consistent. Database coverage excludes cluster roles, grants, server settings
and the running application artifact; see the
[logical backup runtime](postgres-logical-backup-runtime.md).

The managed GitHub workflow schedules one backup each day at 03:17 UTC. It
shares the deployment concurrency group. Each backup verifies the restore
before reporting success. To check health between runs, dispatch the workflow
with `operation: "health"`. This read-only check compares committed manifests
and prior restore evidence with the current inventory. There is no separate
scheduled health check or GitHub issue alert.

Controller failures emit a version-2 operational receipt with a closed failure stage and
category. When known, it includes HTTP status, task status, exit code, whether a
provider mutation was attempted, and provider cleanup verification. Inspect
the GitHub Actions run for its outcome and download its receipt artifact when
available. The controller includes reason codes and excludes raw errors,
credentials and worker logs. Worker failure markers cannot certify task
completion or cleanup.
If local restore resources or storage clients also fail cleanup, a finite
`localCleanupFailed: true` flag preserves that warning alongside the primary
failure. It is separate from provider task cleanup verification; its absence
does not certify cleanup.
An unknown applied count stays `null`; only explicit evidence of no attempted
mutation permits zero. Inspect a failure after an attempted write before
manually authorizing another backup, even if its category is authorization or
timeout. The workflow blocks reruns of the same backup attempt; it does not
suspend later scheduled runs. If the controller never starts, the run may fail
before it produces a receipt.
Diagnostics do not reconstruct the cause of an older generic failure.

Operational receipts are separate from retained recovery evidence: SQL, object
and joint manifests remain format 2 and controller completion markers remain
format 1. Legacy version-1 operational receipts lack failure-stage details.

An installed workflow with an hourly health check and issue alerts keeps that
schedule until its replacement merges into the default branch. Ordinary
repository publication preserves the installed backup files. To adopt the
daily-only workflow, set `backups.runnerImage` to the `image` in the matching
release's `backup-runner-release.json`. Run `hv_plan scope="backups"` for that environment.
Review and apply the scoped proposal, then merge the workflow, target contract
and corresponding spec. The helper verifies the published files before it
runs. Previous recovery sets remain in storage. The first successful backup
under the new digest supplies recovery evidence for the new program. An issue
opened by the previous workflow retains its last status.

Generated GitHub deployment workflows do not run backup health gates
or require backup helper credentials before migrations or rollout.
Verified immutable code rollback keeps its existing separate evidence path.

The helper image must be built and published before setup. Merging the managed
workflow enables its schedule; a successful first provider execution is required
before claiming operational backup protection. No live deployment, backup completion or restore is certified
by these source changes. The private database runner is currently admitted only
for Railway hosting with a Railway database. Combined SQL/files jobs also require provider-proven, bucket-scoped
worker credentials. That handoff is implemented for Railway buckets; S3, GCS
and Azure remain blocked for combined jobs. Object-only jobs use their stream
adapters in the controller without handing control-plane credentials to a worker.

## Provider review and implementation coverage

Reviewed against the named registry providers and official sources on
2026-09-30. Native product capability, Hypervibe adapter implementation and live
verification are separate evidence. A row marked unsupported below means
unsupported by this Hypervibe capability unless it explicitly identifies a
native product limitation. No row certifies a live backup or restore.

### Databases

| Database provider | Native evidence and limits | Hypervibe daily-policy coverage |
| --- | --- | --- |
| Railway | [Daily volume schedules](https://docs.railway.com/volumes/backups) coexist with weekly/monthly schedules and have a native six-day retention window. PITR is separate. | Observe the exact database volume instance; add daily while preserving other schedules. Missing observed retention remains unknown. |
| Cloud SQL | [Standard daily backups](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backups) have count-based retention; [Enhanced Backup and DR](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backup-options) is a separate control plane. | Standard daily policy observation and additive enablement. Preserve existing retention, windows and PITR. Legacy explicit backup/PITR policy keeps its meaning. |
| RDS | [Automated daily backups](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html) retain one to 35 days when enabled. Moving retention between zero and nonzero can interrupt service. | Unsupported by this adapter capability; no implicit retention change. |
| Azure PostgreSQL | [Flexible Server backups](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/concepts-backup-restore) have daily cadence and configurable retention. New snapshots can pause while data is unchanged. | Unsupported by this adapter capability. Snapshot age alone cannot prove a missed backup for an idle database. |

Daily intent does not automatically enable PITR, HA or a paid
provider tier. Some native products combine daily snapshots with continuous
history; adapters must preserve those semantics instead of treating them as
interchangeable or disabling stronger protection to match a label.

### Persistent service mounts

| Hosting provider and backing store | Native evidence and limits | Hypervibe daily-policy coverage |
| --- | --- | --- |
| Railway volume | [Native schedules](https://docs.railway.com/volumes/backups) include daily backups retained six days. Wiping the volume also removes its backups; this is not an independent off-provider copy. | Daily schedule observation and additive configuration for the exact bound volume. |

### Object storage

Object versioning, soft delete and replication are useful protections, but they
are not proof of an independent retained backup. A mirror that overwrites its
only copy or propagates deletion also does not preserve daily recovery history.

| Provider | Native evidence and candidate mechanism | Hypervibe daily-policy coverage |
| --- | --- | --- |
| Railway buckets | [S3-compatible operations](https://docs.railway.com/storage-buckets) support copying objects; versioning, object locks and lifecycle configuration are unavailable. A separate retained-copy destination is needed. | Managed retained-copy stream and private SQL/files handoff implemented; live acceptance remains required. |
| Amazon S3 | [AWS Backup](https://docs.aws.amazon.com/aws-backup/latest/devguide/s3-backups.html) supports daily periodic recovery points in a vault. Source versioning is a prerequisite, not the separate backup itself. | Managed retained-copy stream implemented. A scoped private SQL/files credential handoff and native AWS Backup vault management remain unimplemented. |
| Google Cloud Storage | [Storage Transfer Service](https://docs.cloud.google.com/storage-transfer/docs/create-transfers) can schedule daily copies. A retained destination/history policy is still required; [source versioning and redundancy](https://docs.cloud.google.com/storage/docs/protection-backup-recovery-overview) are different protections. | Managed native stream preserves generations and raw gzip bytes. Object-only runner supported by the shared contract; private SQL/files handoff remains blocked. |
| Azure Blob Storage | [Vaulted backup](https://learn.microsoft.com/en-us/azure/backup/blob-backup-configure-manage) supports daily schedules. [Operational backup](https://learn.microsoft.com/en-us/azure/backup/blob-backup-overview) keeps protection in the source account rather than copying data to a vault. | Managed native conditional object stream implemented; private SQL/files handoff remains blocked. Native vaulted-policy management is separate. |

The retained-copy implementation extends existing provider-neutral object
streams with revision conditions and byte verification. The older migration
transfer helper retains its own contract.
Do not invoke `dataMigration` as a backup shortcut: it changes active storage
bindings after a successful copy.

## Evidence still needed for complete recovery

Mounted filesystems still need provider-specific export or isolated snapshot
restore support before a tested recovery set can include them. A configured
Railway volume schedule alone cannot pass the restore-readiness gate. Durable
files in undeclared mounts or ephemeral application paths require an application
storage audit; they cannot be discovered from the desired spec alone.

A bucket on the same service/account is not an independent disaster copy.
That follow-up is tracked for HLS in
[issue #655](https://github.com/davejohnson/hls-property-care/issues/655).
Application health, migration compatibility, independent monitoring of the
scheduler and live provider acceptance remain separate evidence.

Normal contract checks must cover every named database, hosting and object
provider, including unsupported rows; implicit defaults and explicit exclusion;
retained mounts; unknown observations; stronger-policy preservation; isolated
checkpoint priority; and unchanged legacy deployment hashes. Provider API
fixtures validate the documented transport boundary. Passing them does not
establish a live daily backup or a working restore.
