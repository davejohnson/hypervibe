# Hypervibe macOS Companion

**Status:** Rev 8, bundled agent guidance and contextual connection setup
**Shape:** A menu bar app in `apps/macos/`. Chat remains the general control plane. The app provides ambient status, resource topology, notifications, plan review, and one narrow production-deploy action through existing Hypervibe commands.

Rev 4 deliberately removes the companion read-model database. Hypervibe already has authoritative repo specs, local history, bindings, and live provider observation. The app should ask Hypervibe for those views through its existing local MCP process, retain only a small disposable cache, and never become another infrastructure state owner.

## Product boundary

The companion answers:

- Which projects on this Mac should I watch?
- What services and resources does each environment intend to have?
- Which provider is each resource on?
- Which external apps and providers are connected locally?
- Which public bound endpoints respond, even when this Mac has no provider
  credentials?
- Is the last live observation current, in sync, drifted, blocked, partial, or failed?
- What recent plan or apply needs attention?
- Can I review and start the already-declared production deployment from this Mac?
- How do I make this project's Hypervibe MCP available to Claude or Codex
  without separately installing Node.js or editing configuration files?

It does not:

- edit desired state;
- mutate provider resources directly;
- read Hypervibe's SQLite schema;
- store infrastructure bindings, specs, credentials, or secret material as authoritative state;
- replace chat for general lifecycle decisions or desired-state editing;
- invent progress that Hypervibe has not reported.

## State ownership

| State | Owner | Companion behavior |
|---|---|---|
| Desired infrastructure | `.hypervibe/spec.json`, with SQLite as local cache/history | Read through Hypervibe |
| Provider identity bindings | `.hypervibe/bindings.json` and current local state | Read through Hypervibe |
| Live infrastructure | Provider APIs observed by `hv_status` / `hv_plan` | Display the latest response with freshness |
| Public endpoint reachability | The bound public URL plus `hv_health` | Check directly and display separately from provider drift |
| Plans, runs, receipts | Hypervibe SQLite | Read through `hv_runs` |
| Credentials and encrypted plan inputs | Hypervibe secret/plan storage | Accept only in an in-memory form, send once to `hv_connections`, then discard |
| Repositories watched on this Mac | Companion app | Store repo bookmarks/paths |
| UI preferences and acknowledgements | Companion app | Store locally |
| Last sanitized UI snapshot | Companion app | Disposable cache only |

The companion cache can always be deleted and rebuilt. Losing it must not change infrastructure or prevent Hypervibe from operating.

## Architecture

```text
┌───────────────────────────────────────┐
│ Hypervibe Companion (SwiftUI)         │
│                                       │
│ ProjectRegistry                       │
│ - repo path                           │
│ - Hypervibe executable                │
│ - optional HYPERVIBE_DATA_DIR         │
│ - refresh preferences                 │
│                                       │
│ SnapshotCache                         │
│ - strict, sanitized app models        │
│ - timestamps / errors                 │
│ - notification acknowledgements       │
│                                       │
│ McpClient                             │
│ McpHostConfigurator                   │
└──────────────────┬────────────────────┘
                   │ bundled launcher, stdio
                   │ cwd = configured repo
                   ▼
┌───────────────────────────────────────┐
│ Existing Hypervibe MCP + Node runtime │
│ bundled inside the app                │
│ hv_spec / hv_status / hv_health       │
│ hv_runs / hv_connections / hv_deploy      │
│ hv_ci_status / hv_ci_trigger              │
└───────────────┬───────────────┬───────┘
                │               │
                ▼               ▼
      repo spec/bindings   local DB + provider APIs
```

There is no companion server, listening port, shared companion database, projection, trigger, or startup rebuild.

The distributed app launches its bundled Hypervibe executable over stdio using
a bundled, pinned Node.js runtime. Each project session uses that project's
repository as `cwd` and its configured `HYPERVIBE_DATA_DIR`, if any. The
launcher and repo arguments are absolute paths; nothing is resolved through a
GUI process's assumed shell `PATH`, and the app never runs `@latest`.

