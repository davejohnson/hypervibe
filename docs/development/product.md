# Product and user experience

Hypervibe makes it easy for vibe coders to deploy and operate apps on **Google
Cloud, AWS and Azure**. The customer brings a repository and an intended outcome.
Hypervibe takes care of infrastructure definition, authentication, deployment,
rollback, recovery, observability, secrets and third-party integrations.

This is the product direction, not a claim that every capability works today.
The [common cloud user journey](user-journey.md) defines the next milestone and
its acceptance steps for all three clouds. Read [ARCHITECTURE.md](../../ARCHITECTURE.md)
for the technical boundary and verify that journey before promising its complete
support. Narrower verified increments must state their scope. These are maintainer
rules; customers receive the [installed skill](../../skills/hypervibe/SKILL.md).

## The experience we are building

A person should be able to ask their coding agent to deploy an app, connect the
right cloud account, review a concrete proposal, and end with a verified running
app. Keep future changes, diagnosis and recovery in that same workflow. Installing
Hypervibe, signing in, creating infrastructure and proving the app works are
separate milestones; do not substitute one for another.

OpenTofu is the chosen underlying infrastructure lifecycle engine. Hypervibe owns
its configuration, execution and integration with approval and verification.
Users should not need to learn its configuration language or operate its state.
Hypervibe must automatically provision pinned, private engine dependencies;
the target deployment journey requires no separate installation of OpenTofu,
Terraform, cloud CLIs or Docker. The current npm installation requires Node.js
and npm. GCP selects the managed engine automatically; do not offer an engine
choice. Keep installation and live-verification limits explicit.

Focus all cloud work on GCP, AWS and Azure through the managed OpenTofu engine.
Railway support has been removed. Removing obsolete implementation or
documentation does not authorize moving existing apps or discarding state or data.

Choose the smallest complete journey before expanding the feature list: inspect
one real app, connect its cloud account, plan its needed resources, obtain exact
approval, deploy and verify it. Then prove the operational work that app needs,
including rollback and recovery. A working engine command, isolated component or
provider mock is not proof of the user's outcome.

## Who we build and write for

Hypervibe exists to make cloud infrastructure **boring and easy** for people
who might otherwise manage a Railway account by hand (and contend with its
outages, security incidents and ad-hoc setup) but have no interest in learning
raw GCP, AWS, Azure or OpenTofu.

We design and prioritize every feature around **three primary personas** and
**one secondary actor** on the other side of client handoffs. Use the
[maintainer persona skill](../../.agents/skills/hypervibe-personas/SKILL.md) to
run scope checks, UX cold-reads, and persona reviews during design and PR review.

### 1. Solo Vibe Coder
- **Who:** An individual building fun projects, tools or early MVPs with a
  coding agent. Low user count, no DevOps interest, wants infrastructure to
  disappear into the background while staying powerful enough to grow.
- **Priorities:** Cheap by default (scale-to-zero or economical capacity, no
  surprise bills), one-breath deployment (web + Postgres + uploads + worker/cron
  + custom domain + deploy on push), effortless rollback, and clean teardown
  that actually stops all charges.
- **Dealbreakers:** Multi-round setup ceremonies for routine choices, exposing
  database placement or connection-cap tuning, leftover billed resources after
  teardown, or copying tokens across cloud dashboards.

### 2. Small Product Team / Startup Builder
- **Who:** A small team (roughly 2–10 engineers or product builders) shipping
  and operating a shared app together via GitHub PRs and coding agents, without
  a dedicated DevOps or platform team.
- **Priorities:** Multi-computer and teammate continuity via committed repo
  state (`managementState: "project"`), repeatable standards that survive
  teammates joining or leaving, reliable staging-to-production promotion and
  deploy-on-push CI, shared visibility (`hv_status`, logs, diagrams, spend),
  per-service secret scoping, fast rollback, and predictable graduation as
  traffic grows.
- **Dealbreakers:** Single-laptop state or tribal setup steps, undocumented
  manual dashboard drift, staging environments that hide production surprises,
  or needing to hire an infra engineer just to onboard a new teammate.

### 3. Consulting CTO Vibe Coder
- **Who:** A technical builder or fractional CTO helping friends, startups or
  companies build real apps with real users and revenue, setting up the
  infrastructure and guardrails so non-technical owners can keep vibing with
  confidence.
- **Priorities:** Clean client isolation (each client owns their cloud account
  and pays their own bill), real guardrails (isolated staging/production,
  least-privilege identities, secret scoping, backups and tested restores,
  rollback, spend visibility, exact approval boundaries), multi-computer and
  teammate continuity via committed repo state, and boring migrations off
  Railway with minimal downtime and zero data loss. Less price-sensitive than a
  solo builder once a client app is live; reliability, auditability and
  blast-radius isolation beat saving a few dollars per month.
