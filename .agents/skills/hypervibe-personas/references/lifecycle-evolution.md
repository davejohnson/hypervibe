# Lifecycle divergence and graduation invariants

The concrete usage/metrics graduation triggers live once in
[skills/hypervibe-architecture/SKILL.md](../../../../skills/hypervibe-architecture/SKILL.md#5-evolve-the-architecture-as-usage-and-metrics-grow)
so maintainer and customer docs do not drift. Use this note when designing
Hypervibe features to account for **how personas diverge on the exact same
evolution step**.

## Where personas diverge as a site ages

- **Day-1 ownership vs Day-1 compute:** Every persona wants minimal fixed
  compute on an unvalidated Stage-1 prototype, **but** Small Teams still need
  `managementState: "project"` and CI from day one, and Consulting CTOs still
  need a client-owned cloud/billing account from day one.
- **Wrangle solo vs built-in team standards:** At Stage 2/3, a Solo Vibe Coder
  can absorb occasional cold starts, bump `database.connections` before paying
  for a dedicated DB, or run prod-only and wrangle quick fixes personally. A
  Small Team or Consulting CTO faces contributor turnover and client risk, so
  standards (production-shaped staging, matching DB versions, per-service
  secret scoping, automated backups, spend warnings) must live in committed
  repo state and Hypervibe plans—not in one person's memory.
- **Production-shaped staging vs idle cost:** Staging must match production's
  runtime shape (`alwaysOn`, worker `mode`, DB major version) so it genuinely
  validates releases (per [DG-009](../../../../docs/development/product.md#dg-009)).
  When a team or CTO graduates production to `alwaysOn: true` or
  `mode: "continuous"` and wants to avoid idle staging bills, the clean answer
  is **optional teardown of staging between releases** (and using cheap
  scale-to-zero profiles only on preview/testing environments)—never silently
  treating an economical testing environment as production validation.

## Design invariants for Hypervibe maintainers

Verify these four invariants when adding or modifying Hypervibe capabilities:

1. **No Day-1 penalty:** Never force Stage-3 fixed costs or approval ceremonies
   onto a Stage-1 prototype.
2. **No dead-end starter choice:** Every economical default must have an
   explicit, safe graduation path—or warn clearly before provisioning when an
   in-place switch is unsupported (for example, Cloud SQL `placement`).
3. **Standards survive people changing:** For Teams and Consulting CTOs, every
   guardrail (environments, DB versions, secret scoping, backups, spend
   warnings, CI branches) must live in committed repo state and provider
   bindings, never in local-only configuration.
4. **Metrics over vibes for upgrades:** Expose honest, observable signals
   (`hv_status`, `hv_health`, `hv_logs`, live diagrams, spend reports, recorded
   DB versions) so agents and owners graduate on evidence, not guesswork.