The bundled MCP reports the version from its copied `package.json` in the MCP
initialize handshake. The Companion's MCP client identity
comes from the app bundle's `CFBundleShortVersionString`. The current combined
release pipeline intentionally assigns both artifacts the same `vX.Y.Z`
release number, but neither runtime identity is hardcoded or borrowed from the
other process.

Source-tree development builds retain the explicit executable and argument
fields for local testing. A distributed build automatically migrates existing
companion project entries to its bundled launcher.

## Distribution and MCP-host onboarding

The shipping artifact is a conventional drag-to-Applications DMG. The app
bundle contains:

- the SwiftUI companion;
- a small native restart helper used only after an update is fully staged;
- a small native `hypervibe-mcp` stdio launcher;
- the built, existing Hypervibe TypeScript server and production dependencies;
- the server's required templates and canonical Hypervibe skill;
- a pinned Node.js runtime and its license;
- Hypervibe and included dependency licenses.

The launcher changes to the configured project root, applies an explicit
`HYPERVIBE_DATA_DIR` when present, and then replaces itself with the bundled
Node/server process. It does not proxy MCP messages, listen on a port, add
lifecycle behavior, or write to stdout before the MCP handshake.

The companion holds a user-scoped advisory process lock for its lifetime.
Launching another packaged or development copy activates the existing process
and exits before showing a second menu bar item.

On its first launch from a stable Applications path, the packaged companion
registers the main app with `SMAppService` so it opens after future user
sign-ins. The actual registration and approval status remains owned by macOS;
Hypervibe stores only whether it has performed the one-time default setup. A
Settings toggle can unregister or restore the login item, surfaces denied or
approval-required states honestly, and opens the system Login Items panel when
approval is needed. Development builds never register themselves.

The companion compares its bundle version with the latest published release
from `davejohnson/hypervibe` on GitHub. A newer stable release is eligible only
when it contains the exact DMG name for the running architecture and GitHub
provides a SHA-256 asset digest. **Restart and Update** verifies that digest,
the mounted app's bundle id and version, and its code signature before copying
anything beside the installed app. A separate native helper waits for the
companion to exit, swaps the staged bundle using a rollback copy, and reopens
the app. It restores the previous bundle if replacement or relaunch fails.

On first launch with no registered projects, the companion opens onboarding
automatically. The user chooses a repository and one or more coding agents in one
flow. Hypervibe registers the repo even when no spec exists, updates the
selected host configuration, and ends with a restart instruction and starter
prompt. The first chat determines the user's actual task; it may inspect an
existing spec or initialize one with `hv_spec`.

There is no operator/contributor role picker. Provider access is
operation-scoped, not a permanent UI identity. Solo users retain the complete
dashboard and variable controls, while a collaborator without provider
credentials can still see repository-backed intent and public endpoint health.

From onboarding or Settings, a user can connect all registered projects to:

- Antigravity via `~/.gemini/config/mcp_config.json`
- Claude Desktop via
  `~/Library/Application Support/Claude/claude_desktop_config.json`;
- Codex and ChatGPT desktop surfaces via `~/.codex/config.toml`.

The configurator merges Antigravity and Claude Desktop JSON and uses UUID-scoped marked blocks in
Codex's TOML. It preserves unrelated settings, writes atomically, retains
existing file permissions (or uses `0600` for a new file), and creates a
one-time sibling backup before editing an existing configuration. Malformed
or structurally ambiguous host configuration is reported and left untouched.
Each project receives a distinct server name and explicit project-root
argument. Antigravity registrations use the checkout name and project ID so a display-name edit keeps the same server. Reconnecting updates the registered data directory. Removing a project removes its managed entries. Desktop clients must
be fully restarted after changes.

This is onboarding around the current MCP, not a second server implementation.

