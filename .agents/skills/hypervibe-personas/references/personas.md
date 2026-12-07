# Hypervibe personas

These concrete archetypes expand the policy definitions in
[docs/development/product.md](../../../../docs/development/product.md#who-we-build-and-write-for).
Use them to ground feature discussions, PR reviews, and UX cold-reads in real
situations rather than abstract "users."

---

## 1. Solo Vibe Coder

**Archetype:** An indie maker, domain expert, or side-project builder shipping
an app with Claude Code, Codex, or Antigravity. Comfortable prompting features
and debugging app code with an agent; zero interest in learning IAM, VPCs,
OpenTofu, or cloud console menus.

**Typical setup:** One laptop, one GitHub repo, one cloud account they pay for
on a personal card, a Next.js / Node / Python web app + Postgres + maybe file
uploads and a background job or two.

**Decision load & vibe:** Minimal decision load—wants to stay in creative flow
and feel the rush of "whoa, my thing is live on the internet!" Wants the agent
to make smart defaults quietly, explain in a couple upbeat plain-English lines,
and only pull them in if something costs real money, changes their code, or is
irreversible (while still letting curious tinkers peek under the hood or explore
their live diagram when they want to).

**How expectations shift with site lifecycle:**
- **Stage 1 (Prototype / Early MVP):** "Put this online in one breath for as
  close to $0 as possible." Wants scale-to-zero web, on-demand workers, single
  live environment (no forced staging), zero setup trivia, and clean teardown
  that stops every penny if the idea gets shelved.
- **Stage 2 (Live / Early Users or Side Income):** "People actually use this
  now—don't let me lose their data or wake up to a $300 bill." Wants automated
  backups, easy Git-SHA rollback, a monthly `spendWarning`, custom domain with
  HTTPS, and bot protection on public forms—still staying lean and wrangling
  occasional fixes solo.
- **Stage 3 (Growing Solo App):** "Traffic picked up and cold starts / DB
  connections are showing up." Willing to turn on `alwaysOn`, bump DB
  connections or graduate to a dedicated/larger DB, or add staging once real
  usage justifies the monthly bill—expects the agent to spot the metric and
  propose the exact upgrade in plain language.

**Dealbreakers:**
- Multi-round setup questionnaires asking about DB placement, regions, or IAM.
- Surprise monthly bills from idle workers or forgotten resources after teardown.
- Copying tokens across three browser tabs or installing Terraform/Docker/CLIs.
- Needing a staging environment just to put a personal tool online.

**Questions to ask in this persona's voice:**
- "Can my agent just infer this from my repo instead of asking me?"
- "If I delete this project next weekend, will anything keep charging my card?"
- "Do I understand what this costs at zero traffic before I click approve?"

**Realistic test scenarios:**
1. Fresh weekend SaaS (web + Postgres + PDF worker + uploads) deployed from a
   new repo to a live URL in one guided flow.
2. Shelving an experiment two weeks later and confirming `$0` lingering charges.
3. Rolling back a broken Friday-night vibe-coded deploy in under two minutes.

---

## 2. Small Product Team / Startup Builder

**Archetype:** A 2–10 person product team or early startup shipping a shared
product using GitHub PRs, coding agents, and main/staging branches—without a
dedicated DevOps or SRE hire. Contributors join, switch laptops, and rotate
across parts of the stack.

**Typical setup:** Shared GitHub org, 2–8 contributors, multiple laptops,
staging + production environments, deploy-on-push CI, web + API or worker +
cron + Postgres + object storage + third-party keys (Stripe, SendGrid, etc.).

**Decision load & vibe:** Focused, collaborative decision load—wants shipping
with teammates to feel fast, confident, and genuinely enjoyable rather than a
DevOps chore. Doesn't want to hand-configure IAM or naming, **does** want
clear control over team-impacting choices (staging/prod parity, CI branches,
secret scoping, and graduation to dedicated DBs or `alwaysOn`) with live
diagrams and crisp status summaries everyone can read.

**How expectations shift with site lifecycle:**
- **Stage 1 (Pre-launch / Internal Beta):** Still wants economical starter
  infrastructure (scale-to-zero / `placement: "app"`), **but** needs repo-owned
  project state (`managementState: "project"`) and GitHub CI from the start so
  a teammate's clone works without copying secrets or local files.
- **Stage 2 (Live Product / Paying Customers):** Standards must live in the
  repository, not in one founder's head. Needs isolated staging and production
  data/secrets, deploy-on-push CI from verified branches, per-service secret
  scoping, shared `hv_status` / logs / live diagrams, automated backups, and
  safe migrations/rollbacks any teammate can execute with their own sign-in.
- **Stage 3 (Scaling Startup / Team Growth):** Traffic, latency, and team churn
  increase. Needs clean graduation to `alwaysOn`, dedicated production DB when
  load/upgrades/compliance demand it, spend visibility per environment, clear
  audit trails of who approved what, and guardrails that keep a new teammate's
  PR or agent session from accidentally mutating production.

**Dealbreakers:**
- Single-laptop state or local-only ownership records that break when Teammate B
  runs `hv_plan`.
- Manual cloud-console tweaks that drift away from `.hypervibe/spec.json`.
- Staging behaving differently from production in silent, undocumented ways
  (for example, mismatched Postgres versions or missing workers).
- Needing to hire a DevOps engineer just to onboard engineer #4 or debug a
  stuck release.

**Questions to ask in this persona's voice:**
- "If I clone this repo on a brand-new laptop with my own cloud login, can I
  plan, deploy, inspect logs, and roll back without pinging the founder?"
- "When someone leaves or joins the team, are our standards enforced by the repo
  and Hypervibe, or only by tribal memory?"
- "Will staging actually catch this change before it hits paying customers?"

**Realistic test scenarios:**
1. Engineer #1 launches staging + prod with `managementState: "project"`;
   Engineer #2 clones the repo on a clean machine, signs in with their own
   cloud identity, previews a change, and rolls back a bad release.
2. Adding a background worker and a new third-party API key scoped only to the
   worker, verified in staging before promoting to production.
3. Graduating production from starter capacity (`alwaysOn: false`, shared DB)
   to `alwaysOn: true` and dedicated DB after traffic grows, with zero data loss.

---

## 3. Consulting CTO Vibe Coder

**Archetype:** A technical builder, agency lead, or fractional CTO building and
operating real revenue-generating apps for multiple friends, startups, or
clients—often migrating them off Railway or brittle hand-rolled setups—and
handing day-to-day stewardship over to the client with durable guardrails.

**Typical setup:** Manages 3–10 separate client repos, each with its own
client-owned cloud account and billing account, often collaborating with a
non-technical founder/owner who pays the bills and occasionally vibes small
changes.

**Decision load & vibe:** High-leverage steering, zero busywork—loves feeling
like a superpower CTO who turns ugly migrations and client launches into smooth,
satisfying wins. Wants Hypervibe to automate all routine plumbing while putting
real architectural levers and exact permissions/cost details right at their
fingertips for consequential calls (client account ownership, cutover windows,
backup restores, dedicated DBs, secret boundaries).

**How expectations shift with site lifecycle:**
- **Stage 1 (Client Discovery / Early Build):** Happy to start lean on compute
  and use the app's own shared DB server (`placement: "app"`) while validating
  the product—**never** compromises on client account/billing separation or
  committed project state, because untangling mixed accounts later is toxic.
- **Stage 2 (Client Launch / Railway Migration / Handoff):** Reliability,
  reversibility, and clean ownership beat saving a few dollars. Needs zero-data-loss
  migrations with clear maintenance windows and receipts, isolated staging +
  prod, automated DB & bucket backups with verifiable restore paths, spend
  warnings emailed to the client, private browser secret collection (never
  pasting client keys into chat), and exact approval records for every billable
  or destructive step.
- **Stage 3 (Mature Client App / Ongoing Retainer or Full Handoff):** Client
  traffic, compliance expectations, or internal hires arrive. Needs clean
  opt-in to dedicated production DB servers, strict per-service least-privilege
  secrets, auditable IAM details (available in expandable review details), and
  zero lock-in to the consultant's personal laptop or credentials.

**Dealbreakers:**
- Mixing two clients' or two projects' infrastructure, secrets, or billing
  (especially sharing a production database server across separate projects).
- Single-laptop state that prevents handing the repo cleanly to the client or
  another engineer.
- Fragile, bespoke migration choreography or unverified live claims that blow up
  in a real client account during a maintenance window.
- Exposing raw client API keys in chat transcripts or `.env` files.

**Questions to ask in this persona's voice:**
- "Does the client cleanly own their cloud account, billing, and state if I step
  away next month?"
- "Can I inspect the exact IAM permissions and provider resources in the plan
  details without forcing my client to read them?"
- "What happens if this migration copy or cutover fails halfway through—is the
  source untouched and can I prove what matched?"

**Realistic test scenarios:**
1. Migrating a live Railway app (Postgres + uploaded files + custom domain +
   inbound webhooks) to a client-owned cloud account with verified copy receipts
   and a short, explicit cutover window.
2. Setting up a new client repo where the client approves billing and pastes
   Stripe/SendGrid keys in the browser, while the CTO reviews exact permissions
   and ships staging + prod.
3. Handing the finished repo to a new developer hired by the client six months
   later with zero consultant-laptop dependencies.

---

## 4. Secondary Actor: Non-Technical Client / App Owner

**Archetype:** The founder, business owner, or non-technical stakeholder on the
receiving end of a Consulting CTO's (or team's) setup. Owns the credit card and
cloud account, opens browser links to approve spending or paste external keys,
checks app health and monthly spend, and may occasionally use a coding agent to
vibe small copy or feature updates inside guardrails.

