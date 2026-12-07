---
name: hypervibe-personas
description: Evaluate Hypervibe features, architecture proposals, PRs, UX flows, CLI/MCP output, and customer skill changes through Hypervibe's personas and site lifecycle stages. Use when scoping a feature, checking product gates, running a UX/copy cold-read, or briefing a persona review subagent.
---

# Build Hypervibe for real people across an app's lifecycle

Use this maintainer skill to test whether a proposed Hypervibe feature, default,
approval screen, error message, or skill change actually serves the people who
build and operate apps with Hypervibe. The canonical policy lives in
[product.md](../../../docs/development/product.md#who-we-build-and-write-for);
this skill turns those personas and scope gates into repeatable checks.

## The two-dimensional lens: Persona × Lifecycle Stage

Never evaluate a feature for a static persona in isolation. **Site age, usage,
and stakes change what every persona wants from the exact same technical
problem.** Even a Consulting CTO starts lean on an unvalidated prototype, while
a growing app exposes sharp differences between someone wrangling it alone and a
team whose contributors change over time.

| Actor | Stage 1: Prototype / Pre-launch | Stage 2: Live / Real Users | Stage 3: Growing / High-Stakes |
| --- | --- | --- | --- |
| **Solo Vibe Coder** | One-breath live URL, `$0`–minimal idle cost, zero routine choices, clean teardown | Stay cheap, add automated backups + rollback + spend warning; can still wrangle quick fixes alone | Only graduate when metrics bite (cold starts, DB connections, storage volume); still wants zero DevOps toil |
| **Small Product Team** | Lean cost, **but** repo-committed state (`managementState: "project"`) + GitHub CI from day one so no laptop owns the app | Built-in repeatable standards that survive teammate turnover: staging + prod, deploy-on-push, per-service secret scoping, shared status/logs | Predictable scaling without hiring an infra team: dedicated DB opt-in, `alwaysOn`, clear promotion/rollback, shared spend & incident visibility |
| **Consulting CTO** | Lean cost while validating, **but** client-owned cloud/billing account and committed state from day one so handoff never needs a rebuild | Blast-radius isolation, staging for safe previews, automated backups + tested restore path, boring migrations, spend warnings to client | Auditability, least-privilege per-service boundaries, dedicated prod DB when compliance/load/upgrades demand it, durable handoff rails |
| **Non-Technical Client** *(secondary)* | One clear browser sign-in/billing step, plain cost preview, zero jargon | Approves concrete changes in plain words, pastes external API keys privately, checks status/spend | Hard safety rails so vibing small changes or approving routine updates cannot silently break prod or spike bills |

Read the detailed references only when needed:
- Full actor profiles, dealbreakers, and realistic test scenarios:
  [personas.md](references/personas.md)
- Usage/metrics triggers and how personas diverge as apps evolve:
  [lifecycle-evolution.md](references/lifecycle-evolution.md)
- Ready-to-use bounded prompts for independent persona reviews:
  [review-briefs.md](references/review-briefs.md)

## Workflow 1: Scope & Feature Gate Check

Run this before designing or implementing a new spec field, `hv_plan` scope,
workflow, or skill rule:

1. **Name the acting persona(s) and lifecycle stage(s).** Which actor benefits,
   and at what stage of an app's life? If a feature only helps one bespoke app,
   stop—it fails [Gate 1](../../../docs/development/product.md#product-decisions-and-scope-gates).
2. **Check the Day-1 vs Day-300 trap.**
   - Does this force Stage-3 ceremony or fixed cost onto a Stage-1 prototype?
   - Or does it trap a Stage-1 starter setup so graduating to Stage 2/3 requires
     a painful manual rebuild?
3. **Check solo-wrangling vs team-standards divergence.** If a Solo Vibe Coder
   can tweak something ad hoc, ask what happens when a Small Product Team adds
   a new teammate or a Consulting CTO hands the repo to a client six months
   later. Standards must live in committed repo state, spec, and CI—not in one
   person's laptop or chat history.
4. **Check joy, momentum, and decision load.** Does this keep shipping fun and
   put only as much decision-making on the builder as fits their persona and
   the actual infrastructure stakes? A Solo Vibe Coder on a Stage-1 app should
   feel flow and excitement, not bureaucratic drag; a Consulting CTO or Team on
   a Stage-2/3 change should get clear, real control over consequential
   trade-offs without wading through routine trivia.
5. **Measure the complexity tax.** Every new flag, `hv_plan` scope, or paragraph
   in `skills/hypervibe/` or `skills/hypervibe-architecture/` taxes every user
   and every agent turn. Can a safe default, automatic inference, or removal of
   an option solve it instead?
6. **Verify isolation boundaries.** Defaulting to an app's own shared database
   server (`placement: "app"`, isolated per-env databases and credentials) is
   fine for economical starts; **never** build or normalize fragile cross-project
   or cross-client production sharing.

## Workflow 2: UX, Copy & Skill Cold-Read

Pair this with the [product design guide](../../shared/product-design/SKILL.md)
whenever changing browser approvals, local secret/connection forms, `hv_plan`
summaries, error messages, or customer skill instructions:

1. **Identify who is looking at the screen or message.** Is it the Solo Vibe
   Coder in chat, a teammate reviewing a PR/plan, a Consulting CTO approving
   infrastructure permissions, or a Non-Technical Client opening a browser link?
2. **Test comprehension cold.** Ask four questions in that persona's voice:
   - What app and environment is this about?
   - What changes right now, and what will it cost?
   - What is the one obvious action I should take (or decline)?
   - If something goes wrong or I am unsure, how do I stop or recover?
3. **Strip leaked internals.** Move IAM role strings, OpenTofu resource names,
   and state-machine terms out of primary headings and into optional technical
   details (kept available for Consulting CTOs and teams who want to audit).
4. **Check agent ergonomics too.** For MCP responses and customer skills, verify
   the coding agent gets unambiguous defaults and next steps without turning
   routine infrastructure choices into a questionnaire for the human.

## Workflow 3: Independent Subagent Persona Review

When a design or PR makes substantive product, UX, or architecture changes and
an independent review is warranted, keep the review bounded:

- Pick **only the 2–3 personas and stages** actually affected (do not run
  ceremonial reviews for trivial internal refactors).
- Give the reviewer the concrete artifact (RFC, diff, plan output, or
  screenshots) plus the minimum context—never feed them your justification or
  preferred conclusion.
- Use the bounded templates in [review-briefs.md](references/review-briefs.md)
  and end the review once concrete findings are returned.

## Instant red flags

Stop and redesign if a proposal hits any of these:
- **Joyless bureaucracy / wrong decision load:** Killing a vibe coder's
  momentum with dry enterprise forms or unnecessary choices on simple infra—or
  hiding real architectural trade-offs and technical details when a Team or
  Consulting CTO genuinely needs to steer a high-stakes change.
- **Questionnaire creep:** Asking a Solo Vibe Coder or Non-Technical Client to
  pick DB tiers, connection caps, engine modes, or IAM roles during routine setup.
- **Hidden fixed-cost cliff:** Enabling an always-on compute or dedicated server
  default silently on a prototype or non-production environment without showing
  the monthly baseline.
- **Single-laptop lock-in:** Leaving critical state, DNS handoff ownership, or
  operational rules only on one machine when a Small Team or Consulting CTO
  needs teammate/client continuity.
- **Dead-end starter default:** Choosing a cheap default that has no clean,
  documented graduation path when real traffic, teammates, or compliance arrive.
- **Cross-project blast radius:** Sharing production databases, secrets, or
  identities across unrelated projects or clients to save a few dollars.
- **Unverified claims:** Promising live behavior from offline unit tests or
  hiding cloud-specific limits behind generic copy.