Antigravity and Codex setup also invoke the bundled launcher's existing skill-only
installer. The shared TypeScript implementation owns skill hashes, installation
receipts, and safe upgrades; Swift does not duplicate those rules. A read-only
check reports missing, current, outdated, custom, or unavailable guidance
separately from MCP registration. Settings can explicitly install/update owned
guidance, and preserves a custom skill while keeping MCP usable. Claude Desktop
remains MCP-only. The terminal-client installer continues to serve Claude Code
and OpenCode.

Connection forms obtain provider and known project context through MCP. Their
links come from read-only `hv_connections action="describe"`, refreshed when
the selected provider or scope changes. An obsolete response must not replace
the current selection. Swift preserves URLs verbatim and never recreates
provider query-string rules. Declared bootstrap/local-setup capabilities lead
to a concrete chat handoff; importing credentials the user already has remains
an explicit option. Reading guidance does not initialize a project or resolve
credential values.

The Rev 8 regressions challenged three assumptions: MCP registration alone
completes agent setup, generic provider discovery is enough for scoped forms,
and a two-tool handshake establishes a complete app bundle. Missing skill
installation, missing contextual token fields, an adopting identity read, and
an omitted runtime template each produced observed failures before correction.
The shared URL fields follow the [provider form contracts](connection-form-links.md).
Swift tests exercise isolated native subprocesses, and the package smoke
executes the actual bundled launcher. Shared MCP tests prove that guidance
does not resolve credentials or adopt state.

On 2026-10-24, final validation passed 145 focused Node tests, all 66 native
Swift tests, typecheck, and the configured Node runtime smoke. The local arm64
DMG built from the corrected sources passed its bundled-launcher smoke
(version, 23 tools, full guidance, complete links and isolated skill install)
and code-signature verification. This is an ad-hoc local build, not a notarized
public release, an Intel build, an authenticated provider-form test, or proof
of interactive UI behavior. Release remains a separate clean-batch gate;
the contemporaneous production dependency audit reported four high findings.

## Why not read SQLite directly?

The database is an internal implementation detail. Reading it from Swift would couple releases to table and JSON layouts, expose encrypted or provider-specific payloads unnecessarily, and encourage a second interpretation of lifecycle state.

Materializing `companion_*` tables avoids some read coupling but creates a worse problem: every relevant Hypervibe write must also maintain the projection correctly. That adds migration, trigger, transaction, repair, compatibility, and failure behavior to a working MCP merely to reproduce data it already owns.

The MCP process is already the local authority and compatibility boundary. Use it.

## Companion-owned storage

The app stores only machine- and UI-specific state under its Application Support container.

### Project registry

Each entry contains:

- stable companion UUID;
- display name;
- repository root path or security-scoped bookmark;
- bundled Hypervibe launcher path (or an explicit executable in development);
- optional Hypervibe data directory;
- enabled environments, if the user narrows the default;
- refresh interval and scheduling opt-out;
- legacy environment selection, ignored when opening a project.

The repository path is necessary because repo-backed specs and bindings are resolved relative to `cwd`. The data directory is explicit because a GUI app does not reliably inherit shell environment variables.

Adding a project validates:

1. the directory exists;
2. it is a git worktree root or can resolve to one;
3. the configured executable completes the compatibility handshake;
4. when `.hypervibe/spec.json` exists, Hypervibe can parse it.

The registry records readiness as unknown, uninitialized, or initialized.
Missing `.hypervibe/spec.json` is a valid uninitialized project, not a setup
failure. A legacy single-project SQLite cache must not make an unrelated
repository appear initialized.

### Snapshot cache

The cache contains strict app models only:

- project and environment names;
- resource kind, name, desired provider, and relationship labels;
- observation result, drift count, blockers, warnings, and timestamps;
- for each waiting change, its resource, Hypervibe's stated reason, and the
  names of the settings that differ (never their old or new values);
