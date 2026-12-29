# Rewriting the Hypervibe core in Go

Implementation plan. TypeScript still ships. The first deliverable is an
executable test of the [agent handoff contract](../connection-form-links.md#agent-handoff-contract).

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

Start with three mistakes that span different boundaries.

| Mistake | Protection | Evidence |
| --- | --- | --- |
| A misspelled selector becomes an unscoped read | Decode strictly before choosing the operation | CLI and MCP reject the typo and tell the agent to stop |
| A correction changes account or adds approval | Construct a retry from the permitted read fields only | Both interfaces return the exact scoped call. Following it once stops at missing access |
| An unknown observation becomes permission to create | Require positive evidence of absence before admitting a create action | Replay a timeout beside a confirmed absence and count planned actions and writes |

The first two cases run today against the packaged CLI and MCP server. The
third belongs to the planner milestone. Reassess the design if the same
mistakes still pass, or preventing one requires editing both interfaces.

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
- Keep provider behavior behind registered capabilities. The plugin extraction
  owns which integrations ship separately, including SendGrid. Consume the
  registered catalog and test its contents for a given installation. Avoid
  copying optional integrations into Go or freezing their count in tests.
  A missing required extension must block the affected plan.

## First executable test

Run the [packaged test](../../src/__tests__/packaged-mcp.test.ts) with the
repository dependencies installed. It builds a fresh tarball and runs the
[same checks](../../test/runtime/inspect.mjs) used for the Go candidate.

```sh
npm test -- src/__tests__/packaged-mcp.test.ts
```

For a built checkout or a native candidate, pass the entry point directly.

```sh
node test/runtime/inspect.mjs dist/index.js
node test/runtime/inspect.mjs /path/to/hypervibe
```

The runner uses temporary state and the repository's MCP client. It exercises
discovery, invalid inputs, a scoped correction and the resulting request for
access. It compares the CLI JSON and MCP results within each runtime and checks
the expected decisions independently. Provider order can differ. No saved
credentials, live provider, installed agent or language model is needed.
These checks establish only the behaviors they exercise.

## Order of work

1. **Read-only Go candidate.** Start with version, help, MCP initialization
   and the inspection cases above. Expose only implemented operations in the
   candidate. Run the same checks against both builds in CI alongside
   `go vet` and race-enabled Go tests. Keep the candidate out of installers.
2. **Existing projects.** Read copies of current and historical SQLite state,
   specs, bindings, receipts and synthetic encrypted credentials. Prove that
   corrupt, unknown and ambiguous state stops safely. Test upgrades and returning
   to the old executable before enabling writes. Preserve access for a second
   operator with their own credentials.
3. **Plans and execution.** Compare action sets, dependencies, costs, approvals
   and blockers on identical recorded observations. Keep private pinned OpenTofu.
   Test zero writes for a no-op, exact reviewed artifacts, duplicate requests,
   interruption and recovery. A single runtime owns a mutation from review
   through verification. Never replay a live write for comparison.
4. **Live journeys.** With separate approval, prove the
   [first launch](user-journey.md#build-order-and-scope) on GCP, then AWS
   and Azure. Extend through updates, CI, diagnosis, rollback, restore and
   verified removal. Preserve existing Railway apps and data. Track evidence
   against the [support matrix](support-matrix.md).
5. **Switch callers separately.** Test unchanged agent registrations, both
   desktop companions, generated workflows pinned to npm, the
   [Hypercloud exports](../../ARCHITECTURE.md#hosted-consumer) and
   [Node plugin contracts](../../ARCHITECTURE.md#optional-plugins).
   Keep their working entry points until each consumer has a tested migration
   and rollback. Follow the [upgrade and review rules](workflow.md#dg-137).
   Retire TypeScript paths as their last consumers move.
