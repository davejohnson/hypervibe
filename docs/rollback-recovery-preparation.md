# Preparing a recovery baseline

Before updating a managed deployment workflow, inspect the release that would
be needed if the next promotion fails. This operation is read-only and may
select the release currently running in the environment.

1. Use `hv_ci_status` for the exact managed definition, then its successful run
   and release artifact. Record the full source SHA and exact run/artifact IDs.
2. Ensure the reviewed project spec and provider bindings are already recorded
   and match the repository. Preview refuses to adopt edits or bootstrap a project
   or environment.
3. Call `hv_rollback` with `action: "preview"`, the project/environment,
   `toSha`, `sourceWorkflowRunId`, and `sourceArtifactId`. CLI callers use
   `hypervibe rollback --action preview` with the equivalent flags.
4. Read the returned blockers and unchecked boundaries. `evidence-compatible`
   means the artifact passed the current generated consumer's contract checks;
   it does not mean an image was pulled, production was restored, or a database
   backup was validated. `restoreVerified` remains false.

The preview also returns the [shared recovery assessment](recovery-contract.md).
Compatible release evidence can verify only `applicationArtifact`; missing
database, restoration, availability and migration-compatibility evidence remains
unknown. Its `ready` field does not authorize any mutation.

The source workflow SHA may differ from the application SHA when the original
workflow dispatched a selected commit. The preview pins the original workflow
and bindings to the workflow run's exact SHA, and the application spec to the
recorded application SHA. It returns hashes of those original bytes, never the
raw artifacts, configuration documents, or credentials.

V2 release records remain v2. They establish their recorded repository, SHA,
service names and immutable image reference, but omit provider scope/resource
identities and a program fingerprint. The preview compares historical repository
bindings and program settings with the current target, reports changes, and
always blocks v2 execution. It does not fill missing fields using current state.

## Restore application code by Git SHA

For an engine-managed app on Google Cloud, AWS or Azure, use
`hv_rollback action="preview" toSha=<full-sha>` and inspect its source run
and per-workload images. Executing the selected SHA restores each image on the
current cloud workload. The operation leaves databases, buckets and release
commands alone. Verify application compatibility with current data, including
any migrations the application itself runs at startup. A failed or uncertain
rollout stops subsequent workloads and reports the partial result.

The selector prefers successful local `hv_deploy` receipts for the whole app.
For branch releases it can read the original GitHub Actions receipt, verify the
producer against the committed workflow, spec and bindings, and match the
recorded workloads. A Google Cloud release workflow generated before image
receipts were added has no artifact to select. Existing AWS and Azure engine
CI receipts already contain the required digests. Rollback also checks the
original Cloud Run UID or the AWS or Azure workload creation time. For an
older GitHub receipt, the original resource at that exact cloud path can be
verified if the provider reports that it was created before the recorded
workflow attempt started. ECS scheduled work also requires the original
schedule to target the intended cluster and unversioned task family.
Older local receipts without an instance identifier cannot establish which
workload received the release. Current workflows request
14 days of artifact retention. A deleted artifact, missing image, different
workload or changed startup command can prevent restoration.

## Remaining legacy execution boundary

A usable v2 recovery path requires a separate reviewed consumer change:

- Preserve and re-read the exact source run, artifact ID and original content
  digest. Verify the successful producer workflow at its immutable revision;
  derive targets only from recognized original provider deployment steps and
  historical bindings, with no execution of downloaded workflow code.
- Corroborate each original scoped provider identity and the exact image digest
  through provider observations. Verify registry availability and pull authority.
  Ambiguous, missing or changed identities remain blocked.
- Show historical versus current runtime, service and migration contracts.
  A build-only difference needs an explicit reviewed compatibility decision;
  it must not be silently replaced with the current program fingerprint.
- Freeze the exact recovery target and compatibility decision into a reviewed
  operational plan and generated consumer contract. Re-observe source artifact,
  workflow, latest run and provider identities before dispatch. Keep default
  rollback selection and v4 validation unchanged for ordinary releases.
- Reuse the existing serialized deployment lock and immutable-image deployment
  path. Skip checkout, dependency installation, image build and push. Preserve
  migration compatibility and independently verify the final provider image and
  application health. Do not describe a preview as that final verification.

Database backup and restore validation is a separate prerequisite. A code
rollback does not restore database contents or reverse schema migrations.

## A single stateless AWS web service

A manual AWS ECS Express web release can retain a rollback target for the
exact image it built and served. Set `deploy.statelessRollback: true` only if
the application reads and writes no persistent business data, including
outside data stores. Declare a public `healthCheckPath`. The initial scope
is one public web service at its provider hostname. Environments with a
database, storage, queue, cache, volume, active migration contract or custom
domain cannot use this path.

Keep the successful deploy's `applyRunId`. After another successful release,
use `hv_rollback` with the project, environment, `toRunId` set to the earlier
apply run and `action: "preview"`. Preview inspects local evidence. Use
`action: "execute"` for the same target, with confirmation for a protected
environment. CLI callers can pass the same JSON to `hypervibe rollback`.
Historic runs without a provider-verified recovery receipt cannot be used.

The operation locks this environment, checks the original repository digests,
workload identity and creation time, hostname, current image, runtime settings
and startup command. AWS must show a completed rollout. Then Hypervibe restores
the digest, verifies the serving configuration and requires HTTP 2xx on the
original public readiness route. The retained engine image binding changes
after verification so the next infrastructure plan uses the restored image.
An enrolled environment records a newly built candidate separately until its
public readiness check succeeds. If AWS already put the previous image back,
the command checks the native service and original hostname and reports
`alreadyServing: true` without issuing another rollout.
A lost response leaves the outcome unknown; a new request rechecks the live
state before deciding whether the image already arrived. A change to the
declared or observed runtime contract blocks the restore. The image may carry
its own startup command; a changed explicit service command is outside this
scope.

Run `npm test -- src/application/__tests__/stateless-rollback.test.ts` to
rehearse the release and restore locally against recorded provider behavior.
A public AWS run still needs a disposable target. Azure and Google Cloud do not
implement this operation. A successful PostgreSQL backup, HTTP health check
or matching migration files does not establish that a historical app can read
the current data. Verifying database recovery needs separate evidence. Engine branch releases use a separate
workflow and cannot consume a manual apply run.