- recent run identifiers, kinds, terminal states, and safe error summaries;
- sanitized plan-review fields when available.

It never stores:

- specs wholesale;
- environment variable values;
- encrypted plan fields;
- connection records or credential references;
- raw provider payloads;
- database connection details;
- arbitrary run metadata or receipts.

The app may also show the provider, scope, status, and last-verification time
returned by `hv_connections`. Those connection summaries and the safe
provider form catalog are session-only and are not written to the snapshot
cache.

Preferences can use `UserDefaults`; repository bookmarks, registry entries, acknowledgements, and cached snapshots can use a small app-owned JSON or SwiftData store. Keychain is reserved for app secrets if the app ever acquires any; v1 should not.

## Building the UI view

The app derives its view from current Hypervibe responses rather than mirroring server state.

### Session handshake

On launch and after executable changes:

1. Start Hypervibe in the configured repo and data-directory context.
2. Complete the MCP initialize handshake, which confirms the package version;
   SQLite migrations have already run during server startup.
3. If no repo spec exists, mark the project ready for chat and stop the status
   refresh without treating it as an error.
4. Otherwise call `hv_spec`, `hv_status`, `hv_health`, `hv_runs`, and
   `hv_connections`.
5. Disable refresh actions if startup, the handshake, or status inspection
   reports an incompatibility.

The initialize handshake, tool discovery, and every MCP tool call are bounded.
An exited or nonresponsive runtime ends the refresh with targeted guidance,
preserves the last successful snapshot as stale, and must never leave the UI in
an indefinite observing state.

### Cloud accounts on this Mac

Opening the menu (at most every five minutes) or clicking refresh calls
`hv_connections view="cloud-accounts"` through the bundled server with a
temporary data directory and no repository. The hosting row shows the cloud's
logo and the default identity available to that process. A missing sign-in
and a failed lookup have different labels. The identity says nothing about
access to a specific deployment target: the row's light reports the
project's own connection. Without a project cloud, list the signed-in clouds.

### The project's own cloud sign-in

Each refresh also reads `hv_connections view="sign-ins"` for the project: for
each cloud, the account the project chose on this Mac and whether its saved
sign-in is signed in, needs a sign-in or has no account chosen. The read uses
the saved record only and never contacts a cloud or opens a browser.

- The account line shows the project's chosen account. With none chosen it
  shows this Mac's default identity, labelled "(this Mac)".
- A cloud that needs a sign-in marks its environment tabs amber and takes the
  top slot with "Sign in to <cloud>" and one button, ahead of everything
  except a site visitors cannot reach: without the sign-in Hypervibe cannot
  look. The button calls `action="login"` and keeps the session open until
  the browser sign-in ends, because that session serves the page.
- A signed-in account has a sign-out icon beside it (`action="logout"`). It
  deletes the saved sign-in on this Mac and keeps the account choice.

### Provider connection management

**Add or manage connections** opens the list first. Keep load failures and
retry controls in view. Offer **Add Connection** when there are providers to
choose from, and keep saved connections visible even if the provider list is
missing. The chooser has a **Cancel** button outside the scrolling list and
can be dismissed with Escape.

**Details**, Settings and Quit stay in the bottom bar. Update status appears
there only when an update is available, installing or its check failed.

Connections are explicitly project-scoped because each configured project can
use a different `HYPERVIBE_DATA_DIR` and therefore a different Hypervibe
connection store. The companion opens a short MCP stdio session in that exact
project context for each list, add, verify, or remove operation.

`hv_connections` returns provider guidance plus a provider-neutral
credential-field description derived from each adapter's Zod schema. The app
uses that description to render forms without provider-name branches. Older
executables that do not return field descriptions fall back to
`credentialsRef` entry.

All mutations call the existing `hv_connections` tool:

- add passes either an in-memory credentials object or a `credentialsRef`;
- verify rechecks the stored provider connection;
- remove deletes the selected provider and scope after confirmation.

