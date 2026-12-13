# Install Hypervibe for your coding agent

Run one command for your agent. You need Node.js/npm and the selected agent;
you do not need to install the Hypervibe CLI globally.

```sh
npx -y @hypervibe/hypervibe@latest install agy     # Antigravity
npx -y @hypervibe/hypervibe@latest install codex
npx -y @hypervibe/hypervibe@latest install claude
npx -y @hypervibe/hypervibe@latest install opencode
```

Each command installs the packaged operating and architecture skills for your user and
registers the MCP server. The registered command pins `@hypervibe/hypervibe` to
the installer's exact package version, so the skill and server start from the
same release. Restart your agent after installation. Setup does not start a
server, restart your agent, approve tools, or authenticate cloud providers.
Project and managed settings can override user settings.

If the Hypervibe companion app or another installation already manages your
MCP connection, add only the skill:

```sh
npx -y @hypervibe/hypervibe@latest install codex --skill-only
```

Replace `codex` with `agy`, `claude` or `opencode` as appropriate. `--skill-only` does
not invoke the client, inspect its MCP configuration, or register another
server. It does not require the client executable on PATH.

For a read-only check, append `--check` to `--skill-only`. The command returns
versioned JSON with `current`, `missing`, `updateAvailable`, `modified`, or
`unavailable` status; it does not create directories, invoke the client, or
change MCP configuration. The macOS companion uses this same installer through
its bundled launcher to install and check Antigravity and Codex guidance.

## Client contracts

| Client | Skill installed for this user | MCP registration |
| --- | --- | --- |
| Antigravity (`agy`) | `~/.gemini/config/skills/hypervibe/` | Edits `mcpServers.hypervibe` in `~/.gemini/config/mcp_config.json`, the personal configuration shared by the Antigravity app and CLI |
| Codex CLI | `~/.agents/skills/hypervibe/` | Native `codex mcp list --json` preflight, then `codex mcp add`; honors `CODEX_HOME` through the client |
| Claude Code | `~/.claude/skills/hypervibe/` | Native `claude mcp add --scope user --transport stdio`; honors `CLAUDE_CONFIG_DIR` |
| OpenCode V1 | `~/.config/opencode/skills/hypervibe/` | Preserving JSON/JSONC edit of user configuration at `mcp.hypervibe` |
| OpenCode V2 | `~/.config/opencode/skills/hypervibe/` | Preserving JSON/JSONC edit of user configuration at `mcp.servers.hypervibe` |

Claude's custom config directory also becomes its skill root. OpenCode honors
`XDG_CONFIG_HOME` for both paths. Its `OPENCODE_CONFIG`, project configuration,
inline configuration and managed policies can override this global setup; the
installer does not edit those higher-precedence sources. OpenCode's major
version is read from `opencode --version`; unrecognized versions stop without
writing configuration. Claude Desktop and other MCP clients are not installer
targets.

Each client also receives `hypervibe-architecture/` alongside `hypervibe/`. The skills come from `skills/` in the installed package, resolved
relative to the installer rather than the current repository. No consumer
`AGENTS.md`, `CLAUDE.md`, project files, or tool-approval settings are rewritten.
Installing a skill makes it discoverable; whether an agent selects it remains
a client/model behavior. MCP instructions and tool results also carry the
relevant product guidance.

## Preservation and retries

An identical installation succeeds without rewriting the existing server or
skill. To upgrade, rerun the same `npx ...@latest install <client>` command and
restart the agent. The installer replaces a previous release only when its
receipt still matches the installed skill hash and binds the MCP client,
configuration path and exact pinned launch command. The skill is staged before
replacement; the MCP upgrade changes only the package-version argument. User
environment variables, extra client options, comments and unrelated settings
remain intact. Skills installed with `--skill-only` can be upgraded the same
way without touching MCP.

When a running server reports a newer version, reconnecting the installer's exact
pin starts the same release. Run the upgrade command for the agent first, then
restart the agent and check the running version in a tool result. If another
installation manages MCP, update the server through that installation. An MCP
command using `@latest` can pick up the new version when it reconnects.