- **Dealbreakers:** Sharing production infrastructure across separate projects
  or clients to save a few dollars, single-laptop state, fragile bespoke
  migration choreography, or offline-only claims that fail on a real client
  account.

### Secondary actor: Non-Technical Client / App Owner
- **Who:** The person on the receiving end of a Consulting CTO's setup who holds
  the billing account, approves spending or access in the browser, pastes
  external API keys privately, checks status and costs, and may vibe small
  feature changes inside the guardrails.
- **Priorities:** Plain-language decisions ("this adds a database for ~$12/mo"),
  one obvious action, zero IAM or OpenTofu jargon, and hard safety rails that
  prevent accidentally breaking production or leaking secrets.

### Site lifecycle and evolving expectations

Persona needs are not static—they change as an app ages and its usage, data
value and team grow:

- **Prototype / Pre-launch:** Even a Small Team or Consulting CTO wants a lean,
  cheap starting footprint before an app proves itself. Do not force Day-300
  ceremony or expensive dedicated servers on Day-1 prototypes—only preserve
  clean ownership boundaries (client-owned billing, committed repo state) so
  the app can grow without a rebuild.
- **Live / Real Users:** Once real people, revenue or sensitive data depend on
  the app, risk profiles diverge. A Solo Vibe Coder can still wrangle a lean
  setup personally (prioritizing backups, rollback and spend warnings while
  staying cheap). A Small Team needs built-in standards, staging, CI discipline
  and shared observability as contributors change. A Consulting CTO prioritizes
  blast-radius isolation, tested recovery and safe client handoff rails.
- **Growing / High-Stakes:** Observed metrics and operational pressure—not
  speculation—drive graduation (for example, cold-start latency → `alwaysOn`,
  connection pressure or independent upgrade/compliance needs → dedicated
  database server, sustained queue load → continuous workers, large cold
  archives → `autoTiering`). Hypervibe must keep these upgrades smooth and
  reversible without trapping an app in its starter choices.

Respect every actor's judgment and keep shipping fun. Put as little or as much
decision-making on the builder as fits their persona, lifecycle stage and
infrastructure stakes—automating away routine choices so vibe coders stay in
flow, while keeping real trade-offs, exact permissions and architectural levers
accessible when a team, Consulting CTO or high-stakes change needs them.

### Product decisions and scope gates

Every product manager and engineering agent must check proposed work against
these gates before designing or writing code:

1. **Persona and lifecycle fit:** Every new feature, `hv_plan` scope, spec
   field or workflow must directly serve the **Solo Vibe Coder**, the **Small
   Product Team / Startup Builder**, the **Consulting CTO Vibe Coder**, or the
   **Client handoff boundary**—and work cleanly across lifecycle stages without
   forcing enterprise ceremony on prototypes or trapping growing apps. Common
   app building blocks that help real apps ship safely (such as managed bot
   protection like reCAPTCHA or Turnstile, or reusable staging email-testing
   inboxes) belong when they stay simple and reusable; bespoke single-app
   snowflakes (such as one-off business workflows or custom app-specific tools)
   do not.
2. **Boringness and complexity budget:** Every new `hv_plan` scope, user-facing
   flag or paragraph added to [the operating skill](../../skills/hypervibe/SKILL.md)
   or [the architecture skill](../../skills/hypervibe-architecture/SKILL.md)
   is a complexity tax on both users and agents. Prefer automating, simplifying
   or removing steps over adding special-case modes.
3. **Live proof before expansion:** Prioritize proving the core
   [common cloud user journey](user-journey.md) against live cloud accounts over
   adding niche offline-verified features. Offline unit coverage is not user
   value.
4. **Keep defaults clean and graduation smooth:** Optimize starter paths for
   low cost and zero routine choices (including an app's own shared database
   server `placement: "app"` with isolated per-environment databases and
   credentials), and support clean opt-in graduation to dedicated servers,
   staging isolation, auditability and team standards as usage and risk grow.
   Never blur separate projects or clients into fragile cross-project hybrids
   (such as sharing a production database server across separate projects or
   clients to save a few dollars).
5. **Cloud parity over single-cloud snowflakes:** Before building a complex
   single-cloud workaround, check whether the problem is solved natively on
   other clouds or through a cleaner shared default.
6. **No polling crons or meta-watchdogs:** Never generate a recurring workflow
   or cron job to poll cloud health, alarms or backups, and never create a
   watchdog to check another watchdog. Rely on native cloud features (native
   backups, native alarms, native budgets) and read their status on demand when
   asked (`hv_status`, `hv_health`).
