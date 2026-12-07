# Lifecycle stages and evolving expectations

An app's architecture and a user's risk tolerance are not fixed on day one.
Hypervibe features and defaults must respect **both** who is operating the app
and **where the app is in its lifecycle**.

## The three stages

### Stage 1: Prototype / Pre-launch / Experiment
- **Characteristics:** Zero or handful of test users, disposable or easily
  recreated data, fast iteration, uncertain whether the app will survive next
  month.
- **Shared across ALL personas:** Keep fixed monthly costs minimal (scale-to-zero
  web where supported, `mode: "on-demand"` workers, `placement: "app"` DB server
  when a database is needed, no speculative caches or always-on workers).
- **Where personas STILL differ on day one:**
  - **Solo Vibe Coder:** Prod-only environment, minimum questions, instant
    teardown priority.
  - **Small Product Team:** Commit `.hypervibe/spec.json` + `bindings.json` and
    use `managementState: "project"` from the start so teammates can clone and
    collaborate immediately.
  - **Consulting CTO:** Isolate the client's cloud account and billing from the
    start, even if the prototype costs only a few dollars, so launch never
    requires migrating out of the consultant's personal account.

### Stage 2: Live / Real Users / Early Revenue
- **Characteristics:** Real users depend on uptime, real customer data or
  payments exist, regular feature releases happen, downtime or data loss hurts.
- **How personas diverge sharply here:**
  - **Solo Vibe Coder:** Can personally wrangle quick fixes and accept occasional
    cold starts to stay cheap. Prioritizes automated DB/bucket backups, Git-SHA
    rollback, `spendWarning`, custom domain HTTPS, and bot protection on public
    forms. May still run prod-only or add a lightweight staging env when edits
    become riskier.
  - **Small Product Team:** Contributors change and deploy concurrently, so
    **standards must be built into the workflow**, not held in one person's
    head. Needs staging + production with matching DB major versions,
    deploy-on-push CI from verified branches, per-service secret scoping, shared
    status/logs/diagrams, and repeatable rollback/migration steps.
  - **Consulting CTO + Non-Technical Client:** Risk profile shifts to
    **blast-radius isolation, auditability, and safe handoff**. Needs staging
    for safe client previews before touching live traffic, automated backups and
    verifiable recovery paths, spend warnings delivered to the owner, browser
    approvals in plain words, and private secret collection.

### Stage 3: Growing / Scaling / High-Stakes
- **Characteristics:** Sustained traffic, latency sensitivity, heavy background
  jobs, growing storage archives, compliance or contractual uptime demands, or
  larger teams with rotating engineers.
- **Driven by observed usage & metrics—never speculation:**

| Observed signal / metric | Graduation move | How persona expectations differ |
| --- | --- | --- |
| Cold-start latency visibly hurts interactive users or steady traffic keeps instances warm | Enable `alwaysOn: true` on web service | **Solo:** waits until users complain or traffic pays for it. **Team / CTO:** turns on proactively for live production while keeping staging scaled to zero. |
| `"too many connections"` in logs, >20 connections across envs, high DB CPU/IOPS, compliance boundary, or need for independent DB upgrades without taking staging & prod down together | Raise `database.connections` (up to 20 on GCP shared server) first; then graduate prod to `database.placement: "dedicated"` + sized capacity | **Solo:** bumps connections first to avoid a second server bill. **Team / CTO:** graduates prod to a dedicated server as soon as independent maintenance windows, load, or client compliance matter. |
| Worker drains run continuously, sub-second latency is needed, or workload holds persistent streams/WebSockets | Evaluate `mode: "continuous"` (always surfacing monthly baseline first) | **Solo:** keeps `on-demand` as long as possible. **Team / CTO:** accepts continuous prod worker baseline when SLA requires it, while keeping staging `on-demand`. |
| Postgres bottlenecked by ephemeral hot caches, sessions, or high-frequency rate limits | Add Redis (`cache`, where supported on the target cloud) | **Solo:** stays Postgres-first until metrics prove a real bottleneck. **Team / CTO:** adopts once latency/load metrics justify another stateful service. |
| Large bucket of uploaded/generated files rarely read after creation | Enable `autoTiering: true` (where supported) + bucket backup archives | **All personas:** easy cost win once storage bills become noticeable; review the small management-fee tradeoff first. |
| Rising spend or unexpected usage spike | Review `hv_status` spend / dated billing report + tighten `spendWarning` | **Solo:** immediate cost-cutting priority. **Team:** attributes spend by environment tag. **CTO / Client:** clear plain-language explanation to the billing owner. |
| More teammates, client hires, or agency handoff | Enforce `managementState: "project"`, deploy-on-push CI, per-service `secrets.<KEY>.services`, least-privilege DB access | **Solo:** optional until collaborating. **Team / CTO:** non-negotiable foundation so people can come and go safely. |

## Design invariants for Hypervibe maintainers

When building or changing Hypervibe itself, verify these four graduation
invariants:

1. **No Day-1 penalty:** Never force Stage-3 fixed costs or approval ceremonies
   onto a Stage-1 prototype.
2. **No dead-end starter choice:** Every economical default must have an explicit,
   safe, documented path to graduate when usage grows (or clearly warn before
   provisioning when an in-place change is not supported, such as Cloud SQL
   placement changes).
3. **Standards survive people changing:** For Small Teams and Consulting CTOs,
   every architectural guardrail (environments, DB versions, secret scoping,
   backups, spend warnings, CI branches) must live in committed repo state and
   provider bindings—never in local-only configuration or human memory.
4. **Metrics over vibes for upgrades:** Expose honest, observable signals
   (`hv_status`, `hv_health`, `hv_logs`, live terminal diagrams, spend reports,
   recorded DB versions) so the coding agent and owner graduate based on
   evidence, not guesswork.