Credential values exist only in SwiftUI form state and the one MCP tool call.
They are cleared on success or dismissal, never logged, cached, added to the
project registry, or written to app preferences. Hypervibe remains responsible
for validation, encryption, verification, audit history, and storage. If add
saves credentials but verification fails, the app refreshes the list, shows the
failed stored connection, and presents Hypervibe's remediation hint so the user
can replace, verify, or delete it.

### Topology

Call `hv_spec` and map only canonical desired-state fields:

- environment;
- hosting provider;
- services, workload kind, public/private intent, and health path;
- database provider;
- storage names;
- domain;
- delegated-secret declarations.

This is enough to render relationships such as:

```text
staging
├── api            Cloud Run
├── worker         Cloud Run
├── primary-db     Railway Postgres
│   ├── used by api
│   └── used by worker
└── documents      Amazon S3
    └── injected into api
```

The companion infers conventional relationships from the desired spec. Live
service URLs and provider status come from `hv_status`; `hv_spec` does not
duplicate observed infrastructure or local bindings.

### Public endpoint health

For each public web service in the selected environment and in every
production environment, call `hv_health` with `publicEndpointOnly`. Other
environments are not called, because a request wakes a sleeping app; they
report what the cloud says ("Running") instead of "Live". Core resolves that service's own binding, without
falling back to a shared hostname or checking deployments across the project.
Missing checks appear as unchecked and failed responses as down. For each result
retain only service name, sanitized URL, success, status, latency, and check
time. Discard response bodies, headers, cookies, and arbitrary error payloads.

This is deliberately separate from `hv_status`. A successful HTTP check proves
that a public endpoint responded; it does not prove provider identity,
configuration convergence, or absence of drift. Without the provider
connection, exact drift remains blocked or unverified and must be handled by
the person who controls that provider.

### Live status

Call `hv_status` for every environment, the selected one first, so each
environment tab has a state without being opened. An environment that has
handed its address on is skipped. Activity and local runs stay with the
selected environment. Its response is the source for:

- verified versus unverified;
- in-sync versus drifted;
- drift actions and unmanaged resources;
- blocked connections and input requirements;
- deploy-source state;
- provider warnings.

The app records both the last attempt and the last successful response locally. A failed refresh does not make an old successful result fresh.

OpenTofu status has a separate response contract: it reports the engine and worker
observations without claiming infrastructure drift was checked. The companion
shows that limitation and directs chat to `hv_plan scope="infrastructure"`.
Configured worker instances, pending work and wake-up checks remain distinct from
application health. Missing worker observation stays unknown; zero configured
instances for an on-demand worker does not mean the app failed. Current core
responses are captured by the ordinary TypeScript contract test and decoded by
the macOS Swift contract check.

The UI shows **In sync** only when:

- the latest refresh succeeded;
- Hypervibe reports a verified observation;
- Hypervibe reports no drift or blockers;
- the snapshot is within the configured freshness window.

Label partial, unverified, failed, blocked and stale results in words.

### Runs and plans

The selected environment shows public health, failed workloads, firing alarms,
overdue backups and any configured monthly spending warning reached by reported
charges. GitHub Actions billing is a separate account report, read on demand.

Filter `hv_runs action="list"` to the chosen environment for local history. For GitHub
projects, `hv_ci_status include=["activity"]` reads a bounded sample of recent
merged pull requests, releases and tests. Match release push runs by exact merge
commit only. A manual dispatch can promote a different revision. Show who
merged only when GitHub identifies them. Keep GitHub activity in memory and
preserve service health if either activity source is unavailable.

For tests, use default-branch pushes and scheduled tests among the last 50 repository runs.
Recognize enabled Hypervibe test checks and workflow files named `test`
or `tests`, optionally prefixed with `unit-`, `integration-`, `e2e-` or
`run-` (also underscores), plus workflows whose names end in the word
“tests”. Group by workflow ID and trigger. Compare pushes with the default
branch tip and show the latest scheduled run separately. Order by creation time so a late finish on an
older revision cannot supersede the current result. A failed or blocked run
keeps the menu bar indicator on until that workflow passes within the observed
history. Keep tests separate from site availability and deployment history.
Show unavailable when the branch or runs cannot be read and distinguish a
successful read with no matching runs.

