# Hypervibe development

<a id="working-method"></a>

Handle routine work directly. Give optional agents a bounded task and only the
context it needs. End the review when findings are in. Preserve required
independent reviews. Read only the sections relevant to the task.

In Hypervibe and in your own work, check each fact once where it affects a
decision. Reuse the evidence unless a change in code, requirements or live
state could affect the next action. Remove redundant checks. Do not build
chains of checks that verify one another.

<a id="non-negotiable-boundaries"></a>

## Infrastructure

- Use `hv_spec` → `hv_plan` → approved `hv_apply` → verification. Approval covers
  the exact actions and dependencies. A noop makes zero mutations. Fix missing
  in-scope capabilities in Hypervibe only when they pass our
  [personas and scope gates](docs/development/product.md#product-decisions-and-scope-gates);
  do not build single-app snowflakes. Explain the gap and tradeoff before asking
  for a workaround exception. Only an explicit exception permits a bypass.
- Verify native identity, scope and ownership. Only provider-confirmed absence
  permits treating a resource as absent. Verify convergence before dependent
  effects. Stop on failure, uncertainty or pending approval unless the contract
  specifies a bounded continuation. Keep failure recovery simple by default and
  never add polling crons or meta-watchdogs; re-observe live state on the next
  plan instead of inventing bespoke local attempt journals or reconciliation
  scopes for routine API calls.
- Confirm billable and data-bearing actions. Keep account, billing, invitation,
  secret import and apply approvals distinct. Preserve secret redaction and
  credential scope, including in plans, state and diagnostics. Follow the
  [managed secret rules](docs/development/connections.md#managed-runtime-secrets).
- Hypervibe manages private, pinned OpenTofu for GCP, AWS and Azure. Preserve
  existing Railway apps and data. Keep MCP and CLI thin over `src/application`
  and provider behavior behind registered capabilities. [Architecture](ARCHITECTURE.md)

<a id="read-the-relevant-contracts"></a>

## Find the applicable rules

| Task | Read |
| --- | --- |
| Cloud scope, installation or support claims | [Common journey and acceptance evidence](docs/development/user-journey.md), [support matrix](docs/development/support-matrix.md) |
| New features, scope decisions or customer-facing changes | [Personas and scope gates](docs/development/product.md#who-we-build-and-write-for), [persona review skill](.agents/skills/hypervibe-personas/SKILL.md), and the `product-design` skill for substantive design |
| Provider APIs or resource changes | [Provider evidence](docs/development/provider-evidence.md), [lifecycle](docs/development/lifecycle.md) |
| Tool results, agent instructions, credential requests or approval recovery | [Agent handoff contract](docs/connection-form-links.md#agent-handoff-contract). Return structured setup or approval data. Let the shared command result choose the instruction. |
| Access, deployment or recovery | [Connections](docs/development/connections.md), [CI](docs/development/ci.md) or [recovery](docs/development/recovery.md) |
| Interfaces, macOS, PRs or releases | [Development workflow](docs/development/workflow.md) |

Keep the [installed operating skill](skills/hypervibe/SKILL.md) and
[architecture skill](skills/hypervibe-architecture/SKILL.md) accurate. When
policy changes, update the current contract and explain the decision in the PR.
Preserve unique rules before deleting superseded docs. [Documentation map](docs/README.md)

<a id="verification-and-delivery"></a>
<a id="merge-handoff"></a>

## Verification and handoff

Review content and links for docs. For runtime changes, run focused checks and
required CI. For bugs, observe a failing boundary regression before fixing it.
Check whether GCP, AWS and Azure share a provider bug. Fix affected paths or
file an issue and record what was read or run. After two attempts at the same
blocked step, reassess before retrying. [Evidence rules](docs/development/workflow.md#dg-135)

Generated output, recovery instructions, billable calls, release pipeline and trust
changes require [upgrade checks](docs/development/workflow.md#dg-137) and a
[separate reviewed PR](docs/development/workflow.md#dg-138). When retiring a spec
field or local-only binding key, keep unchanged repos and local databases working
without warning or making the user edit files: silently strip non-destructive
retired spec fields on read in `src/domain/spec/retired-spec-fields.ts` (so the
next `hv_spec` write removes them cleanly while new writes still reject them) and
move retired local-only binding keys to `RETIRED_LOCAL_ONLY_BINDING_KEYS` in
`src/domain/spec/repo-bindings-file.ts` instead of deleting them. Before chat closure,
push task commits, link the PR and verify clean task worktrees. Preserve unrelated
work. Never restart the user's MCP or client processes. Accept a reported merge
and stop after an authorized merge. [Merge handoff](docs/development/workflow.md#dg-136)