A stale server continues to serve reads and rollback previews with a warning.
With `confirm=true`, `hv_rollback` can restore the previous verified release
or the verified release named by `toSha`. The usual release evidence and
authorization checks still apply. Other confirmation-gated
actions, including apply and launch, require the updated server.

Foreign servers, changed launch commands, disabled entries, edited skills,
symbolic-link skill targets, malformed configuration and duplicate JSON keys
stop setup. A matching command without an ownership receipt does not authorize
an upgrade. To retain a companion-managed runtime, use `--skill-only`. To
replace an older manual installation deliberately, preserve its settings and
move the old skill outside the client's skill directories first; remove only
its `hypervibe` MCP entry through the client before running this installer.

Claude owns first-time JSON registration and refuses duplicate user entries.
The installer reads only the exact user configuration for preflight and
persistence checks; it does not run Claude's server health probes. Codex owns
first-time TOML registration; the installer checks the native JSON listing
before and after adding or upgrading the server. Owned upgrades use JSONC and
TOML parsers to change the one package argument in place, without removing the
entry or passing environment secrets through subprocess arguments.
For OpenCode, Microsoft's pinned `jsonc-parser` edits only the missing entry,
preserving comments, trailing commas, unrelated servers and permissions. It
stops when both global `opencode.json` and `opencode.jsonc` exist rather than
choosing an owner for the new entry. An existing file is rechecked before an
atomic replacement; concurrent external edits are not a supported workflow.

All skill validation and staging happen before MCP writes. If a later failure
prevents the skill commit, a file-based MCP change is rolled back only while
its current contents still match this installation's write. The command
reports incomplete setup if rollback fails or native first-time registration
already succeeded. It never claims that a configuration write
proves a successful MCP connection or deployment. Child process output and
configuration contents are not printed, because they may contain credentials.

## Evidence and limits

Installer regressions exercise spawned client fixtures, temporary configuration,
preserving JSONC/TOML edits, repetition/conflicts, missing clients, output safety,
skill-only mode, owned upgrades, concurrent-edit rollback and compiled package
layout. They run in ordinary `npm test`; simulated clients cannot prove native
client compatibility or model compliance.

On macOS, Antigravity CLI 1.5.27 listed the exact pinned server as enabled after a first and repeated install in an isolated home. A native disable survived a reinstall attempt. Both installed skill files matched the package. The CLI identified itself to an isolated stdio server as `antigravity-client` during MCP initialization.

Recorded native checks also cover Claude Code 2.1.296 and Codex CLI 0.164.0 on macOS
(first/repeated install and an owned upgrade from a simulated prior package),
and OpenCode V1 1.19.4 (skill discovery and diagnostic MCP connectivity). These
used isolated temporary configuration. They do not establish compatibility with
every client version, existing manual installation or later Hypervibe release.

OpenCode V2 has schema and subprocess-fixture coverage, not a native runtime
check. Native Windows/Linux execution, universal skill selection and model
adherence remain unverified. Windows' `cmd /c npx` launch shape alone is not
compatibility evidence. Installer tests do not establish provider lifecycle
support. Changes reach npm `latest` only after package release.

Official contracts

- [Antigravity MCP configuration](https://antigravity.google/docs/mcp/) and [personal skill discovery](https://antigravity.google/docs/customization-discovery/).
- [Codex MCP configuration](https://developers.openai.com/codex/mcp) and
  [skill locations](https://developers.openai.com/codex/skills).
- [Claude user-scope MCP registration](https://code.claude.com/docs/en/mcp),
  [configuration locations](https://code.claude.com/docs/en/settings), and
  [personal skills](https://code.claude.com/docs/en/skills).
- [OpenCode V1 MCP](https://opencode.ai/docs/mcp-servers/),
  [V1 configuration precedence](https://opencode.ai/docs/config/), and
  [skill directories](https://opencode.ai/docs/skills/).
- [OpenCode V2 MCP nesting and defaults](https://opencode.ai/v2/docs/mcp-servers/)
  and [V2 global JSON/JSONC configuration](https://opencode.ai/v2/docs/config/).
- [Microsoft JSONC parser and edit API](https://github.com/microsoft/node-jsonc-parser)
  and [TOML parser AST/range API](https://github.com/ota-meshi/toml-eslint-parser).
- [Node Windows command launching](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows).
