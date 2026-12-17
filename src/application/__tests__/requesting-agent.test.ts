import { afterEach, describe, expect, it } from 'vitest';
import {
  canAutoOpenBrowser,
  isAgentShell,
  isSshSession,
  preferLinkInChat,
  recordMcpClient,
  requestingAgent,
  resetMcpClient,
  servingCompanionApp,
  sshForwardHint,
} from '../requesting-agent.js';

afterEach(() => resetMcpClient());

describe('requesting agent', () => {
  it('names the coding agent from its shell environment', () => {
    expect(requestingAgent({ ANTIGRAVITY_AGENT: '1' })).toBe('Antigravity');
    expect(requestingAgent({ CLAUDECODE: '1' })).toBe('Claude Code');
    expect(requestingAgent({ CODEX_SANDBOX: 'seatbelt' })).toBe('Codex');
    expect(requestingAgent({ CODEX_HOME: '/x' })).toBe('Your coding agent');
    expect(requestingAgent({})).toBe('Your coding agent');
  });

  it('prefers the MCP client that initialized the session and distinguishes the desktop companion', () => {
    recordMcpClient({ name: 'codex-mcp-client' });
    expect(requestingAgent({ CLAUDECODE: '1' })).toBe('Codex');
    expect(preferLinkInChat()).toBe(true);
    expect(servingCompanionApp()).toBe(false);
    expect(canAutoOpenBrowser({}, 'darwin')).toBe(false);

    recordMcpClient({ name: 'hypervibe-companion' });
    expect(requestingAgent({})).toBe('Hypervibe');
    expect(servingCompanionApp()).toBe(true);
    expect(preferLinkInChat()).toBe(false);
    expect(canAutoOpenBrowser({}, 'darwin')).toBe(true);
  });

  it('disables browser auto-open over SSH, headless Linux, explicit opt-out and coding agent shells', () => {
    expect(isSshSession({ SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' })).toBe(true);
    expect(isSshSession({})).toBe(false);
    expect(isAgentShell({ ANTIGRAVITY_AGENT: '1' })).toBe(true);
    expect(isAgentShell({ CLAUDECODE: '1' })).toBe(true);
    expect(isAgentShell({})).toBe(false);

    expect(canAutoOpenBrowser({}, 'darwin')).toBe(true);
    expect(canAutoOpenBrowser({ SSH_TTY: '/dev/pts/0' }, 'darwin')).toBe(false);
    expect(canAutoOpenBrowser({ HYPERVIBE_NO_BROWSER: '1' }, 'darwin')).toBe(false);
    expect(canAutoOpenBrowser({}, 'linux')).toBe(false);
    expect(canAutoOpenBrowser({ DISPLAY: ':0' }, 'linux')).toBe(true);
    expect(canAutoOpenBrowser({ ANTIGRAVITY_AGENT: '1' }, 'darwin')).toBe(false);
  });

  it('formats an SSH port-forwarding hint only for loopback URLs inside an SSH session', () => {
    expect(sshForwardHint('http://127.0.0.1:41234/connect/abc', {})).toBeUndefined();
    expect(sshForwardHint('https://github.com/login/device', { SSH_CONNECTION: '1 2 3 4' })).toBeUndefined();
    expect(sshForwardHint('http://127.0.0.1:41234/connect/abc', { SSH_CONNECTION: '1 2 3 4' }))
      .toContain('ssh -L 41234:127.0.0.1:41234');
  });
});
