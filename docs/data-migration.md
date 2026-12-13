# Environment data migration

Choose how the data will move before pausing the app. Application maintenance
pauses the app while you copy data yourself. Automated data migration copies
whole databases and buckets through a separate reviewed Hypervibe plan.

## Inspect a Railway PostgreSQL source

Use `hypervibe migrate --from production --to rehearsal --inspect-source` to review an inspection of the source PostgreSQL database. If the source environment already records its PostgreSQL major version in `database.version`, `hv_migrate` uses that recorded version for target sizing and copy tools without requiring SSH inspection (an explicit `--inspect-source` still runs the SSH check). The saved action identifies the Railway project, environment, database deployment, image digest, replica and volume. It requires an existing Railway connection with the absolute paths `sshIdentityFile` and `sshKnownHostsFile` for an already registered key and independently trusted host keys.

To add those paths to a verified Railway connection, put the two fields in a private JSON file. Include `sshProjectId`, the native Railway project UUID, to restrict use of the SSH identity to that project. Attaching just the SSH settings to an existing global or wildcard connection requires this field. It remains optional when replacing a connection’s full credentials, including the API token. Run `hypervibe connections --provider railway --scope <existing-scope> --credentials-ref file:/absolute/path/to/paths.json`. Use `--scope global` for a global connection. Hypervibe preserves the saved API credential, checks the local file ownership and permissions, and saves the paths. The approved inspection checks SSH access to the selected replica.