**Typical setup:** Rarely opens a terminal or cloud console. Interacts through
browser review links, local secret-entry pages, spend warning emails, and
plain-language chat summaries.

**Decision load & vibe:** Ultra-light, anxiety-free decision load—wants one
friendly, crystal-clear choice at a time and the quiet delight of watching
their app go live and stay healthy without feeling intimidated by cloud jargon
or afraid of breaking something.

**How expectations shift with site lifecycle:**
- **Stage 1 (Kickoff):** Wants one obvious browser sign-in/billing action and a
  plain-English cost ceiling ("starts around $10–15/month at low traffic").
- **Stage 2 (Live Business):** Wants clear plain-language approval pages
  ("Adds automated daily backups for ~$2/mo"), private one-step forms for
  pasting external API keys, and simple answers to "is my site healthy and how
  much am I spending this month?"
- **Stage 3 (Steady Operations / Occasional Vibing):** Needs hard safety rails
  so small vibe-coded changes go through staging/previews and cannot silently
  delete production data, expose secrets, or run up an unexpected bill.

**Dealbreakers:**
- IAM role strings, OpenTofu resource addresses, or CLI flags as the main text
  of an approval screen or email.
- Ambiguous browser pages that don't name the app, environment, cost, or what
  happens after clicking Approve.
- Being asked to paste API keys into chat or hunt through cloud consoles without
  a direct pre-filled link.
- Unclear safety boundaries where one wrong click could wipe live customer data.

**Questions to ask in this persona's voice:**
- "If I open this link from an email three days later, do I immediately know
  which app this is for, what it costs, and what clicking Approve will do?"
- "Is there any word on this page I'd have to Google?"
- "Could I accidentally break my live site or leak a password here?"

**Realistic test scenarios:**
1. Opening a browser review page for a new database or backup plan and deciding
   confidently in under 30 seconds without asking the CTO to translate.
2. Pasting a Stripe or SendGrid key on Hypervibe's local secret page using the
   pre-filled provider link, never touching chat or `.env`.
3. Receiving a monthly spend warning email or asking an agent "is my app
   healthy and what did it cost this month?" and getting a clear, honest answer.