Use `hv_runs action="get"` only through a strict decoding allowlist. Unknown
fields are discarded before caching.

Before chat-created plans are rendered in detail, harden the existing `hv_runs get` review response so it returns a purpose-built sanitized plan preview and omits all encrypted inputs and arbitrary provider metadata. This is the one likely MCP refinement for plan review. It should be:

- read-only;
- additive or output-hardening only;
- independent of `hv_plan` persistence and `hv_apply`;
- backed by secret-sentinel contract tests.

Do not add a companion projection to `hv_plan`. If composing the existing calls proves too slow or chat-oriented, a single read-only snapshot operation can be considered later. Its implementation must derive data on demand and must not create new state.

## Refresh and action boundaries

On launch, check the selected project first and leave the others for the
automatic background schedule (about every 15 minutes, optional in Settings).
Opening the menu or selecting another project refreshes the project if its last
attempt was more than two minutes ago. Manual refresh checks it immediately.

Use the enabled environment list in the spec to populate the switcher.
Always open on an environment: the explicit primary, else production, else
one whose production flag is unset, else the first by name. A production
environment whose address has been handed to another (`domainTarget`) is paused
on purpose: it ranks after the production that receives its visitors, reports
"Paused · visitors go to …" instead of a fault, and the address is shown on
the environment that serves it. Only an explicit
choice that has since been removed asks the user to pick. Switching checks only
the chosen environment. The override lasts until leaving the project or
restarting the app. Keep the last up/down result for other environments
for notifications only. Each public request can wake a sleeping app.

List every project as a bar with its own icon and a one-line status; the
selected one is open and can be folded. An open app shows one tab per
environment, each with the mark of its cloud, because environments can run on
different clouds; then the chosen environment's cloud and account, then status.
The wordmark sits in the footer with the controls. Show a problem with the request to copy for
the coding agent. Show deploys, merges and other services only when there is
something to report or fix; the rest lives in **Details**.

A running site is the normal case, so it gets one quiet line: its address,
latency and the time of the check. The large slot is for the single most
important thing to look at (a service down, a failed worker, an alert,
missing access, waiting changes, a failed deploy), with its next step.

The address line's ✓ and latency describe the public address. Link to the
site and show issues as other checks return. **Latest deploy** is scoped
to the environment. **Latest merge** covers the repository. Cloud and
integration indicators describe project connections, independently of
the Mac's default accounts. **Project Details** stays with its project ID
and includes service details, prompts, deployment review and usage reports.

If refresh fails, show a warning with the last refresh time when available
and retry from the refresh button. Hover for the summary or use **Details**
for recovery steps and the diagnosis. A settings validation error
alone cannot distinguish unsupported fields from a typo.

The companion posts a notification
only when a public address stops or resumes responding between two checks, and
asks for notification permission the first time it has one to post. A single
failed check is enough to notify; there is no retry before alerting.

Resource-provider changes remain requests to the existing chat-driven
spec/plan/apply workflow. The companion never edits infrastructure state or calls
providers directly. Its production-deploy action is a narrow exception to chat
handoff: direct deploys call plan-gated `hv_deploy`; managed-CI promotion first
reads provider-observed definitions with `hv_ci_status`, then calls `hv_ci_trigger`
with the reviewed definition, source ref and full commit SHA. The app requires
explicit final confirmation; Hypervibe's protected-environment, stale-plan,
action-authority, CI-definition and exact-SHA checks remain authoritative.

