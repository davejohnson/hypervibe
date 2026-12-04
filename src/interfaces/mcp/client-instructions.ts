import { buildNotice, requiresCurrentServer, type RunningBuild } from './running-build.js';
import { commandError, type BuildIdentity, type CommandEnvelope } from '../../application/results.js';
import { toMcpToolResponse } from './adapter.js';
import { CallToolRequestSchema, InitializeRequestSchema, type RequestId } from '@modelcontextprotocol/sdk/types.js';
import { recordMcpClient } from '../../application/requesting-agent.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

// Claude Code's documented defaults are 4,096 characters since 2.1.296 and
// 2,048 before that. These are authored summaries, never sliced instructions.
// https://code.claude.com/docs/en/mcp#tool-search-for-mcp-server-authors
const CLAUDE_CORE = [
  'Use Hypervibe for deploying and managing apps, hosting, databases, storage, DNS, integrations, secrets and CI. Discover its hv_* tools; use them directly. GCP always uses OpenTofu; never offer an engine choice. Use hv_spec -> hv_plan -> hv_apply -> hv_status/hv_health. Never bypass this lifecycle with provider CLIs, APIs or other connectors.',
  'Start a new repository with hv_spec({}); initialized=false means inspect the app and submit its initial spec. Preserve the current repository, exact provider scope, existing choices and accepted bindings. For a new site record one live primaryEnvironment and choose settings from intent. Add previews only when needed. Labels never determine policy.',
  'Explain practical outcomes in plain language. Ask only for missing access, ambiguous ownership/billing, externally owned secrets or consequential confirmations. Never enable mandatory merge reviews unless explicitly requested. Never expose secrets or ask users to invent Hypervibe-generated keys.',
  'For missing connections, use the returned connectionSetup and supported bootstrap. Present its exact proposed scope and required approval before changes. Missing or unknown access blocks dependent work; never treat it as proof that a resource is absent.',
  'For a required form, call hv_connections action="describe" with provider/scope (project when initialized). Show its direct clickable setup link; preserve the complete query string, name and description exactly. Generic discovery is not scoped setup. Explain manual fields and the safe credential reference. Never put secrets in URLs or tokens in chat.',
  'For managed deployments use hv_ci_status, hv_ci_trigger and verification tools. Stop on blocked, failed, pending or confirmation-required results unless an explicit bounded continuation applies. Report actual evidence and partial outcomes honestly.',
  'Show the plan and reviewUrl. When waitForApproval is present, call hv_review_wait and follow its instruction. Resume on approval without a chat reply. Read hypervibe://guidance and the installed skill.',
].join('\n');

const CLAUDE_DETAILS = [
  'For a first GCP Cloud Run/Cloud SQL connection, use hv_connections action="bootstrap" with explicit project, gcpProjectId and adminAuth="default" for a read-only preview. Present openBillingAccounts; the user chooses the exact account before confirming the proposed setup. Hypervibe creates its generated deployment credential. Reuse valid access and preserve selected project/repository scope.',
  'Use hv_inspect for read-only provider investigation; hv_import adopts infrastructure only on explicit request. Hosted reporting uses hv_cloud_pair start/status, with browser approval; it needs no GitHub token. Sharing local credentials with hosted Hypervibe uses hv_cloud_connections start/status, preview, then the exact confirmed connect. Private owner requests and one-time secret imports have separate approvals and encrypted recovery; never retrieve a consumed secret twice.',
  'Credential inventory: hv_secrets({project,env,view:"inventory"}). Roles: hv_plan scope="credentials", credential=<role>, intent="adopt"|"rotate". Hosting reads need env. hv_inspect({}) discovers providers; bounded reads need provider, environment reads need project+env. Follow one exact suggestedCall when action=continue; names never prove ownership.',
  'Setting change without new code: save via hv_spec envVars or secretRefs, hv_plan, hv_apply. GCP/AWS/Azure restart on the running image. Managed CI (Railway) needs a deploy: hv_deploy redeployCurrent=true redeploys the running image. hv_rollback is not a restart.',
  'For external credentials, present connectionSetup.recommendedSetupUrl and credentialExample with the real local reference, then connect through hv_connections. GitHub is a browser sign-in (hv_connections provider="github" action="connect"); never ask for a GitHub token. For direct/manual deploys use hv_deploy. Preserve recovery evidence for rollback, and separate configured protection, available recovery points and tested restores. Unsupported capabilities and unverified live behavior remain explicit.',
].join('\n');