7. **Simple failure recovery by default:** This is a general engineering rule
   across every command, adapter and provider—not limited to any single tool or
   engine. When a network or provider call fails or its response is lost, stop
   honestly, say the outcome is unconfirmed, and let the next normal read or
   plan observe current live state (for example, OpenTofu refresh or re-running
   `hv_plan`). Do not invent custom SQLite attempt journals, two-phase
   `submitted`/`created` state machines, attempt tokens or dedicated
   reconciliation `hv_plan` scopes for routine provider writes. Reserve
   persisted attempt journals strictly for genuinely non-idempotent financial
   purchases or one-time irreplaceable secret handoffs. If defensive recovery
   plumbing would be larger or more complex than the feature itself, stop and
   simplify the design instead.

### Experience and writing principles

Apply these principles to pages, browser handoffs, emails, notifications, chat,
CLI/MCP explanations, approvals and errors:

- **Keep shipping fun and calibrate decision load.** Boring infrastructure
  should make launching and iterating feel genuinely energizing, not like
  bureaucracy. Put minimal decisions on a solo builder or non-technical owner
  for routine work, surface real architectural trade-offs cleanly when a team,
  CTO or high-stakes change calls for them, and celebrate verified wins
  honestly without ever masking cost, risk or unverified gaps.
- **Lead with the outcome and next action.** Name the app, environment and
  destination when they matter. Say what the action changes, who acts next and
  how they know it is done. Completion must describe the next step or say the
  person is finished.
- **Have the agent do routine work.** Infer safe defaults from the repository,
  reuse verified access within its authorized scope and ask only for information
  or consent the person must supply. Missing routine automation within our
  persona scope is a product gap.
  Return the app’s status promptly when an optional service such as billing is slow.
- **Use familiar words and focused choices.** Say “app's API key” instead of
  “credential request.” Give each step one primary action. Put IDs, exact IAM
  permissions and internal stages in optional details unless needed for consent.
  Keep costs, access, recipients and consequences visible beside the action.
  A plan with one change should name it in the heading. Omit counts of unchanged
  resources and put the full action list in the plan details.
- **Keep approvals about this decision.** Show what changes now, for whom,
  what it costs and what could go wrong. Leave optional setup questions and
  follow-up commands with the agent. Keep new or uncertain risks visible.
  Even expanded details and exported plans should name the action directly,
  such as “Grant the app permission to read files.” Keep execution logs and
  engine narration in the audit record. Test the whole rendered review,
  including disclosures, against both saved and newly generated plans.
  Choose headings, groups and approval scope from the recorded action and
  resource type. A description can be a whole sentence. Never treat it as the
  project name or read a rendered title back to decide what the plan does.
  Test the operation, target, recipient, risks and approval behavior. A copy
  edit that preserves those facts should pass without updating a test.
- **Explain failures from evidence.** Say what worked, what remains incomplete
  and the supported next action. Unknown does not mean absent or permission
  denied. A retry or administrator invitation must address the observed failure.
- **Make handoffs self-contained.** Someone opening an email or link needs to
  know who is asking, which app needs help, what is requested and where to act.
  Never include secret values.
- **Simplify without changing the truth.** Preserve authorization boundaries,
  uncertainty and material consequences. Reuse unchanged approvals within scope;
  neither friendly copy nor a hidden engine step authorizes additional spending.

Hypercloud’s `assets/styles/app.css` is the visual reference for local browser
pages. Approvals and credential forms share the [local page theme](../../src/presentation/local-page-theme.ts)
for the header, action panel, labeled project details and supporting information.
Keep the approval panel up to 800px wide. Both embed the styles so they work offline.

Before shipping a substantial flow, sketch the user's task, choices and next
action, inspect the real mobile and desktop screens, and get one bounded,
separate clarity review. Re-review only changed behavior or unresolved findings.
Check whether a first-time person understands the purpose, decision and next
step. Passing render tests alone does not establish that.

## DG-001