Keep destructive, data-bearing, blocked and confirmation/input-required content
visible. Show environment-variable key names only; `billable` means possible
charges, not a price estimate. Receipt counts describe completed work. Color
cannot be the only signal. Every surface follows the Hypervibe site
(Hypercloud's `assets/styles/app.css`) whatever the system appearance: ink
canvas with the faint green grid, framed square-cornered panels, the green
signal colour, the mono wordmark, and the terminal face for machine values
such as status words, addresses, timings and environments. Status carries the
site's badge symbols (✓ ○ ! ✕). The project's own icon, read from its folder,
leads; the cloud is a small mark beside its name. Controls that an icon
explains carry no text.
The app does not reproduce apply precondition logic.

## Failure model

- Hypervibe unavailable: show cached data as stale and identify the executable error.
- Repo moved: keep the registry entry, disable refresh, and prompt to locate it.
- Missing data directory: do not silently fall back to another Hypervibe database.
- MCP/tool incompatibility: keep cached review visible and disable live actions.
- Provider auth failure: explain the blocked task and offer either the existing
  in-memory connection form for credentials the user already controls or a
  value-free owner handoff. Do not imply that the collaborator should be added
  to the provider.
- Refresh timeout: preserve last-known status and show the failed attempt time.
- Cache corruption: delete and rebuild it.

## Security

- Direct distribution uses Developer ID, notarization, and hardened runtime.
- Local development artifacts may use ad-hoc signing, but are not suitable for
  public distribution.
- The Node archive is version-pinned and checksum-verified while packaging.
- The app does not open `hypervibe.db` or `.secret-key`.
- MCP responses are decoded into allowlisted app models; raw responses are not persisted.
- Production deploy form state contains only environment, definition, ref,
  commit SHA, and safe run/plan identities; it is never written to the snapshot cache.
- Notifications and pasteboard content contain names, plan IDs, and confirmation IDs only.
- Provider tokens and hosting-variable values exist only in explicit in-memory
  forms and one local MCP call; they are cleared and never cached or logged.
- Delegated-secret values stay in local references resolved by Hypervibe and
  are not entered in the companion.
- Logs exclude raw MCP payloads by default.
- The spawned process has the same local privileges as the configured Hypervibe command.
- MCP host configuration edits are scoped, backed up once, atomic, and never
  contain provider credentials.

## Implementation scope

The companion includes manual status refresh and recent runs, self-contained
distribution/onboarding, provider
connection management, explicit hosting-variable inventory, background status
checks, down and back-up notifications, and the narrow production-deploy
action. Per-project schedules, notifications for runs or deployments, general
plan review, and other lifecycle mutations remain out of scope.

## Acceptance criteria

- Removing the companion's Application Support directory loses no infrastructure state.
- The companion uses the existing MCP tool names and lifecycle contracts.
- A clean Mac does not require a separate Node.js or Hypervibe installation.
- The first packaged launch enables start-at-login once, user opt-out persists,
  and development builds never create a login item.
- The companion offers an update only for a strictly newer GitHub release with
  a matching architecture asset and SHA-256 digest.
- A failed update before replacement leaves the installed app untouched; a
  failed replacement or relaunch restores the previous app bundle.
- Claude and Codex configuration preserves unrelated content and can be
  disconnected per managed project.
- A first launch with no projects opens repository-and-agent onboarding;
  repositories without a spec finish in a chat-ready state.
- Public endpoint health can be rebuilt from committed spec/bindings without
  provider credentials and is never presented as provider drift verification.
- No companion database migration or trigger exists in Hypervibe.
- `hv_plan`, `hv_apply`, startup, and provider adapters have no companion-specific code.
- Every subprocess uses an explicit repo root, executable, and data-directory context.
- Cached snapshots contain no sentinel secret, credential reference, encrypted input, or raw provider payload.
- A failed refresh never updates the last-successful freshness time.
- Provider changes hand off to spec/plan/apply instead of mutating directly.
- The existing Hypervibe TypeScript tests pass without companion-specific lifecycle fixtures.
