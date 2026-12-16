# Hypervibe Companion

This package is the macOS companion described in
`docs/macos-companion-design.md`.

The current v0 slice contains:

- a SwiftUI menu bar app with project setup and removal;
- a self-contained distribution with a pinned Node.js runtime and the built
  Hypervibe server;
- a user-scoped process lock that keeps packaged and development copies from
  running simultaneously;
- per-project MCP sessions over stdio using the official Swift SDK;
- safe one-click registration of every configured project with Antigravity, Claude Desktop
  and Codex / ChatGPT;
- bundled Hypervibe skill installation for Antigravity and Codex, with separate guidance status
  and preservation of custom skills;
- update checks against the latest published GitHub release, with a verified
  in-place **Restart and Update** flow for the matching Mac architecture;
- first-run onboarding that registers any git repository, connects the selected coding agents, and hands the user into chat even before a spec exists;
- desired resource topology from `hv_spec`;
- live environment health, drift identity, and service endpoints from
  `hv_status`;
- public endpoint health from `hv_health`, displayed independently from
  credentialed provider drift;
- every project as a bar with its own icon and a one-line status. The selected
  one is open: a tab per environment with the mark of the cloud it runs on,
  then that cloud and the account this Mac is signed in to, then status. A
  problem shows **Copy fix request** for your coding agent.
- a menu focused on the selected project's primary or only live environment.
  Use the environment name to check another one. With no primary, the menu
  opens on production, then the first environment by name. Returning to the
  project restores its default.
- **Live** and response time appear as the public check completes.
  Other checks report worker failures and issues with cloud settings. Open
  the hostname to visit the site or **Project Details** for services, alerts,
  deployment options and chat prompts. The window stays with that project.
- failed refreshes show a warning and the time of the last good check if known.
  Hover over the warning for a summary and use the refresh button to retry.
  **details** opens troubleshooting guidance.
- a plain "update Hypervibe" message when the app's bundled server is older
  than the Hypervibe data on the Mac, instead of an exit code;
- every waiting change listed by name with Hypervibe's reason for it, grouped
  per resource, so "3 changes waiting" is never the whole story;
- the selected project checks on launch. Automatic checks cover one
  environment per project about every 15 minutes. Turn off background
  checks or notifications for outages and recoveries in Settings.
- **Latest deploy** covers the chosen environment. **Latest merge** and
  **Tests** cover the repository. The menu flags failed or blocked tests on
  the default branch. **Scheduled tests** have their own row so an overnight
  pass cannot clear a push failure. A later pass of the same workflow on the
  current commit shows **Passed after failure**. Open the row for the run on GitHub,
  or **Project Details** for each workflow and its previous failure.
  A queued or cancelled run does not clear an earlier failure.
  The app combines local deployments from `hv_runs` with merged pull
  requests, GitHub releases and test runs from `hv_ci_status include=["activity"]`.
  Open the linked pull request or run on GitHub. A successful release run
  alone does not establish which version is live.
- the project's own icon (found in its folder, else its initial) and name, and under them the hosting cloud's mark, its name and the account this Mac is signed in to (AWS user
  or role, Azure user or application, Google Cloud user or service account),
  with any project access problem spelled out. Other services appear only
  when one needs access. Before a project is added, the
  panel lists every cloud this Mac is signed in to. A browser session alone
  may not appear. The app keeps the results in memory. Projects can deploy
  with different accounts.
- the accounts this project needs and whether this Mac has each, from
  `hv_connections view="requirements"`; credentials saved for other projects
  appear only in the connections window, folded under their own heading;
- an on-demand GitHub Actions usage section with this month's usage for the
  account that owns the repository, from `hv_ci_status include=["usage"]`:
  what is billed so far, what the month is on track to be billed, this
  project's part of the bill and the minutes run (public repositories and the
  free allowance run minutes that are never charged). Hypervibe makes the GitHub call; the app
  never does. GitHub offers no budget or remaining allowance to read, so the
  app shows neither, and an unreadable report shows its reason, never zero;
- memory-only provider form metadata from `hv_connections`;
- project-scoped provider add, verify, and remove through the existing
  `hv_connections` MCP tool;