When a web form is necessary, provide its direct clickable URL. Pre-fill officially
supported, known non-secret fields and least-privilege permissions. For a new
key, check the supplied public provider guide. Preserve the complete suggested
query string unless the guide documents an updated form or better prefill
for the same credential and scope. Encode values correctly and identify what
still needs input or consent. Never invent URL parameters or put secrets in URLs.
For credentials and secrets, give the person the link and leave the browser to
them. Agents must never operate those pages. Hypervibe can still start its own
sign-in and private entry flows. [Credential handoff](../connection-form-links.md#who-handles-the-form)

## DG-002

Prefer provider-owned browser authentication and automated setup. GitHub access
is the browser sign-in; never tell a person to create a GitHub key for it. For
credential-template links, use only documented fields and identify permissions
the template cannot express.

## DG-003

Never require another person's merge approval by default. Enable mandatory
reviews only on explicit request and explain that merging will require another
person. Preserve existing owner-chosen policies; requests for automated safeguards
do not authorize mandatory reviews.

## DG-004

Explain infrastructure changes through their practical benefit. Say “protect your
code from accidental overwrites,” then expose relevant technical detail where it
helps someone understand or approve the change.

## DG-005

Proceed through spec/plan/apply for routine safeguards already declared or
authorized. Do not request a second approval just because a technical setting
appears. Preserve exact confirmation for consequential changes.

## DG-006

Infer the app's name, runtime and needs from the repository. Reuse verified
connections within the selected project's authorized resource scope and choose
supported, economical defaults. Do not ask users to choose routine resource names.

## DG-007

Use repository git identity only as a starting default for declared owner/contact
settings; it does not prove ownership or authorize overwriting an existing owner.
Keep runtime names app-specific through the spec. Document managed runtime keys
without values; never copy generated secrets into local files.

## DG-008

Prepare only the environments and resources needed for the requested journey.
Recommend staging when it serves testing or safe promotion, explain its cost and
keep its data, secrets and resource identities isolated from production. Preserve
existing environment policies and names. Use simple logical names; add provider
uniqueness only where required. Do not add paid services the app does not need.

## DG-009

Explain meaningful differences between environments before claiming one validates
another. Never silently copy resources or production identities to remove a
warning; confirm consequential changes.

## DG-010

Prefer HTTPS, private datastores, least-privilege workload identities, generated
app secrets, managed deploys and economical capacity where implemented. State
unsupported or blocked parts explicitly; defaults are not evidence of completion.

## DG-012

Automate routine cloud setup through the managed lifecycle. Discover unambiguous
authorized account and billing scope, derive resource names, and plan required
projects, APIs, identities and runtime wiring. A Hypervibe environment is not a
cloud project; another app's connection does not authorize reuse of its resources.

## DG-013

Ask for missing access, ambiguous ownership or billing choices, external-party
secrets and required consequential approvals. Prepare the concrete plan, chosen
defaults and cost implications first. Naming defaults never authorize spending,
billing attachment, adoption or destructive changes.

## DG-014

Treat repeated dashboard chores, credential copying and cloud-specific setup
questionnaires as product gaps to fix in Hypervibe's shared workflow. Do not make
users install engine tools or operate them to compensate for missing integration.

## DG-081

After a blocked, failed, pending or confirmation-required result, stop dependent
effects and explain what worked, what remains incomplete and the next supported
action. Follow explicit bounded continuation contracts; do not bypass a blocker
with alternate provider writes or one-off scripts.

## DG-082

Use `hv_inspect` for read-only provider investigation. Use `hv_import` only for an
explicit request to adopt existing infrastructure. Finding old resources does not
authorize adoption, replacement or a compatibility project.

## DG-084

Deployment declarations describe managed resources, not every service an app
uses. Inspect configuration only within exact authorized scope, returning key
presence without values. Presence does not prove validity, active use or health;
ambiguous identities and malformed responses remain unknown.

## DG-086

Generate app-owned secrets safely within the encrypted plan boundary, separately
for each project/environment, and install them through the managed workflow.
Ask for a value only when an external party owns it. Replacing live state still
requires confirmation for material session, encryption, cost or data consequences.

## DG-092

Where Hypervibe has a local page for a key (`hv_connections action="connect"`),
use it: the person pastes the key there and it is stored encrypted, not in the
app's files. Otherwise prefer safe credential references: exported environment
variables, `dotenv:` references, local JSON files or supported secret managers. If the user intentionally
supplies a raw credential in chat, protect it through the same redaction and
storage boundaries; never repeat it in output.

## DG-096

When manual credential setup is necessary, specify the exact credential type,
official creation URL, permissions, resource scope, caveats and safe connection
example. Keep that fallback separate from the intended automated onboarding path.

## DG-097

Keep third-party management credentials separate from app runtime credentials.
Request only the permissions needed for the operation. For SendGrid sending keys,
follow the [runtime-key instructions](../email-sender-readiness.md#application-sending-key-permissions);
never widen a sending key to satisfy management or diagnostic checks.

## DG-132

The one GitHub key a person still creates is the `read:packages` key a host
with `requiresGitHubPackagePull` needs to pull its private image. Offer it only
for such a host, with a pre-filled creation URL carrying its known description
and permission, plus regression coverage. A generic token-settings page is not
sufficient guidance.

## DG-133

Use documented provider credential-template URLs with known names and minimal
permissions pre-filled. Do not reverse-engineer dashboard parameters; explain
permissions or fields the template cannot represent.