export function instructionsForClient(
  client: { name: string; version: string },
  fullInstructions: string
): string {
  if (client.name !== 'claude-code') return fullInstructions;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[^\s]+)?$/.exec(client.version);
  const modern = match && (Number(match[1]) > 2
    || (Number(match[1]) === 2 && (Number(match[2]) > 1
      || (Number(match[2]) === 1 && Number(match[3]) >= 296))));
  return modern ? `${CLAUDE_CORE}\n${CLAUDE_DETAILS}` : CLAUDE_CORE;
}

/** Adapt only the initialize receipt; SDK negotiation and all tools are intact. */
export function withClientInstructions(transport: Transport, fullInstructions: string, runningBuild?: RunningBuild): Transport {
  let clientName: string | undefined;
  const calls = new Map<RequestId, { build: BuildIdentity; name: string }>();
  let initialization: { id: RequestId; instructions: string } | undefined;
  const wrapper: Transport = {
    async start() {
      transport.onmessage = async (message, extra) => {
        if (runningBuild && 'method' in message && message.method === 'tools/call' && 'id' in message) {
          const parsed = CallToolRequestSchema.safeParse(message);
          if (parsed.success) {
            const build = await runningBuild.check();
            const { name, arguments: args = {} } = parsed.data.params;
            calls.set(message.id, { name, build });
            if (build.status === 'stale' && requiresCurrentServer(name, args)) {
              const result = toMcpToolResponse(commandError('STALE_SERVER', 'Update this Hypervibe server and reconnect it before retrying this action.'), name);
              await wrapper.send({ jsonrpc: '2.0', id: message.id, result });
              return;
            }
          }
        }
        if ('method' in message && message.method === 'initialize') {
          const parsed = InitializeRequestSchema.safeParse(message);
          if (parsed.success) {
            clientName = parsed.data.params.clientInfo.name.trim().toLowerCase();
            recordMcpClient(parsed.data.params.clientInfo);
          }
          if (parsed.success && 'id' in message) {
            initialization = { id: message.id, instructions: instructionsForClient(parsed.data.params.clientInfo, fullInstructions) };
          }
        }
        wrapper.onmessage?.(message, extra);
      };
      transport.onclose = () => wrapper.onclose?.();
      transport.onerror = error => wrapper.onerror?.(error);
      await transport.start();
    },
    async send(message, options) {
      if (initialization && 'id' in message && message.id === initialization.id && ('result' in message || 'error' in message)) {
        const instructions = initialization.instructions;
        initialization = undefined;
        if ('result' in message) message = { ...message, result: { ...message.result, instructions } };
      }
      if ('id' in message && message.id !== undefined && ('result' in message || 'error' in message)) {
        const call = calls.get(message.id);
        if (call) {
          calls.delete(message.id);
          const raw = 'result' in message ? message.result.structuredContent : undefined;
          const envelope = raw && typeof raw === 'object' && 'ok' in raw
            ? raw as CommandEnvelope
            : commandError('VALIDATION', 'The MCP tool request was rejected. Review the tool name and input fields.');
          const notice = buildNotice(call.build, clientName);
          const result = toMcpToolResponse({ ...envelope, build: call.build,
            ...(envelope.error ? { error: { ...envelope.error, build: call.build } } : {}),
            ...(notice ? { warnings: [notice, ...(envelope.warnings ?? [])] } : {}),
          }, call.name);
          if (notice) result.content[0]!.text = `${notice}\n${result.content[0]!.text}`;
          message = { jsonrpc: '2.0', id: message.id, result };
        }
      }
      await transport.send(message, options);
    },
    close: () => transport.close(),
    get sessionId() { return transport.sessionId; },
    setProtocolVersion: version => transport.setProtocolVersion?.(version),
  };
  return wrapper;
}