- contextual credential links refreshed through read-only connection guidance,
  and chat handoff for supported cloud bootstrap or local sign-in;
- read-only masked runtime-variable inventory through `hv_secrets`;
- an explicit production deploy review window that routes direct deployments
  through plan-gated `hv_deploy` and managed-CI promotions through a reviewed
  `hv_ci_status` / `hv_ci_trigger` definition and exact commit SHA;
- an app-owned project registry and disposable, strictly typed snapshot cache.

The person installing the app does not need Node.js, npm, or a separate
Hypervibe installation. The app does not read Hypervibe's SQLite database,
run a local HTTP server, or replace the Hypervibe MCP with a second server.

The dashboard’s Open app link follows the recorded primary environment, or a
sole environment or unique live environment in older specs. It appears once
that environment has a known public address. Its production
deployment control uses the live role from the project spec. An old cached
snapshot keeps its last observations and needs a refresh to read that role.

Production deployment is the narrow lifecycle exception to the otherwise
observational dashboard. The app never calls a provider directly: it requires
an explicit final confirmation, passes protected direct deployments through
`hv_deploy`, and requires a full 40-character SHA plus a provider-observed CI
definition before calling `hv_ci_trigger`. Provider results remain pending
until CI status and production health prove convergence.

Connected-app summaries include only provider, scope, status, and verification
time. They are held in memory for the current app session and are not written
to the snapshot cache. Credentials entered in the connection window remain in
form memory only, are passed once to `hv_connections`, and are cleared when the
form succeeds or closes. Hypervibe performs validation, verification,
encryption, storage, and auditing.

Runtime-variable values returned to the companion are always masked and are
not written to its snapshot cache. A value pasted into the add-variable form
is held only in SwiftUI form state, passed once over the project's local MCP
session, and cleared when the form succeeds or closes. The form also supports
local `env:`, `dotenv:`, and `file:` references and server-generated values.
The variables window builds a project-wide key inventory from every deployable
environment and service, showing missing slots without writing blank provider
values. New values target only the current environment and service by default;
reusing the exact value anywhere else requires explicit target selection.
Removing a desired variable remains a spec/plan/apply operation so durable
configuration is not silently deleted outside Hypervibe's reconciliation loop.

## Install and connect

1. Open the architecture-specific Hypervibe DMG.
2. Drag `Hypervibe.app` to Applications and launch it.
3. Choose a git repository. It does not need a `.hypervibe/spec.json` yet.
4. Select Antigravity, Claude Desktop or Codex / ChatGPT and choose **Add and Connect**. You can select multiple agents. For an existing project, use **Settings → Coding agents → Connect**.
5. Fully quit and restart the selected client, then use the starter prompt.
   Chat inspects the repository, determines the user's task, and creates the
   first desired-state spec when appropriate.

There is no operator/contributor mode to choose. A solo user keeps the full
dashboard and variable controls. A collaborator without provider credentials
can still read the committed desired topology and check public bound
endpoints. Exact provider drift, private logs, and apply remain unverified
until someone with the required provider access performs that task.

On its first launch from Applications, Hypervibe registers itself as a macOS
login item so the menu bar companion starts after future sign-ins. This can be
turned off or restored at any time from Hypervibe Settings. If macOS requires
approval, enable Hypervibe under **System Settings → General → Login Items**.

Hypervibe adds one stdio MCP server entry per project. Each entry invokes the
bundled launcher with an absolute repository path, so the server resolves that
project's repo-backed spec and bindings. Existing unrelated MCP entries and
other host settings are preserved.

![Coding agents in Settings with Antigravity connected to one project](../../docs/images/macos-coding-agents.png)

Antigravity and Codex setup also install the operating and architecture skills included with the app. This uses
the bundled runtime, so it requires no npm download or separate CLI. Settings
shows guidance status separately from the MCP connection and offers **Install
guidance** or **Update guidance** when needed. An app update can supply newer
guidance; custom edits are preserved. Disconnecting a project does not delete
the shared skill used by other projects.

Claude Desktop receives guidance through MCP; the app does not invent a local
skill directory for that client. Claude Code and OpenCode use the separate
[npx agent installer](../../docs/agent-installation.md). They are not additional
one-click targets in this version of the companion.

