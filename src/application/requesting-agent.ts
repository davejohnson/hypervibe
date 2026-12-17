/**
 * Which coding agent is driving Hypervibe, so pages a person opens can say
 * who asked ("Claude Code is setting up billforge") instead of a vague
 * "your assistant". MCP clients name themselves at initialize; the CLI reads
 * the markers the agent puts in its shell environment.
 */
const KNOWN_CLIENTS: Record<string, string> = {
  'antigravity-client': 'Antigravity',
  'claude-code': 'Claude Code',
  'claude-ai': 'Claude',
  'codex-mcp-client': 'Codex',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  'hypervibe-companion': 'Hypervibe',
};

let mcpClient: string | undefined;
let mcpClientId: string | undefined;

/** Records the MCP client from its initialize request. */
export function recordMcpClient(clientInfo: { name?: string; title?: string } | undefined): void {
  const name = clientInfo?.name?.trim().toLowerCase();
  if (!name) return;
  mcpClientId = name;
  mcpClient = KNOWN_CLIENTS[name] ?? clientInfo?.title?.trim() ?? clientInfo?.name?.trim();
}

/** Clears the recorded MCP client between tests sharing a worker. */
export function resetMcpClient(): void {
  mcpClient = undefined;
  mcpClientId = undefined;
}

/** Whether Hypervibe is serving an MCP client (a long-lived process), rather than one CLI command. */
export function servingMcpClient(): boolean {
  return mcpClient !== undefined;
}

/** Whether Hypervibe is serving the desktop companion app, which opens pages directly on click. */
export function servingCompanionApp(): boolean {
  return mcpClientId === 'hypervibe-companion';
}

/** Whether a coding agent over MCP is asking, so Hypervibe hands back a link in chat instead of stealing browser focus. */
export function preferLinkInChat(): boolean {
  return mcpClient !== undefined && !servingCompanionApp();
}

/** Whether the current process is running inside an SSH session. */
export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

/** Whether a coding agent is invoking the CLI from its shell environment. */
export function isAgentShell(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.ANTIGRAVITY_AGENT
    || env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT
    || Object.keys(env).some((key) => key.startsWith('CODEX_') && key !== 'CODEX_HOME')
    || env.OPENCODE || env.OPENCODE_SESSION,
  );
}

/** Whether Hypervibe is running as a short-lived CLI inside a non-interactive coding-agent shell where stderr is buffered. */
export function isNonInteractiveAgentCli(env: NodeJS.ProcessEnv = process.env, stderrIsTTY: boolean | undefined = process.stderr.isTTY): boolean {
  return !servingMcpClient() && isAgentShell(env) && !stderrIsTTY;
}

export const NON_INTERACTIVE_AGENT_CLI_MESSAGE =
  'Interactive browser sign-in or private key entry cannot wait in a non-interactive agent shell because the local page closes when the CLI exits. Use the Hypervibe MCP tool so the link stays open in chat, or run this command directly in your own terminal.';

/** Whether Hypervibe should auto-launch the local OS browser itself. */
export function canAutoOpenBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.HYPERVIBE_NO_BROWSER === '1' || env.HYPERVIBE_NO_BROWSER === 'true') return false;
  if (isSshSession(env)) return false;
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  if (preferLinkInChat()) return false;
  if (!servingMcpClient() && isAgentShell(env)) return false;
  return true;
}

/** One-line SSH port-forwarding hint for a local loopback link when running over SSH. */
export function sshForwardHint(url: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!isSshSession(env)) return undefined;
  try {
    const parsed = new URL(url);
    if ((parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && parsed.port) {
      return `Over SSH, forward port ${parsed.port} to your machine first: ssh -L ${parsed.port}:127.0.0.1:${parsed.port} <remote-host>`;
    }
  } catch { /* ignore malformed URL */ }
  return undefined;
}

/** The agent's product name, or a neutral description when it cannot be known. */
export function requestingAgent(env: NodeJS.ProcessEnv = process.env): string {
  if (mcpClient) return mcpClient;
  if (env.ANTIGRAVITY_AGENT) return 'Antigravity';
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE_ENTRYPOINT) return 'Claude Code';
  if (Object.keys(env).some((key) => key.startsWith('CODEX_') && key !== 'CODEX_HOME')) return 'Codex';
  if (env.OPENCODE || env.OPENCODE_SESSION) return 'OpenCode';
  return 'Your coding agent';
}
