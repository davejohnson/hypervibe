# Rewriting the Hypervibe core in Go

Implementation plan. TypeScript still ships. A separate Go candidate exercises
the first read-only cases of the [agent handoff contract](../connection-form-links.md#agent-handoff-contract).

The goal is to catch mistakes an agent can make when changing Hypervibe
before they reach an app. A user asking to inspect one account should never
get a broader read because an option was misspelled. A teammate changing a
provider should be able to see exactly which commands and approvals it affects.

## How to judge the rewrite

For each Go change, name a plausible mistake and the check that would catch it.
Prefer a compiler error. When the rule concerns behavior, reproduce the mistake
in a disposable build and show that a test fails for the intended reason.
Compare the same change in both implementations. Record any mistake that gets
through, the affected users and the regression test that now prevents it.

Check mistakes that span different boundaries.

| Mistake | Protection | Evidence |
| --- | --- | --- |
| A misspelled selector becomes an unscoped read | Decode strictly before choosing the operation | CLI and MCP reject the typo and tell the agent to stop |
| A correction changes account or adds approval | Construct a retry from the permitted read fields only | CLI and MCP return the exact scoped call without approval. Following it once stops at missing access |
| An unknown observation becomes permission to create | Require positive evidence of absence before admitting a create action | Replay a timeout beside a confirmed absence and count planned actions and writes |
| A proposed disk unlocks its attachment | Only a verified prerequisite can satisfy a dependency | Compare the exact lookups and actions before and after the disk is bound |
| An unchanged action ID carries approval to a different change | Compare the complete plan and the exact confirmations | Change the billing flag or a prerequisite while keeping the attachment ID |
| An agent reuses a browser approval after the plan changed | Check the native plan digest, owner, age and attempt history | Edit a warning outside the action list, swap profiles and try the same approval after a stop |
| Two clients start the same approved work | Reserve one attempt in the shared runs table and check ownership at completion | Race separate connections and replay late results |
| A worker stops after making part of a change | Save intent before releasing a step and commit the last result with the run status | Exit a worker at three points and retry the same plan from both runtimes |
| An agent treats a returned disk ID as success | Save the ID and read the exact attachment before advancing | Remove the verification read and the wrong-service test catches a second write |
| Recovery trusts a completed component that has since changed | Match the saved bindings and read each reviewed identity before continuing | Skip the fresh read and the changed-disk test catches a lookup of the next component |
| A fresh checkout hides an interrupted create or downgrades a binding | Check the committed export and preserve newer local evidence | Replay an older export over a bound network and an attachment awaiting verification |
| A retry overwrites an edit to the bindings file | Check the bytes displaced by the atomic exchange | Disable that check and the concurrent edit test loses the user's save |
| The executor sends a create before its intent reaches the checkout | Verify both stores before dispatch | Skip the intent export in a disposable build and the failed-export test catches the driver call |
| A worker verifies the network before exporting its ID | Kill the worker as verification starts and inspect both stores | Skip the ID export and the crash test finds a pending marker |
| A partial engine receipt looks successful | Match every action to its own saved segment and resource addresses | Omit a result or replace it with another success and both readers refuse to report success |
| An old approval repeats a teammate's write | Compare the reviewed commit with the published head after saving intent | Skip the publication check and a stale clone dispatches a second create |
| Two agents claim the same disk | Match the provider receipt to the account, native target and apply run | Disable that comparison and a replay gives both checkouts a success receipt |
| An unknown scaling block hides a potential charge | Treat an unknown parent as a change to its cost settings | Ignore the parent in a disposable build and the Cloud Run comparison catches a missing charge flag and approval |
| An agent overlooks the minimum or maximum service size on another cloud | Check cost and confirmation against the shipping planner | Skipping the cost check for three-step paths in a disposable build fails both resize cases on AWS and Azure |
| A CPU or memory change loses its cost approval | Compare each limit separately and resize several limits at once | Ignoring CPU and memory in a disposable Go build fails both individual changes on all three clouds |
| A saved plan keeps a reviewed address but changes the operation | Compare each operation with the inspected plan, including changes without a separate confirmation | Remove the operation comparison in a disposable build and a browser-approved delete passes for a recorded port update |
| An agent pairs an approval with a binary plan from another Google project | Check native project, location and service names in the plan against the resolved target | Trust the project from the plan in a disposable build and the real plan passes for a different project with identical resource addresses |

The first two cases run against both the packaged runtime and the Go candidate.
The remaining cases compare service planning, volume planning, approvals,
reservations and recovery.
Reassess the design if the same mistakes still pass, or preventing one
requires editing both interfaces.

## Shape of the Go core

- Use a separate Go module in this repository. One executable serves the CLI
  and stdio MCP. Keep the [interface boundary](../../ARCHITECTURE.md#interface-boundary).
  Register each command once with its input, access, handler and result.
  Reject duplicate registrations and missing access declarations at startup.
- Decode external inputs once, reject unknown fields and trailing values,
  and distinguish omitted fields from explicit clears. Use typed inputs for
  each operation. An uninitialized decision must block execution.
- Keep policy in small Go packages under `internal`. Use unexported fields and
  checked constructors for decisions such as an approved plan. A raw request
  cannot be passed to the executor. Check freshness, scope and lock ownership
  again at the write. Test the zero value, stale review and lost ownership.
- When the order of events matters, name the states and keep the transitions
  in one place. State what must survive a retry, crash or late result. For
  tricky rules, use a small Lean model and check its transitions against Go.
  Keep ordinary reads and writes direct.
- Keep provider behavior behind registered capabilities. The plugin extraction
  owns which integrations ship separately, including SendGrid. Consume the
  registered catalog and test its contents for a given installation. Avoid
  copying optional integrations into Go or freezing their count in tests.
  A missing required extension must block the affected plan.
- Railway is outside the Go rewrite. Keep Railway account checks and provider
  operations in TypeScript. Preserve existing apps and data when switching
  callers to Go.

## Run the read-only candidate

From the repository root, use Go 1.27 or later. The module uses Go's strict
JSON decoder and the official MCP SDK. The executable needs no Node runtime.

```sh
go -C go vet ./...
go -C go test -race ./...
go -C go build -o ../.build/hypervibe ./cmd/hypervibe
.build/hypervibe --help
HYPERVIBE_DATA_DIR="$(mktemp -d)" .build/hypervibe inspect --json
```

Use `inspect --input - --json` with one JSON object on stdin. The equivalent
MCP tool is `hv_inspect` over `hypervibe mcp`. An empty object lists Cloud Run,
AWS and Azure with each saved connection's scope and status. A saved
`verified` status describes a past check. It cannot establish current access.

On every request the candidate checks `HYPERVIBE_DATA_DIR` or the default
`~/.hypervibe`. In a missing or empty directory, supply `provider` and optionally
`scope` and `resource: "connection"` to exercise the missing-access handoff.
Scope accepts a Google project ID, AWS account ID or Azure subscription ID.
With existing files, a provider check stops without opening them or requesting
new credentials. Only discovery reads saved connection statuses.
Keep installations and agent registrations on TypeScript for
live checks, plugins, sign-in, planning and writes.

### Reading saved connections

The Go reader copies the database and any write-ahead log into memory. It
checks the writer's published commit boundary before opening the copy with
SQLite. A damaged commit can otherwise yield a valid older status. The reader
never opens the original files through SQLite, runs migrations or decrypts
credentials. Its connection query selects only scope and status.

The reader checks migration names from 3 through 19, including the
[known variants of 11 and 12](../local-state-migrations.md), and checks
the relevant table definitions. A database created by v0.1.13 can have the
same migration numbers as v0.1.14 but an older default platform column.
Go refuses that older definition even after a TypeScript upgrade. It stops on
unsupported history, a changing snapshot, incomplete files, configured
plugins, unsafe scopes or conflicting statuses. The candidate limits a
database and log together to 128 MiB and each provider to 1,000 rows. Exceeding
either limit stops discovery without presenting a partial list.

### Reading a checkout

Run the Go candidate from the app's Git checkout or a directory under it.
Supply the exact project name. Starting in the Hypervibe source tree, use
the built executable to inspect a checkout named `demo` like this

```sh
candidate="$PWD/.build/hypervibe"
cd /path/to/demo
printf '%s\n' '{"project":"demo"}' | "$candidate" spec --input - --json
```

The candidate's MCP tool `hv_spec` accepts the same input. Both read
`.hypervibe/spec.json` and the optional `.hypervibe/bindings.json` from the
nearest checkout. The candidate respects `HYPERVIBE_DISABLE_REPO_SPEC` and
never falls back to local project records or initializes a project.

`data.repositorySummary` shows the declared hosting provider, service names
and workload kinds. It distinguishes a missing bindings file, a saved entry
for an environment and a recorded service ID. A renamed environment displays
its public name while bindings still match the stable key. Saved IDs and
private settings stay out of the response. A saved entry cannot establish
ownership or current deployment status.

The reader accepts version 1 files up to 1 MiB each. It checks the bindings
minimum reader version against 0.1.55 and stops on project mismatches,
ambiguous names or conflicting providers. It validates the fields used in the
summary and leaves unrelated settings and plugin configuration uninterpreted.
Use the installed TypeScript runtime for a complete editable spec, full
validation, plugin checks, adoption and changes.

### Reading deployment receipts

Use `runs --input - --json` or `hv_runs` with the exact project name,
stable environment key and one lowercase version 4 UUID. A run ID selects
one local apply or deploy attempt even after a retry.

```json
{"action":"get","project":"demo","env":"prod","runId":"aaaaaaaa-bbbb-4ccc-8ddd-000000000001"}
```

Keep `runs` and `hv_runs` on TypeScript. Its `get` action also accepts a run ID
alone and can return saved plans. Go requires both project and environment,
summarizes receipts without provider details and tells the agent to stop
after a failed attempt. Matching status alone does not establish equivalent
behavior.

A successful read sets `ok` to true even when the operation failed. With
`get`, read `data.run.status` for the saved outcome and `data.run.receipts`
for the history. Use `"action":"progress"` with the same three selectors for
one snapshot. It returns `data.status`, `data.receiptCount` and, when present,
`data.lastStep`. The last step can succeed while the run fails. Both actions
check the full history before returning an outcome.

If you only have a saved plan ID, use it in place of the run ID for progress.
This example waits up to 25 seconds for a change.

```json
{"action":"progress","project":"demo","env":"prod","planId":"aaaaaaaa-bbbb-4ccc-8ddd-000000000002","waitSeconds":25}
```

| Local evidence | What the reader follows |
| --- | --- |
| Plan without an apply | Return when an attempt appears. If none appears, `no_apply_recorded` means the outcome is unknown. Check the original command before retrying. |
| Plan with attempts | Choose the most recently inserted apply for that plan in the same project and environment. |
| Active attempt | Stay on its run ID. Return when the status or receipt count changes, the attempt ends or the wait expires. A quiet interval gives no reason to restart. |
| Attempt disappears or moves out of scope | Stop. Never switch to another attempt during a wait. |

Use the active result's `data.suggestedCall` to keep watching that run across
requests. It includes the project, environment key, run ID, a 25-second wait
and `afterReceipt`. This count makes the next read return immediately if a
receipt arrived between calls. A fresh plan lookup can select a newer retry.
Only progress accepts `waitSeconds` (0 to 45, default 0), and `afterReceipt`
requires a run ID. Each read releases the snapshot before waiting.

The reader checks that the environment belongs to the project and each
selected record belongs to both. Missing and out-of-scope records return
the same error.

Receipts preserve append order, status and time. The same step always has the
same number within an attempt. Step names, results, plans and raw errors stay
private. A success for one step cannot resolve another step's pending receipt.
For a successful run, receipt times must fall inside the attempt. Native
release checkpoints must agree on the commit, target and acknowledged
deployment. For a successful apply, Go and TypeScript compare the receipts
with the saved plan in the same project and environment. Every engine action
needs one success receipt with its own action ID, segment ID and exactly its
planned resource addresses, all successful. Two actions can share a segment.
One cannot supply the other's results. No-op actions need no engine receipt.
Retiring an imported plan's approval leaves its completed history readable.
An inconsistent apply stops a direct read. TypeScript lists show that run as
`unknown` and keep the other entries visible. The Go reader also stops on a
receipt array over 1 MiB or 4,096 entries.

Only the saved run can establish local success. A pending run with a completion
time has ended with an unknown outcome. An apply marked interrupted remains
failed, with `interrupted` set to true. Only active progress suggests waiting.
Other non-success results tell the agent to stop and report. The candidate
cannot verify cloud outcomes, mark a run interrupted or restart an operation.

The [step state machine](../../go/internal/state/runs.go) starts settled.
A pending receipt needs a success for that same step. Skipping leaves the
state alone. Failure and blocking are final for that step in this attempt.
Only a saved success with every step settled can pass the success check.

The [Lean model](../../go/internal/state/receipts.lean) proves that rejection
survives any later events and that other steps cannot resolve a pending step.
It also proves that accepting one action requires exactly its planned
successes in any order. The [comparison test](../../go/internal/state/runs_lean_test.go)
checks the 15 Go transitions and 108 resource outcome cases against it. The
[CLI and MCP tests](../../test/runtime/runs.mjs) cover SQLite reads, scope
and redaction. Lean is optional and runs separately from CI. With Lean
4.37.1 on the path, run

```sh
go -C go test -count=1 -tags=lean ./internal/state -run TestReceiptTransitionsMatchLean
```

### Checking encrypted credentials

Only the [compatibility test](../../go/internal/state/credentials_integration_test.go)
selects encrypted connection and sign-in records. The Go CLI and MCP server
still read connection metadata only. Neither command opens the local key.

The [TypeScript fixture](../../test/runtime/credentials.mjs) uses the shipping
secret store and repositories in a temporary home with freshly generated
synthetic data. It runs once with a private key file and once with an injected
key. Go reads a SQLite snapshot and compares the authenticated JSON with the
original input. A fresh TypeScript process then reopens the unchanged database
and checks both the original records and new copies sealed in memory by the Go
test. The test also checks that another operator's key cannot open the records.

The reader accepts the existing SecretBox format and bounds each base64
record at 1 MiB. A nonblank override takes precedence. Missing, malformed or
unsafe keys stop the read. Go never generates a replacement key or changes
permissions. This checks file and message compatibility only. It does not
test live credentials, select an account, renew sessions or migrate a store.

### Comparing service plans

The same offline examples cover AWS ECS Express Mode, Azure Container Apps
and GCP Cloud Run. An unchanged service has no operations. Changing CPU,
memory or either replica limit requires one cost confirmation per service,
even when several limits change together. Go checks the service name against
the engine address and requires all four cost fields for active services.
A Cloud Run service and its public access rule must share the same approval ID.

Deleting a managed service requires explicit confirmation for that service
ID. Go checks the service key against the mapped address and keeps the
engine's deletion order, including removal of a public Cloud Run grant.
An unmanaged delete adds a blocker and no operation, even alongside a managed
delete. The AWS and Azure examples also pass synthetic prior declarations
through the TypeScript project-state reader. A matching stored ID in a
different account or subscription stays blocked.

Creating a service requires confirmation for its cost. Both replacement
orders produce one billable replacement that requires explicit confirmation,
even when the only difference is capacity or no fields changed. A replacement
that changes AWS networking or Azure public access also needs the matching
access review. Creating a public Azure service needs that review too.
An internal Azure service still needs cost confirmation.

Adopting an existing service always requires confirmation, even when the
live settings stay the same. The action is an update with an explicit
import operation. A simultaneous resize also records the live update and
its cost. An unmapped import blocks the plan. The shared TypeScript parser
rejects imports without a usable ID and imports combined with creation,
deletion or replacement at the same address, including on saved-plan replay.
The native import ID stays in the engine. If the entire proposed service
is unknown, Go refuses to preview the adoption because it cannot check
access settings. The TypeScript planner can still report a billable update
for that input.

The synthetic resize examples use the shipping TypeScript parser and all
three configuration builders. Each example supplies only the observed
addresses. Go rejects missing mapped addresses and mappings for another
provider. Changing an existing environment variable's value alone needs no
cost confirmation. A simultaneous resize still needs one, and adoption still
requires approval. AWS and Azure in-place updates must identify the exact
value, CPU, memory or replica fields. Unknown parent blocks, other changes
and unknown Azure ingress stop the preview. Go receives mappings
after the TypeScript ownership checks. It cannot independently establish
native ownership or approve saved AWS or Azure plans.

The [pinned engine test](../../src/adapters/engine/opentofu/__tests__/cloud-run-scaling-plan.test.ts)
runs OpenTofu 1.13.9 and the Google provider 8.9.0 against synthetic Cloud Run
responses on localhost. It records the accepted plan after the engine has
checked whether a revision minimum needs resetting. The
[recording](../../src/adapters/engine/opentofu/__tests__/fixtures/cloud-run-plan.json)
contains parsed changes, attribute paths, public access labels and resource
mappings. Raw plan values, credentials and configuration files stay out.

The [Go preview](../../go/internal/planner/serviceplan/plan.go) and
[TypeScript comparison](../../test/runtime/service-plan.mjs) independently
group those changes into service actions. They compare independent actions
by exact ID and preserve the order of operations within an action. They also
compare changed fields, access labels, cost flags, required confirmations,
blockers and unmanaged deletions. The preview has no CLI, MCP or apply entry
point.

| Recorded observation | Expected decision |
| --- | --- |
| Default scaling or an unchanged maximum | No engine operation |
| New minimum, new maximum or reset minimum | Update with a potential charge and explicit confirmation |
| Port change alone | Update without a scaling charge |
| Public invoker added to an unchanged service | Confirm the public grant. Only the IAM address may change |

Separate synthetic cases exercise unknown costs, sensitive fields, adoption,
replacement and unmanaged changes. The [Go tests](../../go/internal/planner/serviceplan/plan_test.go)
also check the decisions independently and reject incomplete evidence or
unrecognized access labels.
This checks translation after the TypeScript engine parser has removed
values. It does not verify live cloud access, apply behavior or pricing.

### Checking a saved Cloud Run approval

The [read-only check](../../go/internal/state/cloud_run_approval.go) covers
one local OpenTofu environment with bound Cloud Run services and public
invokers. It reads the successful plan run and its unused browser approval
from one profile. The run ID identifies the review. A separate engine plan ID
identifies the private files. The project, environment, current spec revision,
native service IDs and observed generations must still agree.

The [comparison](../../go/internal/planner/serviceplan/cloud_run_review.go) needs an
independently rebuilt configuration. The native digest covers generated files
but omits the resource mappings that assign costs to services. Go compares
both, checks the saved plan bytes and version pins, then asks a trusted
inspector to read those bytes. Every action must agree with the preview,
including unchanged services, ordered operations, access changes, cost flags
and the exact confirmations. The reader checks again for file, binding, run
or approval changes during inspection.

The [approval fixture](../../test/runtime/cloud-run-approval.mjs) uses the
shipping configuration builder, recorder and browser approval code. Most
[integration tests](../../go/internal/state/cloud_run_approval_integration_test.go)
use synthetic service generations and the value-free recording. The
[native test](../../go/internal/state/cloud_run_native_integration_test.go)
uses a disposable key and the shipping encryption settings to save the
pinned engine's binary plan. It removes the planning workspace and initializes
a fresh directory with the pinned provider. After the planning process exits,
Go inspects the encrypted plan without the old workspace or its state file.
The approval check still needs the saved configuration and the key. It checks
the original approval, a different operation, a different target project and
the wrong key.

### Inspecting the private binary plan

The [Go adapter](../../go/internal/opentofu/inspect.go) runs on Linux and
macOS. It needs the existing installer and a private, initialized provider
workspace. The trusted caller must also supply the local state passphrase.
The adapter checks the selected versions and runs `tofu show -json` on a
private copy of the verified bytes. Only the inspection command receives the
encryption settings. It gets an isolated home and temporary directory.
Inspection allows 30 seconds in total and 8 MiB of output per command. The adapter
removes its temporary copy on success or failure.

The [parser](../../go/internal/opentofu/cloud_run.go) accepts pinned plan
format 1.2 for bound Cloud Run services and their public invokers. It
checks the project, region, service names and any concrete service IDs on
both sides of each change. A public grant must give everyone only the
unconditional invoker role. The planner receives paths, operation names and
fixed access labels.
State moves, imports, mixed providers, project-backed state and incomplete
evidence stop inspection. The check has no CLI, MCP or apply entry point.
The binary test uses localhost responses and synthetic identities. It
establishes no live cloud access.

### Planning a retained service volume

The [Go planner](../../go/internal/planner/volume.go) handles one desired mount
on an existing service. It accepts a provider lookup function with no write
capability. There is no CLI or MCP entry point for supplying observations.

Only an explicitly unbound mount and confirmed absence in the exact scope
can propose a billable create. A failed lookup, changed identity or unresolved
write blocks the proposal. An acknowledged disk can be finalized locally
after verification. A verified bound disk needs no change.

The [replays](../../go/internal/planner/volume_test.go) check the expected
decisions in Go. The integration command below sends the same synthetic
inputs to the [TypeScript comparison](../../test/runtime/volume-plan.mjs).
It checks scoped reads, blockers, action identity, cost and confirmation
flags, and counts provider writes. An unverified, blocked TypeScript proposal
corresponds to a Go blocker with no action.

### Ordering volume components

For a [staged mount](../service-volumes.md), the [Go planner](../../go/internal/planner/components.go)
checks the complete dependency graph and each retained identity before the
first lookup. It reads a dependent only when every prerequisite is already
verified in this plan. A proposed change or local finalization requires a
new plan. A ready shared prerequisite can satisfy a dependency without
giving the app ownership.

The [component cases](../../go/internal/planner/components_test.go) compare
lookup order and action IDs, including their dependency lists. They exercise
an attachment that needs both storage and networking, plus permissions that
depend on attachment. Invalid graphs permit no reads. A failed lookup leaves
independent work visible. Cancellation discards the whole result.

These checks start from a resolved provider, project, environment, service
and mount. They do not cover extra provider placement coordinates, multiple
services, live disks, deployment ordering or apply.

### Checking approval for a volume plan

The [Go approval check](../../go/internal/planner/approval.go) takes a fresh
planner result, the current scope and a trusted reader of the owner's saved
review. The plan keeps its ordered decisions private. Changing a display copy
cannot drop a blocker or remove a dependency from review.

The plan ID, local project, environment, account, spec revision and state
revision must match. The check compares every step, including verified
prerequisites, provider identities, cost descriptions and billing flags.
It accepts the exact set of confirmed changes in any order. Extra, duplicate
or missing confirmations return no work. A no-op needs no approval lookup.
Only the original approved changes can be returned.

The [planner cases](../../go/internal/planner/approval_test.go) use an
in-memory reader. The [comparison](../../test/runtime/volume-plan.mjs)
checks synthetic approvals with the
[TypeScript review store](../../src/adapters/storage/review-authorization.ts).

### Reading browser approvals

The [Go reader](../../go/internal/state/volume_approval.go) takes one
private snapshot of the saved plan and the local review journal. It checks
the project and environment, the current revision, the 24-hour review
period and the browser's digest of the complete native plan. The journal
must identify the owning project. A display report alone cannot grant
approval. Any previous attempt retires browser consent, including a stop
before the first step.

The [decoder](../../go/internal/planner/saved_review.go) supports one
mount with an explicit account ID. It accepts a create, local finalization
of an acknowledged disk or a set of staged component changes. Every
dependency must point to a preceding verified component with a retained
ID. A shared prerequisite whose ID is missing from the saved review
cannot authorize execution.
Redacted confirmation IDs, missing account evidence, unrepresented
prerequisites and unknown fields stop the read. The accepted JSON has
fixed keys that sort identically in both runtimes. Extend the digest
comparison tests before accepting more fields.

The [integration cases](../../go/internal/state/volume_approval_integration_test.go)
use the [browser catalog](../../src/adapters/storage/local-review-catalog.ts)
to approve disposable plans. Go checks consent again at reservation and
before releasing each action. The writer reads the plan through its SQLite
transaction and copies only the separate journal. The test provider supplies
an account ID. TypeScript still handles installed clients and provider writes.

### Reserving an apply attempt

The [Go reservation](../../go/internal/state/apply.go) takes an approved
volume plan and a SQLite writer supplied only by tests. Inside one immediate
transaction it checks the exact saved plan bytes, scope, current spec revision
and existing attempts, then verifies the stored owner before returning a claim.
The CLI and MCP server still open no writable database. Keep raw snapshot
reads in a separate process from an open SQLite writer. Closing a raw file
can release the writer's POSIX locks. A future combined runtime must read
through its SQLite connection while it owns a writer.

The [race tests](../../go/internal/state/apply_integration_test.go) use
[temporary databases created by TypeScript](../../test/runtime/apply-reservation.mjs).
They cover competing requests, cancellation, lost ownership, extra environment
locks and retries from either runtime.

### Recording steps and recovering interrupted applies

The [Go step writer](../../go/internal/state/apply_receipts.go) checks the
saved plan again and commits a pending receipt before returning each approved
change in order. Only that step can record its result. Each write checks the
original owner and the exact receipt history. A success releases the next
change or completes the attempt in the same transaction.

A stop before starting work or a confirmed failure with no effects allows
another attempt with fresh consent. If an earlier change succeeded,
stopping or failing leaves the Go run pending. TypeScript can record that
same history as failed or blocked. Both runtimes inspect the receipts
before retrying. A successful step or an unresolved write prevents reuse
of the volume plan. Check the environment and plan again.

Reservation alone never closes another worker's run in Go. The
[recovery operation](../../go/internal/state/apply_recovery.go) accepts only
a volume conflict in the same project and environment. A newer plan can
identify a stopped worker after a spec edit. Go checks the original plan's
scope and revision, confirms that the recorded local process has exited
and verifies that ownership and receipts are unchanged. It keeps the
receipts and uses the existing TypeScript interruption marker.

The [crash tests](../../go/internal/state/apply_receipts_integration_test.go)
exit a worker after a first success, after starting another step and after
the last success. Go and TypeScript read the resulting SQLite history.
All outcomes are synthetic. A receipt alone cannot establish what a
provider actually did.

### Verifying volume writes

The [Go executor](../../go/internal/state/volume_execution.go) accepts a
reserved browser approval and a driver scoped to the reviewed provider and
account. Only tests supply a driver. Go checks the desired mount, native
service and [local bindings](../../go/internal/state/volume_binding.go).
It requires a fresh observation of absence and a driver that can enforce
absence atomically at write time. This applies to both creates and attachment
updates for missing components. A driver without that capability can still
verify a previously acknowledged ID.
The local-only executor uses the following transitions. Checkout execution
also requires a verified export before each handoff.

| Evidence | SQLite state | What can happen next |
| --- | --- | --- |
| Pending receipt and intent committed together | `creating` | Dispatch once. An unknown outcome blocks automatic retry even on a new plan |
| Driver confirms this attempt had no effect | Previous bindings restored with a failure receipt | Review again, keeping any completed components |
| Missing or mismatched write receipt | `creating` and an interrupted run | Keep the intent and block automatic retries |
| Driver acknowledges this attempt with an ID | `identified` | Read the exact attachment. On interruption, a fresh review can finalize the disk or component locally |
| Same target and ID, ready and clear of deletion | `bound` and success receipt committed together | Start the next independent step or finish |

The [execution tests](../../go/internal/state/volume_execution_integration_test.go)
stop a worker during dispatch and before verification. TypeScript reads
the saved bindings, blocks an unresolved create and plans recovery for
an acknowledged disk. Go completes that recovery with a read-only driver.
Changing the environment name or saved plan during verification once let
the candidate report success. The final transaction now checks both again.
An unrelated edit during dispatch could also lose a returned ID. If the
owner and full volume intent still match, Go saves the ID alongside the
edit and stops for a new review. A changed identity cannot be overwritten.

### Resuming a partially completed mount

The [recovery tests](../../go/internal/state/component_recovery_integration_test.go)
stop a worker after it verifies the filesystem and starts networking.
The [TypeScript planner](../../src/domain/services/service-volume-components.ts)
reads the same SQLite bindings and prepares a new review. Go compares
the full set of retained components, states and IDs with the review.
Before each step it reads the previously bound components again.

- A confirmed refusal leaves just the missing network write to perform.
- An unresolved network write blocks recovery. An acknowledged network ID
  can be finalized after a fresh read without another provider write.
- Attachment requires another plan with both prerequisites already bound.
  Only their exact, freshly verified IDs go to the attachment driver.
  Both planners report no further work after attachment succeeds.

The [upgrade fixture](../../test/runtime/apply-reservation.mjs) also
starts with the TypeScript writer. When its network verification times
out, Go finalizes the acknowledged ID without a write callback. TypeScript
then reads both IDs unchanged and proposes only the attachment.

### Recovering a volume plan from a checkout

The [checkout recovery reader](../../go/internal/state/checkout_volume.go)
previews one mount without importing files, recording new state or writing
to a provider. The caller supplies a trusted GitHub repository, full commit,
account, stable environment key and resolved native target. The
[revision check](../../go/internal/state/checkout_revision.go) uses local
Git objects to compare the origin, HEAD and exact spec and bindings bytes.
It does not contact GitHub or establish which commit is published.

Go checks the target against both files. When local SQLite records exist
for the same app, it also checks the recorded repository and compares
each identity. A missing component cannot erase local recovery evidence.
Conflicting IDs, corrupt local records and attempts to resolve a local
write of unknown outcome using an exported ID stop the preview.
The planner observes the exact disk or
components, then Go checks that the evidence still agrees before returning
the result. A missing disk with a retained ID blocks replacement.

The [clone tests](../../go/internal/state/checkout_volume_integration_test.go)
use the [TypeScript exporter](../../src/domain/spec/repo-bindings-file.ts)
and disposable Git repositories. They cover interrupted writes, an empty
profile, newer local bindings and a checkout change during observation.
A fresh profile once let a local-only create bypass an export before
SQLite had recorded its source. The local executor now refuses a project
with a remote in its database record or saved spec. It also stops inside
a Git checkout, even when a sparse checkout hides the export.

### Keeping local and repository volume IDs in sync

The internal [synchronizer](../../go/internal/state/volume_sync.go) uses
the same resolved checkout and mount as the preview. It requires an existing
SQLite environment, an idle project and both files tracked at the reviewed
commit. The Git index must agree. The binding source belongs to the whole
environment, so other public bindings must agree too. Go preserves unrelated
fields in each store and never copies private settings into the checkout.

For an import, SQLite saves the merged identities and their source commit
together. For an export, it saves the identities with the existing
`export:pending:<commit>` marker first. Go then rechecks the owner, local
state and checkout, [exchanges the files](../../go/internal/state/volume_export.go)
and verifies both versions before recording `export:<commit>`. A retry can
finish from the original file or the exact replacement. Go checks any
displaced file left at `.hypervibe/.bindings-sync` before retiring it.
If another writer saved during replacement, Go stops and restores the edit
when its own output is still in place. Otherwise it preserves both files.
An unchanged repeat writes nothing. If a later reviewed commit
already contains the same bindings, the original source stays in place.

The [sync tests](../../go/internal/state/volume_sync_integration_test.go)
use disposable SQLite databases, local Git clones and the shipping
TypeScript reader. They interrupt the export before, during and after
replacement, replay a stale writer and check the next plan from an empty
profile. Directory locks coordinate Go writers on Linux and macOS. Sync
requires a filesystem that supports atomic exchange. The lock cannot
coordinate editors that keep writing to an already open file descriptor.

The Go CLI and MCP server remain read-only. TypeScript still owns
repository-backed applies. Go does not commit or publish the file.
These offline checks do not prove live provider or power-loss recovery.

### Executing a reviewed mount in a checkout

The internal [checkout executor](../../go/internal/state/checkout_execution.go)
requires a browser-approved reservation and a separately resolved repository,
commit, account and native target. The committed file and SQLite must
already agree. It checks every reachable component, dependency and price
against the review before the first write. The local-only executor continues
to refuse Git checkouts.

Go holds the directory lock through the attempt. Each SQLite transaction
checks the run owner and exact receipt history. Provider calls run outside
the transactions.

| Checkpoint | Condition for advancing |
| --- | --- |
| Before dispatch | The intent is durable in both stores, the reviewed commit is still published and the run owner and browser approval still match |
| Before verification | Both stores hold the acknowledged ID. A cancellation or checkout conflict still leaves the ID in SQLite |
| Before another step or completion | A fresh observation confirmed the exact ID. SQLite retains the verified binding first. The success receipt commits with the verified export marker |
| Confirmed refusal | Restore the previous bindings in both stores before recording the failure receipt. An unknown outcome keeps the intent |

An interrupted export leaves the run without a success receipt. After the
project is idle, sync can finish from the pinned file, the exact output or
a byte-for-byte reproduction of the immediately preceding checkpoint.
A pending marker cannot authorize removing a component or changing an ID.
An unrelated apply may block the export while the original owner saves
its result locally. Completing the export never repeats the provider call
or grants permission to reuse the plan.

The [checkout execution tests](../../go/internal/state/checkout_execution_integration_test.go)
use the shipping browser review, SQLite and bindings reader with synthetic
provider responses. They cover an interrupted export, lost ownership,
changed pricing, a concurrent environment, explicit refusal, cancellation
and subsequent recovery. When the disk is already verified, TypeScript
proposes only the remaining network change.

The [process crash tests](../../go/internal/state/checkout_crash_integration_test.go)
kill a child executor at 14 points from the first component's success
through the last receipt. Temporary SQLite triggers stop it inside an
uncommitted update, after the checkpoint commits or after file replacement
but before the export marker commits. The simulated provider records
dispatches outside both stores so rollback cannot hide a repeated write.

On restart, both runtimes refuse to replay the original plan. A new review
can start a missing network or verify its saved ID without another create.
If the only evidence is an intent, both planners stop, even if the process
died just before dispatch. A completed network leaves only the attachment
to plan. These tests exercise process death on a running machine. They
do not cover power loss or live provider behavior.

### Recovering work from another checkout

The [handoff tests](../../go/internal/state/checkout_handoff_integration_test.go)
give each operator a Git clone, SQLite profile and browser review store.
A third local repository stands in for the published branch. One operator
saves a network ID and stops. The other imports the ID and verifies it
without a write. The first can then attach the verified resources, and
both see the completed work. An unknown creation outcome blocks both.

After saving intent and before calling the provider, Go asks an independent
resolver for the published commit. A missing reader, an error or a different
commit stops the write. Go rechecks the local files, owner, receipts and
approval in case they changed during the lookup. A step that only verifies
an existing ID checks publication before recording that verification.
Only the tests supply the resolver. Reading a checkout or importing its first
binding still works offline.

To advance an older source, the [publication check](../../go/internal/state/checkout_publication.go)
requires a clean descendant at the published head. The earlier imported
commit must match the recorded public bindings. For a local export, the
history must show those bindings appearing as a change after the export
base. Go ignores local Git grafts and replacement objects. It checks at most
128 first-parent commits touching the bindings file and stops on incomplete
evidence. A pending export, changed native ID
or lost component cannot be replaced this way. Go releases SQLite during
the lookup and rechecks ownership and the exact records before importing.

### Simultaneous creates

Directory locks protect one checkout. Two agents can observe absence and
save intent against the same published revision. The provider must allow
only one create for the account and native target. The apply run ID
identifies the request that won. Using it as the resource key would give
each agent a separate disk.

An adapter must establish the original request from provider evidence.
Copying the current request onto a replayed result would let both agents
claim success. Go checks the run, account and full target, including the
component, before accepting either an ID or a refusal.

The [race tests](../../go/internal/state/checkout_race_integration_test.go)
pause two processes after both have saved intent. A local file link models
an atomic create for one mount. The tests check both profiles and checkouts.

| Provider response | Result |
| --- | --- |
| One success and one confirmed refusal | The loser restores the original file and source, then imports the winner's published binding. The next plan has no work |
| Both receive the winner's receipt | Only the winner records success. The other run stays interrupted |
| The winner loses its response and the other agent receives a replay | Both keep unresolved intent. Neither retries automatically |

No live provider has been verified for this contract. A driver must leave
conditional writes disabled until it can guarantee exclusion and distinguish
the original attempt on replay.

## Check both interfaces

Run the [packaged test](../../src/__tests__/packaged-mcp.test.ts) with the
repository dependencies installed. It builds a fresh tarball and runs the
[same checks](../../test/runtime/inspect.mjs) used for the Go candidate.

```sh
npm test -- src/__tests__/packaged-mcp.test.ts
```

For a built checkout or a native candidate, pass the entry point directly.

```sh
node test/runtime/inspect.mjs dist/index.js
node test/runtime/inspect.mjs .build/hypervibe
```

The runner compares CLI JSON and MCP results within each runtime using empty
temporary profiles. For explicit AWS, Azure and Cloud Run connection checks,
the retry must drop a limit, a region or both and keep the exact account.
The runner follows it once and checks which account needs access.
Each run prints a JSON summary of input names, advertised resources
by provider and connection setup field names. Compare the summaries for the
installation you want to replace. These checks make no live provider calls.

Keep `inspect` and `hv_inspect` on TypeScript. Go advertises only connection
inspection and lacks the `project`, `env`, `id` and `name` inputs.
TypeScript uses the project and environment to inspect AWS and Azure databases.
Go recognizes `region` only to correct an explicit `resource: "connection"`
request. Without that resource, dropping the region could broaden the read.
With saved state, Go stops before suggesting any provider retry.

The [SQLite check](../../test/runtime/sqlite.mjs) creates temporary databases
with the TypeScript adapter and historical schema fixtures. It checks both Go
interfaces across commits, rollbacks, checkpoints, damage and schema changes.
It compares file contents, permissions and modification times around each Go
read. It replays [synthetic rows written by v0.1.14](../../test/runtime/runs-v0.1.14.sql)
on the [archived schema](../../src/adapters/db/__tests__/fixtures/schema-6.sql),
compares the shared fields with the TypeScript CLI and checks that Go returns
the same result after TypeScript upgrades the database.
Its [receipt cases](../../test/runtime/runs.mjs) use the
shipping run repository to replay failed attempts, interruptions and retries.
The [checkout check](../../test/runtime/project.mjs) compares
both interfaces with the TypeScript readers on a current multi-cloud project
and an [unchanged Railway fixture](../../src/application/__tests__/fixtures/legacy-railway-app-v0.1.50/spec.json).
With repository dependencies and the candidate built, run

```sh
node node_modules/typescript/bin/tsc -p tsconfig.build.json --noCheck --declaration false --declarationMap false --sourceMap false --outDir .build/runtime-source
cp package.json .build/package.json
cp -R templates .build/
go -C go test -race -count=1 -tags=integration,opentofu ./...
node test/runtime/sqlite.mjs .build/hypervibe
node test/runtime/project.mjs .build/hypervibe
```

The `opentofu` tag runs the pinned binary test on Linux and macOS. The
installer may download OpenTofu and the locked Google provider on a cold
machine. The test uses the existing engine test cache when available.

## Order of work

1. **Read-only Go candidate.** Version, help, MCP initialization and the
   inspection cases above run separately from the shipping package. The
   [Go check](../../.github/workflows/go-contract.yml) runs the shared
   contract, `go vet` and race-enabled tests on changes to the candidate
   and its test inputs. Keep the candidate out of installers.
2. **Existing projects.** Connection discovery, checkout summaries, run
   receipts and synthetic credentials now exercise SQLite history, specs and
   repository bindings. Before enabling writes, test upgrades and returning
   to the old executable with unchanged app files and separate operator keys.
3. **Plans and execution.** Compare action sets, dependencies, costs, approvals
   and blockers on identical recorded observations. Keep private pinned OpenTofu.
   Test zero writes for a no-op, exact reviewed artifacts, duplicate requests,
   interruption and recovery. A single runtime owns a mutation from review
   through verification. Never replay a live write for comparison.
4. **Live journeys.** With separate approval, prove the
   [first launch](user-journey.md#build-order-and-scope) on GCP, then AWS
   and Azure. Extend through updates, CI, diagnosis, rollback, restore and
   verified removal. Track evidence against the [support matrix](support-matrix.md).
5. **Switch callers separately.** Test unchanged agent registrations, both
   desktop companions, generated workflows pinned to npm, the
   [Hypercloud exports](../../ARCHITECTURE.md#hosted-consumer) and
   [Node plugin contracts](../../ARCHITECTURE.md#optional-plugins).
   Keep their working entry points until each consumer has a tested migration
   and rollback. Follow the [upgrade and review rules](workflow.md#dg-137).
   Retire TypeScript paths as their last consumers move.