The host configuration files are:

- Antigravity uses `~/.gemini/config/mcp_config.json`, shared by its app and CLI.
- Claude Desktop:
  `~/Library/Application Support/Claude/claude_desktop_config.json`
- Codex and ChatGPT desktop clients: `~/.codex/config.toml`

Before its first edit of an existing file, Hypervibe creates a sibling file
whose name ends in `.hypervibe-backup`. Removing a project from the companion
also removes that project's Hypervibe-managed entries.

## Companion updates

The bottom bar has **Details** on the left, with Settings and Quit on the
right. It stays quiet when Hypervibe is up to date. An available update shows
its version and opens Settings for review. Check again from Settings. The power button quits Hypervibe (⌘Q).

Hypervibe checks the repository's latest published GitHub release and compares
its `vX.Y.Z` tag with the installed app's `CFBundleShortVersionString`. If a
newer version has an asset named `Hypervibe-X.Y.Z-arm64.dmg` or
`Hypervibe-X.Y.Z-x86_64.dmg` for the current Mac, Settings offers **Restart and
Update**.

The updater downloads only that matching asset, verifies GitHub's SHA-256
digest, mounts the disk image read-only, and checks the app's bundle identifier,
version, and code signature. It stages the verified app beside the existing
installation, quits Hypervibe, swaps the app bundles with a rollback copy, and
reopens Hypervibe. A failed replacement restores the previous app.

## Develop

Run the tests:

```sh
swift test --package-path apps/macos
```

The companion status contract uses responses captured from the current registered
`hv_status` handler, with synthetic provider observations and no cloud calls.
Ordinary `npm test` checks those captures have not drifted; the macOS contract
check decodes the same files with Swift. It also runs companion refresh and
provider catalog discovery against the built MCP server using a temporary
repository and an offline connection database. To regenerate the status
fixtures and run both Swift contracts:

```sh
HYPERVIBE_UPDATE_COMPANION_FIXTURES=1 npm test -- src/tools/__tests__/macos-status.contract.test.ts
npm run build
HYPERVIBE_COMPANION_CONNECTION_FIXTURE="$PWD/test/fixtures/companion-connections.mjs" swift test --package-path apps/macos --filter CurrentCore
```

Do not edit the captured JSON by hand. Engine status keeps infrastructure drift
unverified and displays worker configuration separately from application health.
AWS and Azure worker status remains explicitly unobserved when core reports
`workers: "not read"`.

Build the menu bar executable and native helpers:

```sh
swift build -c release --package-path apps/macos
```

Run it during development:

```sh
swift run --package-path apps/macos HypervibeCompanion
```

Development builds do not contain the server bundle. Running a new menu can
still use the executable saved for an existing project. If **Project Details**
shows **Can’t read project settings**, expand **Error details**.
Check the configured executable and whether its version supports
the fields in the error. A misspelled field can produce the same warning.

When adding a project to a development build, configure:

- the git repository, with or without `.hypervibe/spec.json`;
- an absolute Hypervibe executable path;
- one process argument per line when the executable is a runtime such as
  `node` (for example, the absolute path to this repo's `dist/index.js`);
- `HYPERVIBE_DATA_DIR` only when that project does not use the default.

An opt-in live integration test can verify a local project without putting
machine-specific paths into the test suite:

```sh
HYPERVIBE_COMPANION_TEST_REPO=/absolute/project/path \
HYPERVIBE_COMPANION_TEST_EXECUTABLE=/absolute/node/path \
HYPERVIBE_COMPANION_TEST_ARGUMENTS=/absolute/hypervibe/dist/index.js \
swift test --package-path apps/macos --filter HypervibeMCPClientLiveTests
```

## Pull, build and open the Mac app

Run this in the Hypervibe checkout on your Mac with `main` selected.

```sh
./scripts/run-macos.sh
```

The command fast-forwards from `origin/main` and builds a local copy with
the bundled server. You need Swift 6 developer tools and network access.
The build supplies Node and npm and skips the disk image.

After verification it asks the menu bar app to quit and replaces it with
an ad hoc signed build, even if the old copy was a signed release. It
opens the new copy automatically. It prefers an app in `~/Applications`, then one in
`/Applications`. A first install goes in `~/Applications`. If the pull or
build fails, your installed app keeps running.

## Build the installer

Build an ad-hoc-signed DMG for the current Mac architecture with one command.
You need the macOS developer tools and network access. You can leave your
current Node version active, or build without installing Node or npm.

```sh
./scripts/build-macos-installer.sh
```

`package.json` owns the bundled Hypervibe MCP version. The Companion app owns
its `CFBundleShortVersionString`; pass `COMPANION_VERSION=X.Y.Z` to set it and
`BUILD_NUMBER=N` for `CFBundleVersion`. The combined `vX.Y.Z` release workflow
currently leaves `COMPANION_VERSION` unset so the app, DMG, tag, and bundled MCP
share one release number, while each process still reports its own identity.

The disk image window shows the app, an arrow and an outlined Applications
drop target, so the install step is clear even when Finder on macOS 26 shows
the Applications shortcut without an icon. `scripts/build-macos-dmg.sh` asks
Finder to save that layout, so the build needs a signed-in desktop session and,
the first time, permission for the terminal to control Finder.

The artifact is written to `build/macos/`. The installer resolves the latest
stable release matching `.node-version` from the [Node.js release index](https://nodejs.org/dist/index.tab).
Set `NODE_VERSION` to an exact matching release to reproduce a specific build.
The script verifies the archive against the published SHA-256 digest before
using its Node and npm to install locked dependencies, build the server and
check the packaged app. These steps run in the installer work directory,
leaving the checkout's `node_modules` and `dist` alone. It compiles the Swift executables and
signs the complete bundle, including the native restart helper. Developer ID
builds give the hardened bundled Node runtime only Apple's narrow JIT
entitlement, then require the packaged launcher to complete an MCP handshake
and expose the core tools before producing the DMG. Build Apple
Silicon and Intel artifacts on matching Mac architectures; cross-architecture
packaging is intentionally rejected.

The app includes the server's JavaScript and the SQLite and sodium libraries
for the target Mac. Packaging leaves out TypeScript files, source maps, SQLite
build sources and native binaries for other platforms. For a full installer,
the build compresses the disk image with LZMA and verifies it before signing.

Tagged repository releases run the installer build on matching GitHub-hosted
Apple Silicon and Intel runners. After the npm package and both installer jobs
succeed, the release workflow creates a public GitHub Release containing:

- `Hypervibe-<version>-arm64.dmg` and its SHA-256 checksum;
- `Hypervibe-<version>-x86_64.dmg` and its SHA-256 checksum.

Tagged CI releases require Developer ID signing and App Store Connect
notarization credentials. Each architecture job imports them into an ephemeral
keychain, validates the notarization profile with Apple, signs the complete app
and DMG with hardened runtime and a trusted timestamp, submits the DMG, staples
and validates the ticket, and removes the temporary keychain even on failure.

Configure these GitHub Actions secrets before pushing a release tag:

- `MACOS_CERTIFICATE_P12_BASE64`: the Developer ID Application identity and
  private key exported as a password-protected PKCS#12 file, then base64 encoded;
- `MACOS_CERTIFICATE_PASSWORD`: the PKCS#12 export password;
- `APP_STORE_CONNECT_KEY_ID`: the App Store Connect API key id;
- `APP_STORE_CONNECT_ISSUER_ID`: the Team API key issuer UUID;
- `APP_STORE_CONNECT_PRIVATE_KEY`: the complete one-time-download `.p8` value.

The expected signing identity is
`Developer ID Application: David Johnson (4AW333LW3U)`. Secret values are never
stored in the repository or release artifacts.

For a public artifact, provide a Developer ID identity and a `notarytool`
keychain profile:

```sh
CODESIGN_IDENTITY="Developer ID Application: Example (TEAMID)" \
NOTARY_PROFILE="hypervibe-notary" \
./scripts/build-macos-installer.sh
```

The script uses hardened runtime signing, submits the DMG for notarization,
staples and validates the result, and asks Gatekeeper to assess the final disk
image. Local signing and notarization credentials stay in the developer's
keychain and are never stored in the repository.
