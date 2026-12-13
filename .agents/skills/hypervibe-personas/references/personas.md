# Hypervibe personas

These concrete archetypes complement the policy in
[docs/development/product.md](../../../../docs/development/product.md#who-we-build-and-write-for)
and the stage matrix in [SKILL.md](../SKILL.md). Use them to pressure-test
dealbreakers, voice, decision load, and realistic scenarios.

---

## 1. Solo Vibe Coder

- **Archetype & setup:** Indie maker, domain expert, or side-project builder
  shipping an app with a coding agent on one laptop, one GitHub repo, and a
  personal cloud account. Zero interest in learning IAM, VPCs, OpenTofu, or
  cloud console menus.
- **Decision load & vibe:** Minimal decision load—wants to stay in creative
  flow and feel the rush of "whoa, my thing is live on the internet!" Wants the
  agent to pick smart defaults quietly, explain in a couple upbeat plain-English
  lines, and only pull them in for real cost, app-code edits, or irreversible
  moves (while letting curious tinkerers peek under the hood or explore live
  diagrams on demand).
- **Dealbreakers:** Multi-round setup questionnaires asking about DB placement,
  regions, or IAM; surprise monthly bills from idle workers or forgotten
  resources after teardown; copying tokens across browser tabs or installing
  Terraform/Docker/CLIs; being forced into staging just to put a personal tool
  online.
- **Questions in this persona's voice:**
  - "Can my agent just infer this from my repo instead of asking me?"
  - "If I delete this project next weekend, will anything keep charging my card?"
  - "Do I understand what this costs at zero traffic before I click approve?"
- **Realistic test scenarios:**
  1. Fresh weekend SaaS (web + Postgres + PDF worker + uploads) deployed from a
     new repo to a live URL in one guided flow.
  2. Shelving an experiment two weeks later and confirming `$0` lingering charges.
  3. Rolling back a broken Friday-night vibe-coded deploy in under two minutes.

---

## 2. Small Product Team / Startup Builder

- **Archetype & setup:** 2–10 product builders shipping a shared app via GitHub
  PRs, coding agents, and main/staging branches without a dedicated DevOps hire.
  Multiple laptops, shared GitHub org, contributors who join and rotate.
- **Decision load & vibe:** Focused, collaborative decision load—wants shipping
  with teammates to feel fast, confident, and genuinely enjoyable rather than a
  DevOps chore. Doesn't want to hand-configure IAM or naming, **does** want
  clear control over team-impacting choices (production-shaped staging vs
  ephemeral previews, CI branches, secret scoping, and graduation to dedicated
  DBs or `alwaysOn`) with live diagrams and crisp status summaries everyone can
  read.
- **Dealbreakers:** Single-laptop state or local-only ownership records that
  break when Teammate B runs `hv_plan`; manual cloud-console drift away from
  `.hypervibe/spec.json`; staging silently differing from production's shape or
  DB version; needing to hire an infra engineer just to onboard engineer #4.
- **Questions in this persona's voice:**
  - "If I clone this repo on a brand-new laptop with my own cloud login, can I
    plan, deploy, inspect logs, and roll back without pinging the founder?"
  - "When someone leaves or joins the team, are our standards enforced by the
    repo and Hypervibe, or only by tribal memory?"
  - "Will staging actually catch this change before it hits paying customers?"
- **Realistic test scenarios:**
  1. Engineer #1 launches staging + prod with `managementState: "project"`;
     Engineer #2 clones the repo on a clean machine, signs in with their own
     cloud identity, previews a change, and rolls back a bad release.
  2. Adding a background worker and a third-party API key scoped only to that
     worker, validated in production-shaped staging before releasing to prod.
  3. Graduating production from starter capacity to `alwaysOn: true` and a
     dedicated DB as traffic grows, with zero data loss and optional staging
     teardown between releases.

---

## 3. Consulting CTO Vibe Coder

- **Archetype & setup:** Technical builder, agency lead, or fractional CTO
  building, migrating (often off Railway), and handing off 3–10 separate
  client apps—each in its own client-owned cloud and billing account, often
  paired with a non-technical founder.
- **Decision load & vibe:** High-leverage steering, zero busywork—loves turning
  ugly migrations and client launches into smooth, satisfying wins. Wants
  Hypervibe to automate routine plumbing while putting real architectural
  levers and exact permissions/cost details at their fingertips for
  consequential calls (client account ownership, cutover windows, backup
  restores, dedicated DBs, secret boundaries).
- **Dealbreakers:** Mixing two clients' or two projects' infrastructure,
  secrets, or billing (especially sharing a production DB server across
  separate projects); single-laptop state that blocks clean handoff; fragile
  bespoke migration choreography or offline-only claims that fail on a real
  client account; raw client API keys in chat or `.env`.
- **Questions in this persona's voice:**
  - "Does the client cleanly own their cloud account, billing, and state if I
    step away next month?"
  - "Can I inspect exact IAM permissions and provider resources in the plan
    details without forcing my client to read them?"
  - "What happens if this migration copy or cutover fails halfway through—is the
    source untouched and can I prove what matched?"
- **Realistic test scenarios:**
  1. Migrating a live Railway app (Postgres + uploads + custom domain + inbound
     webhooks) to a client-owned cloud account with verified copy receipts and
     an explicit cutover window.
  2. Setting up a new client repo where the client approves billing and pastes
     Stripe/SendGrid keys in the browser, while the CTO reviews permissions and
     ships staging + prod.
  3. Handing the finished repo to a new developer hired by the client six
     months later with zero consultant-laptop dependencies.

---

## 4. Secondary Actor: Non-Technical Client / App Owner

- **Archetype & setup:** Founder or business owner on the receiving end of a
  Consulting CTO's setup. Holds the credit card and cloud account, approves
  spending/access in the browser, pastes external keys privately, checks health
  and spend, and occasionally vibes small UI/copy updates inside guardrails.
- **Decision load & vibe:** Ultra-light, anxiety-free decision load—wants one
  friendly, crystal-clear choice at a time and the quiet delight of watching
  their app go live and stay healthy without cloud jargon or fear of breaking
  production.
- **Dealbreakers:** IAM role strings, OpenTofu resource addresses, or CLI flags
  as the main text of an approval screen or email; ambiguous browser pages
  missing app name, environment, cost, or effect; pasting API keys into chat or
  hunting through cloud consoles without a pre-filled link; unclear safety
  boundaries where one wrong click could wipe live data.
- **Questions in this persona's voice:**
  - "If I open this link from an email three days later, do I immediately know
    which app this is for, what it costs, and what clicking Approve will do?"
  - "Is there any word on this page I'd have to Google?"
  - "Could I accidentally break my live site or leak a password here?"
- **Realistic test scenarios:**
  1. Opening a browser review page for a database or backup plan and deciding
     confidently in under 30 seconds without asking the CTO to translate.
  2. Pasting a Stripe or SendGrid key on Hypervibe's local secret page via the
     pre-filled provider link, never touching chat or `.env`.
  3. Checking monthly spend or receiving a spend warning email and getting a
     clear, honest answer.