On another machine, register that machine’s public key with Railway and attach its local file paths to Hypervibe. You can transfer the public gateway key your team trusts over an authenticated channel. Each machine keeps its own private key. If the gateway presents a different key, SSH stops for a new trust decision. [Railway SSH keys](https://docs.railway.com/cli/ssh#manage-ssh-keys)

After approval, Hypervibe runs one fixed catalog query over the local PostgreSQL socket in that running replica. It reports the server version, number of user tables and estimated live rows. The database must use a supported PostgreSQL image, a single running replica and a private database URL matching the local database name and standard port. The check opens no ports and creates no services. A later Google Cloud migration to the same named destination can reuse the version for sizing while the reviewed source identity still matches. An explicit `--inspect-source` review asks for fresh statistics. The estimates describe the selected database at inspection time and supply no copy or cutover authority.

The destination name scopes the approval. It may refer to an AWS, Azure or Google Cloud environment, or one you have not created. Inspection leaves the destination untouched. For AWS Aurora sources, `hv_db_query` supports bounded catalog reads through the Data API when the environment has its application query credential. For private Azure PostgreSQL, `hv_inspect` can check server metadata. SQL inventory needs a private connector that Hypervibe does not yet provide.

Guided migration defaults new destinations to Google Cloud. It can import runtime settings into an existing AWS destination. Guided data transfers to AWS and guided migration to Azure are unavailable.

## Railway to Google Cloud

Prepare a separate Cloud Run environment and check the app on its temporary
hostname. A working target does not establish that the production data can move.
`hv_migrate` copies a Railway PostgreSQL database and Railway buckets into the
Google Cloud environment and checks the copy: every table's rows and content
checksum, every file's bytes. It was run live once, on 2026-11-26: a Railway
production environment (PostgreSQL 16, 12 tables, about 2,600 rows, and a
bucket of 221 files, 7.9 MB) was copied into an existing Google Cloud
environment and every table and file matched; the copy took about nine
minutes and the source kept serving. A first attempt that day failed at the
restore because the copy used PostgreSQL 18 tools against version 16 servers;
the tools now follow the two servers' versions. After that failure the
temporary secret, the job and the export file were all found removed.

A later production cutover completed the final copy and forwarded the live
hostname to Google Cloud. The owner confirmed a normal application write
after the switch. Refreshing a verified copy outside cutover, deliberately
interrupting a copy, migrating between different PostgreSQL majors, and
copying large datasets still need live evidence.

Review the maintenance window with `hv_migrate cutover=true`. After approval,
pass `cutover=true` and `confirmCutover=true`. Hypervibe verifies the Railway
workloads are paused, makes the final copy, and saves the result when the
database and files match. It then finishes the Google Cloud release and
forwards the hostname. If the release or traffic switch is still pending,
continue the same cutover. Hypervibe reuses the matched copy while the
same source pause and destination are in effect. If either changes, the
next preview describes the replacement copy for approval. The cutover uses the
destination's deployment settings. Each environment's staging promotion policy
applies to releases to that environment. The guided copy covers PostgreSQL and application
buckets. A Railway service with a mounted data volume needs its files moved
separately before cutover.

### Rehearse the copy without releasing the app

For an existing Google Cloud destination, `hv_migrate` with `copyOnly="preview"`
reviews the source database and application buckets. Both environments must
already be configured. The destination infrastructure must match the plan.
Keep destination writers quiet, including scheduled jobs and workers.

The copy replaces destination data and may incur transfer and storage charges.
Review the temporary access described below. After approval, use the returned
`confirmCopyOnly` value as `copyOnly` with the same project, source and
destination. The CLI equivalent is `hypervibe migrate --from SOURCE --to TARGET
--copy-only preview`, then replace `preview` with the approved value.
The command stops at `copied` after checking the data. It skips runtime settings,
code release and routing. A failed copy can leave partial data. Keep traffic on
the source and review a fresh replacement before retrying. Do the same for a
refresh. The full migration and cutover options can release code.

### Publishing the move's records

A move run from the app's checkout writes its progress to
`.hypervibe/bindings.json`, and a cutover writes the pause of the environment
being moved to `.hypervibe/spec.json`. `hv_migrate` continues with those two
unpublished changes and with no others: any other edit to the setup, and any
change to a workflow, must be merged first, as for every production change.
The steps a cutover runs itself (pausing the source, sending visitors to the
target) are not stopped by what the cutover has just written. Other commands
still ask for the files to be published. Commit and merge them when the move
is done or at any convenient pause; teammates do not see the move's progress
until then.

### Into a database on the app's shared database server

The Google Cloud environment's database may be one of several on the app's
[shared database server](opentofu-engine.md#one-database-server-per-app-opt-in-2026-11-23)
(`database.placement: "app"`). Implemented and covered by tests, including the
real export and restore scripts against local PostgreSQL servers; **not run
against Google Cloud or Railway yet**.

- `hv_migrate` proposes a new target with a database server of its own. To use
  the shared server, declare the target's database with `hv_spec` before its
  infrastructure is created: `"database": { "provider": "cloudsql",
  "placement": "app" }`, without `size`, `version` or `deletionProtection`.
  Changing a target that already has its own server starts a
  [move](opentofu-engine.md#moving-a-database-onto-the-shared-server-implemented-run-live-once-2026-11-26)
  instead, which must finish before data is copied.
- The copy job is told which database on the server is this environment's and
  which role owns it. It refuses, before clearing anything, a connection that
  opens any other database or acts as any other role. Clearing removes only
  what that role owns in that database, so another environment's database on
  the same server is not read, cleared or compared.
- Refused before anything is exported from Railway: a source that uses an
  extension (other than `plpgsql`), or has publications, subscriptions, event
  triggers or foreign data objects. The app's logins on the shared server
  cannot create them. Such an app needs a database server of its own.
- Refused before anything is copied: a source on a newer PostgreSQL version
  than the shared server (16), a target database that is still being made or
  moved, and a saved record made for a different environment.
- Still refused: a source database on the shared server, a source that is not
  a Railway database, and a database on another environment's server
  (`hostEnvironment`).
- The repeat copy (`refreshData=true`) and the cutover's final copy use the
  same job. A copy record saved by an earlier Hypervibe version is read as
  before.

Ongoing backups run independently of the move. When Railway has a daily policy,
a new Google Cloud target requests backups for its database and application
buckets. An existing target keeps its settings. Review
`database.automatedBackups` in its infrastructure plan and
`storage.<name>.automatedBackups` for each application bucket with
`hv_plan scope="backups"`. Check recovery points with `hv_status`.
Keep the Railway archive for its earlier recovery points.

The database is exported inside Railway by a temporary task and uploaded to the
Google Cloud project's bucket; a temporary Cloud Run job downloads it and
restores it. Files are copied by a temporary Cloud Run job that reads the Railway
bucket. Each job needs something private of the source: the signed link to the
export, or the Railway bucket's access keys. Hypervibe puts each in a temporary
secret in the Google Cloud project just before the job, gives the job a
reference to one exact version of it, and deletes it when the job ends. If
Hypervibe is interrupted, whatever `hv_migrate` is asked next removes what was
left before doing anything else. For ten minutes after an interruption it may
answer "try again in N minutes" instead: a job being created or started at that
moment has to be given time to appear or not. Secret Manager also deletes the
secret by itself an hour after the job's time limit.

The export file is a copy of the whole database. Hypervibe deletes it from the
bucket as soon as the restore job has ended, whether it succeeded, refused or
failed, and removes one left by an interrupted copy the next time `hv_migrate`
runs. A copy whose export file could not be deleted does not count. If the
bucket keeps deleted files for a recovery period (soft delete), the file stays
recoverable for that period.

While a job runs, the app in that Google Cloud project could read the temporary
secret, because the app's identity can read every secret of its project. This
was accepted on 2026-11-26: one owner holds both sides of a migration. The
approval for the copy says so. The separate copy account and restricted
container described below are not used by this copy.

Still missing: a fresh comparison (`verifyOnly`) of a private Railway database
is refused, so the proof of a Railway database copy is the check made by the
copy itself. A historical receipt only describes the
earlier copy. The application pause and forwarding flow below is a separate
capability. See [the GCP rehearsal](https://github.com/davejohnson/hypervibe/issues/254).

To prepare a job for one file bucket, use `hv_connections` with action
`prepare`, provider `cloudrun`, `migrationAccess="prepare-bucket-copy"`,
`migrationStorage` set to the declared storage name, the Railway
`migrationSourceEnvironment` and the destination `environment`. The saved review
shows the unscheduled job and the grants allowing its dedicated account to
read and add objects in that Google Cloud bucket. Approve the review in the
browser and resume the same request with its `gcpSetupPlanId`. Setup leaves
the job idle. If setup stops during its final check, resume the same approved
plan ID. Hypervibe can verify the existing job and both permissions against
the saved plan without repeating the cloud changes. The review keeps the
original attempt and shows when verification succeeded. `hv_migrate` does not use
this prepared job: it copies files with a temporary job of its own, as described
above. Whether to finish or remove this separate route is undecided
([#747](https://github.com/davejohnson/hypervibe/issues/747)).

For a prepared Railway source and Cloud Run destination, preview the copy
account and its empty global Secret Manager container with
`hv_connections` action `prepare`, provider `cloudrun`,
`migrationAccess="empty-transfer-slot"`, the project, the Railway
`migrationSourceEnvironment` and the destination `environment`. Review the
saved HTML plan. To create the listed resources, repeat that request with
`confirm=true` and the exact `gcpSetupPlanId`. The third action gives the
copy account Secret Accessor on that container. Hypervibe retains these
resources in the target's managed project setup.

Once the empty secret and copy account exist, preview the next change with the
same project, source and target and `migrationAccess="restrict-app-access"`.
Review its saved HTML and supply its own `gcpSetupPlanId` to approve it.
The plan narrows two project-level grants held by the app's runtime account.
It excludes the transfer secret and its versions from the secret reader grant.
It excludes objects under `migrations/<destination>/` in the build-source
bucket from the storage grant. Object names can still appear in bucket lists.

Hypervibe creates each conditional grant before removing its broad predecessor.
If one grant was fully replaced and the other is still broad, preview the
restrictions again and review the remaining change. An interruption within
one replacement needs separate recovery. If Google still lists both grants
for the same role, or OpenTofu still tracks the previous grant, the app may
retain broad access. Keep the transfer secret empty and pause the copy.
Request recovery of that grant through Hypervibe’s managed Google Cloud setup,
then preview the restrictions again.

Hypervibe checks the direct bindings and the identities of the
account, secret and bucket. A successful change to these two grants is only
one part of verifying access. Other grants, inherited permissions and anyone
holding a signed download URL can affect who can read an export. [Google IAM resource attributes](https://docs.cloud.google.com/iam/docs/conditions-resource-attributes) · [Cloud Storage signed URLs](https://docs.cloud.google.com/storage/docs/access-control/signed-urls)

To test those permissions, preview `migrationAccess="verify-copy-access"` with
the same project, Railway source and Cloud Run destination. Review its saved
HTML, then approve a single check with its exact `gcpSetupPlanId`. To reopen
the report later, use `hv_runs` action `report` with the saved `runId`, the
Hypervibe project and the Google Cloud `gcpProjectId`.

The check places random test data in one new version of the transfer secret
and one file under the destination's export prefix. One temporary Cloud Run
job reads that version as the copy account and downloads the exact file
generation through the short-lived link stored there. A second job uses the
app account to read the same version and file directly. Both app reads must
return permission denied. Google may charge for compute, requests and storage.

Hypervibe checks cleanup of the jobs, the test version and the exact file
generation. Google keeps metadata for the destroyed secret version. The
preview shows any bucket soft-delete period, during which the deleted test
file is recoverable. A failed or unfinished check leaves access unverified.
A passing check records the two accounts' access at that time. `hv_migrate`'s
copy does not use this restricted route.

To retest only the app account's direct access to an export file, preview
`migrationAccess="verify-export-file-access"` for the same project, source
and destination. Review the new HTML and confirm its exact `gcpSetupPlanId`.
Hypervibe writes disposable test data under the destination's export prefix
and reads it back to verify the contents. One temporary Cloud Run job then
tries to download that exact file generation as the app account. A successful
download shows the file is readable. If Google returns a non-JSON 403 for
the download, the job requests metadata for the same generation to check
why Google refused it. The check returns the HTTP statuses it observed.
Only a confirmed permission denial and verified cleanup establish
that the file check passed. Other errors leave the result unverified.
Hypervibe removes the job and test file.
Google may charge for the job, requests and storage, including any soft-delete
period shown in the preview. This result covers only the direct file read.

For a production rehearsal, include files with known contents and eligible
queued work. Check every referenced object, run one worker against the target,
then write a new record there and verify that a restored copy contains it.
Measure the interval from pausing source writers through reopening the original
hostname. A local restore duration does not measure this interval.

GCP copy verification reads the bytes of every selected file at both endpoints.
A refresh can transfer the full selected object set again and incur provider
transfer charges. Older file-count receipts need a fresh approved copy before
they can authorize release. Controllers sharing one Hypervibe state directory
serialize migration work per destination environment. A refresh can reconcile
a recorded, completed Cloud Run execution after an interruption. If its
ownership, completion, or cleanup is uncertain, the next copy remains blocked.
Independent installations do not share this local execution lock.

### Hold a destination worker before restoring queued work

`hv_migrate` refuses to replace an earlier copy (`refreshData`, or the final
copy of a cutover) while the target has a fixed-size worker that is not held on
Google Cloud or AWS. A running worker writes to the target database while the
new copy is restored and checked, so the check would fail, and in a cutover
that would happen with the source already paused. The refusal comes before
anything is paused or copied. Hold the worker as below, publish the change,
run the move, then resume the worker once visitors reach the target.

Let current jobs finish first. On Google Cloud and AWS, a fixed-size worker
can be held at zero with `services.<name>.workerPaused: true` in `hv_spec`.
Review the count change in the infrastructure plan and apply it. On Google
Cloud, use `hv_status` to verify the worker pool has zero configured
instances. On AWS, verify that the exact ECS worker has zero desired, running
and pending tasks. A pause request or missing observation leaves that check
open. Check separately that no job is in flight and that other writers,
including web services and scheduled jobs, are quiet. Set `workerPaused` to
`false` and approve the plan for one instance when processing should resume.

On-demand workers have independent wake-up mechanisms. If changing an
on-demand worker to fixed size, retire the wake-up mechanism and confirm its
outstanding executions have finished before relying on a fixed-worker pause.
Azure fixed workers run one Container Apps replica. Its managed engine
rejects the per-worker pause setting. Azure's zero minimum permits scaling
down, while changes to an image or scaling settings can provision a new
revision. [Azure worker pause follow-up](https://github.com/davejohnson/hypervibe/issues/791)

## Pause the app for a manual move

Use `maintenance.mode: "application"` when you want to copy a private database
or buckets yourself. Hypervibe first serves a Cloudflare maintenance page with
HTTP status 503, then suspends the declared scheduled jobs, background workers,
and web services. This pause does not open a database connection, change a
database write setting, or read, change, or copy bucket contents.

Add this fragment to the existing source environment through `hv_spec`, keeping
its current hosting, services, database, and storage settings:

```json
{
  "maintenance": { "enabled": true, "mode": "application" }
}
```

1. Let current jobs and uploads finish before requesting the pause. Hypervibe
   stops declared workloads; it cannot prove that an application job completed,
   an upload finished, or another client stopped writing to the database or
   buckets. Coordinate those writers separately.
2. Run a full `hv_plan` for the source, review its actions, and use `hv_apply`
   with the required confirmations. Continue only after Hypervibe verifies the
   maintenance page and suspended workloads. Unknown or incomplete results stop
   the move. Later full plans keep this app paused even if other settings drift;
   a plan limited to selected services cannot bypass the pause.
3. Prepare a separate target environment through its own `hv_spec` → `hv_plan`
   → `hv_apply` workflow. Do not change the source's hosting provider while it is
   paused. Copy the database and bucket data yourself, then verify the target
   app against those copies, including login, reads, writes, and uploads as
   relevant. An application pause does not authorize automated `dataMigration`.
4. Choose whether to return to the source or send visitors to the target using
   the steps below. Keep the source resources until the move is accepted.

Omitting `mode` keeps the existing **data maintenance** behavior, including the
PostgreSQL write fence. Always specify `"application"` for a pause that leaves
database access unchanged. Resume before changing an existing maintenance mode.

### Send visitors to the prepared target

After deploying and checking a separate environment named `next` with a public
`web` service, add this fragment to the paused **source** environment:

```json
{
  "domainTarget": { "environment": "next", "service": "web" },
  "maintenance": {
    "enabled": true,
    "mode": "application",
    "page": "off"
  }
}
```

Run a full source plan, review and apply the traffic change, then check the
existing public URL. Hypervibe verifies the target's provider-issued HTTPS URL
and keeps a Cloudflare Worker on the source hostname to forward requests there.
The source remains paused. The hostname and its existing DNS/custom-domain
ownership stay with the source; this operation does not transfer them to the
target. Keep Cloudflare proxying enabled, use a different target environment,
and do not assign the source hostname to the target or chain traffic targets.
Configure the target app for the original public URL and its trusted forwarding
settings. The Worker forwards requests to the native origin; it does not rewrite
absolute URLs generated by the app or cookie domains. Check login, redirects,
links, and uploads through the original public URL after switching.
If the result is uncertain, keep the same page and target settings and follow
Hypervibe's recovery step before requesting another traffic change. Its saved
route information is needed to verify what happened.

To show the 503 page again, set `maintenance.page: "active"`, leaving
`enabled: true`, `mode: "application"`, and `domainTarget` in place, then plan
and apply. This changes the existing route back to the page without restarting
the source. It does not stop the target or other clients from writing data.

### Transfer the forwarded hostname before retiring Railway

Once the paused Railway environment forwards its hostname to a healthy Cloud Run
web service, declare the existing Worker route on the target with `hv_spec`.
Use the real public hostname, the target web service name and the name of the
paused source environment. For example, the target environment can include

```json
{
  "edgeDomain": {
    "hostname": "example.com",
    "service": "web",
    "fromEnvironment": "production"
  }
}
```

Keep the source's reviewed forwarding and maintenance settings during the
transfer. Run `hv_plan env="next" scope="domain-handoff"` on the target and
review each saved plan before applying its exact actions. Repeat the target
plan after each apply. Hypervibe keeps the Worker serving requests and changes
the existing proxied CNAME in place to the provider-issued Cloud Run hostname.
It checks the Worker marker and the public application response before
releasing the exact Railway attachment. Once Railway confirms absence, any
managed Railway verification TXT records get their own removal review. A final
step moves the Worker and its private DNS state ownership to the target.
Cloudflare proxying remains enabled because Workers routes require a proxied DNS
record. [Cloudflare Workers routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)

The transfer supports an adopted Cloudflare CNAME in a source DNS state that
contains its traffic record and optional source-verification TXT records.
Other managed consumers sharing that state block the transfer. Unmanaged TXT
records stay in the zone. A target handoff plan showing `noop` verifies the
target's DNS ownership, Worker and public response independently of Railway.
`hv_status` shows the public URL alongside the native origin and checks whether
the Worker is serving. Service health checks use the retained public hostname.
You can then remove the source's domain, DNS, forwarding and maintenance intent
and review its infrastructure retirement separately. The handoff itself keeps
the source workloads paused and preserves its data. Local plan/apply tests cover
the transfer and recovery from a lost release acknowledgement. Live handoff
remains unverified. Target teardown is blocked while the target forwards the
hostname. Hypervibe also protects the local project, environment and service
records that hold the active route.

`hv_status` names the Cloudflare Worker that forwards the hostname. Its name
starts with `hv-maintenance-` for historical reasons, but it carries live
traffic: do not delete it in Cloudflare.

### Stop forwarding a moved hostname

To keep this hostname and serve it directly from Google, replace the target
`edgeDomain` with a native domain on the same service and DNS-only zone.
See [Move the forwarded hostname to native Google HTTPS](../skills/hypervibe/references/deployment-and-recovery.md#move-the-forwarded-hostname-to-native-google-https)
for certificate eligibility, the reviewed DNS change and rollback.

A hostname already transferred to direct Google HTTPS has a separate cleanup path. Run `hv_plan env="next" scope="domain-handoff" retireForwarder=true` to review removal of its old forwarding script. Hypervibe checks its source, active routes, callers, schedules, bindings and workers.dev endpoints. The plan preserves the direct DNS record. [Cloudflare Worker references](https://developers.cloudflare.com/api/resources/workers/subresources/beta/subresources/workers/methods/get/) · [Cloudflare Worker deletion](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/delete/)

To give the hostname up, for example before tearing the target down or
pointing the address somewhere else, remove `edgeDomain` from the target
environment with `hv_spec`. Then run `hv_plan env="next" scope="domain-handoff"`
on the target, review and apply the step, and run the same plan again for the
second step. Until both are applied, every other plan and the teardown of that
environment stay blocked and say so. Putting `edgeDomain` back before applying
the first step keeps forwarding as it was. There is no undo after that; finish
both steps and point the address where you want it.

1. **Remove the DNS record.** The DNS engine removes the one proxied CNAME
   Hypervibe manages for the hostname. The address stops working for visitors
   until you point it somewhere else.
2. **Remove the Worker and route.** Hypervibe checks that the route in
   Cloudflare is still the recorded one, removes the route and the Worker,
   confirms the route is gone, and only then forgets the hostname on both
   environments.

DNS goes first so that visitors never reach the app through a hostname it does
not answer to. Both steps are safe to repeat after a lost response or a partial
failure: an interrupted DNS change is recovered by the next plan, and a route
or Worker that Cloudflare confirms is already gone lets the second step finish.
If Cloudflare cannot be read or the route no longer matches the record, the
step stops, removes nothing and keeps the record. The old environment keeps its
marker of the move if it has started DNS records of its own since, because
that marker also keeps those records in a separate state. A missing or
unreadable local record blocks the release; rebuilding one by observation is
not implemented. Local plan/apply tests with fakes cover these paths. Stopping
forwarding has not been run against live Cloudflare.

**Working from another computer.** The record of a moved address is never
written to the committed bindings file, so that a file in the repository cannot
claim an address. When the destination is on Google Cloud with
`hosting.managementState: project`, Hypervibe also keeps the record, and the
DNS state behind it, in the project's own cloud storage next to the
infrastructure state. A record made before this existed is published the next
time that environment is planned, launched or applied (`hv_status` only reads
both copies and says how they compare); the
result says so. A teammate's computer with no record then uses the shared one,
and either computer can stop the forwarding. Stopping it clears the shared
copy. If a computer's copy and the shared copy differ, Hypervibe stops and asks
which to use; answer with `hv_plan scope="domain-handoff"` and
`sharedRecord="use-shared"` or `sharedRecord="keep-local"`. If the shared copy
cannot be read, plans for that environment stop until it can.

A DNS change that was interrupted must be finished on the computer that started
it. A destination that keeps its records on one computer
(`managementState: local`) works as before: only that computer can see or
change the record. The shared copy is covered by tests with a fake store. It
has not been read from or written to live Google Cloud Storage, and the DNS
state has not been used from the project store against live Cloudflare.

Before shutting down Railway, run `hv_migrate retirementStatus=true` with the project,
`from` and `to`. It reads the public route, source workload inventory and
recorded copy, then lists callback, write, shared-resource and billing checks
that still need evidence. A shutdown requires its own reviewed plan.

### Resume the source

With no `domainTarget` configured, set
`maintenance: { "enabled": false, "mode": "application" }`, or remove the
maintenance field, then plan and apply. Hypervibe restores the saved workload
settings before removing its maintenance route.

If traffic was switched to the target, remove `domainTarget` and `page` while
setting `enabled: false`, then review the source's full plan. Check the source
app after applying it. Restoring source traffic and workloads does not copy
target data back or roll back changes made since the move. Decide how to handle
those writes before returning visitors to the source.

## Automated whole-resource data migration

For an automated move, the target environment declares one reviewed, one-use
`dataMigration` id and the source whose whole database and/or named buckets
should replace its data. Both environments need data maintenance; application
maintenance is insufficient and blocks automated copying.

This example uses the retained Railway workflow for both environments and
declares every resource selected for copying. It is not an example of migration
to an OpenTofu-managed cloud environment. Those destinations have separate
capability and verification requirements; see the [common cloud journey](development/user-journey.md).

```json
{
  "version": 1,
  "project": "portable-move",
  "environments": {
    "staging": {
      "hosting": { "provider": "railway" },
      "domain": "staging.example.com",
      "services": { "web": {}, "worker": { "workloadKind": "worker" } },
      "database": { "provider": "railway", "engine": "postgres" },
      "storage": {
        "documents": { "provider": "railway", "type": "bucket", "region": "sjc", "injectInto": ["web"] }
      },
      "maintenance": { "enabled": true }
    },
    "production": {
      "hosting": { "provider": "railway" },
      "domain": "example.com",
      "services": { "web": {}, "worker": { "workloadKind": "worker" } },
      "database": { "provider": "railway", "engine": "postgres" },
      "storage": {
        "documents": { "provider": "railway", "type": "bucket", "region": "iad", "injectInto": ["web"] }
      },
      "maintenance": { "enabled": true },
      "dataMigration": {
        "id": "initial-production-launch",
        "fromEnvironment": "staging",
        "include": { "database": true, "storage": ["documents"] }
      }
    }
  }
}
```

V1 deliberately copies whole resources. It does not merge rows, reconcile
application records, or infer that a provider change means data should move.
Use a new id for a new migration event.

### Automated migration workflow

1. Deploy and verify the exact application SHA intended for production while
   it still uses the existing production data bindings.
2. Declare `maintenance.enabled: true` on both source and target. Plan and apply
   each environment until `hv_status` reports `maintenance.state: active` and
   `stage: verified`. Hypervibe must prove the Cloudflare 503 marker, suspend
   every cron/worker/web workload, and enable the PostgreSQL write fence. Do not
   copy data based on a manually displayed maintenance page or an application
   flag.
3. Run `hv_plan` for the target. A pending migration produces an isolated,
   confirmation-required plan; ordinary service, DNS, CI, and datastore actions
   are excluded from this apply.
4. Review and explicitly confirm the database and storage copy action ids, then
   apply the plan. Hypervibe creates fresh unreachable targets, streams data,
   verifies database table counts/extensions and storage key/size manifests,
   and only then records the new bindings.
5. Keep both environments in desired maintenance and run `hv_plan` again. This
   plan rewires services and deploys the exact desired SHA while the public edge
   and database write fence remain active. Apply it and verify provider health
   and the migration receipt.
6. Set `maintenance.enabled: false` on production and apply the reviewed exit.
   Hypervibe removes the database fence, restores exact pre-maintenance workload
   settings, and removes only its bound Cloudflare route after fresh verification.
   Keep staging in maintenance until production is accepted or rollback is no
   longer required.
7. Run `hv_plan` once more after cutover convergence. Hypervibe can now offer
   separate confirmation-required deletion actions for any previous production
   database or bucket retained as a rollback target.
8. Remove `dataMigration` after the receipt and retained-target lifecycle are
   complete. The receipt remains in Hypervibe state.

Failed copies never replace active bindings. Hypervibe attempts to destroy a
failed fresh target; if provider cleanup fails, it retains the exact candidate
identity and blocks another candidate until cleanup succeeds.

Migration rejects identical environments and environments bound to the same
native database instance. Before replacing data, both PostgreSQL connections
must report different database identities, regardless of their URLs or login
roles. An unavailable identity query blocks the copy. Replicas or clones that
share a cluster identifier and database name also block conservatively.

If a candidate aliases an active database, or its connected identity cannot be
verified, Hypervibe preserves it and blocks automatic cleanup and retry. Review
its bindings through the supported workflow; it must not be deleted as a failed
fresh target. These checks apply to the shared transfer path and the GCP copy
worker, including private Railway exports. They do not add unavailable provider
migration destinations.

## Maintenance provider support

The edge and database controls are portable: Cloudflare uses the connected API
token already used for DNS, with `Zone > Workers Routes > Edit` and
`Account > Workers Scripts > Edit` added to that token; PostgreSQL uses the
operation-scoped database access already owned by the database adapter. No
second Cloudflare key or provider-specific maintenance credential is required.
Workload suspension is currently:

| Hosting provider | Maintenance behavior |
| --- | --- |
| Railway | Removes the exact active deployment, preserves replicas/sleep/cron settings, and redeploys it on exit. This does not prove application jobs or uploads finished gracefully. |
| GCP Cloud Run | Supports the fixed-worker setting above. Whole-app workload maintenance is unavailable on the managed engine. |
| AWS ECS | Supports the fixed-worker setting above. Whole-app workload maintenance is unavailable on the managed engine. |
| Azure Container Apps | Whole-app workload maintenance and individual fixed-worker pause are unavailable on the managed engine. |

This matrix is deliberate. A provider is not marked supported until Hypervibe
can stop background work and direct origins, retain exact restoration state,
and verify both directions using its ordinary connection credentials.

Provider stop/scaling operations do not prove that in-flight HTTP requests,
uploads, or persistent-worker jobs completed. Finish that work before pausing.
The behavior above describes Hypervibe's implemented lifecycle; offline tests
alone do not establish live compatibility for a particular app or provider
account. Verify each transition through the current provider observations and
check the app after resuming or switching traffic.

## Provider portability

PostgreSQL transfer uses `pg_dump`/`pg_restore` against bounded provider access.
Provider adapters only provision resources and expose operation-scoped access,
so Railway, RDS, Cloud SQL, Azure Database for PostgreSQL, and
other PostgreSQL providers use the same transfer engine. Installed PostgreSQL
client tools must be compatible with the source server version.

Object transfer uses a provider-neutral streaming port. Railway and Amazon S3
use the built-in S3 stream; Google Cloud Storage and Azure Blob Storage expose
their native list/get/put streams through the same contract. A migration can
therefore copy among `railway`, `s3`, `gcs`, and `azureblob` without changing
the orchestration. A storage provider name is valid only when Hypervibe has a
registered adapter for it; unsupported providers block rather than silently
falling back.

## Read replicas

Read replicas are not the portable migration mechanism. A provider-native
replica is usually constrained by provider, account, region, engine version,
network topology, or proprietary control-plane rules. It is excellent for read
scaling and resilience after production is live, and a same-provider replica may
serve as an operational source for a later snapshot.

Cross-provider near-zero-downtime moves require a separate logical-replication
lifecycle: connectivity, publications/subscriptions, DDL coordination, sequence
reconciliation, lag observation, and a final write freeze. That is materially
more complex than this snapshot baseline and should be added only when measured
downtime requirements justify it.
