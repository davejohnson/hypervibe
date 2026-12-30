import { repositoryEnvironment } from '../domain/spec/repository-environment.js';
import { githubPackagePullSetup, githubPackagePullSource } from '../adapters/providers/github/package-pull.js';
import type { CommandContext } from './context.js';
import type { EnvironmentSpec, ProjectSpec } from '../domain/spec/spec.schema.js';
import { resolveDevOpsSelection } from '../domain/spec/devops-selection.js';
import { connectionSetupDetails, connectionSetupOptions, connectionVerificationMessage } from '../domain/services/connection-guidance.js';
import { HvError } from './results.js';
import { devOpsProviderRegistry } from '../domain/registry/devops.registry.js';
import { hasActiveCloudflareIntegration } from '../domain/registry/cloudflare-integration.registry.js';
import {
  cloudflareConnectionRequirementsForEnvironment,
  missingCloudflarePluginMessage,
} from '../domain/plan/cloudflare-plugin.contract.js';
import { hasActiveSendGridIntegration } from '../domain/registry/sendgrid-integration.registry.js';
import {
  missingSendGridPluginMessage,
  sendgridUsageReasonsForEnvironment,
} from '../domain/plan/sendgrid-plugin.contract.js';
import { hasActiveIosIntegration } from '../domain/registry/ios-integration.registry.js';
import { missingAppStorePluginMessage } from '../domain/plan/ios-action.contract.js';
import { providerRegistry } from '../domain/registry/provider.registry.js';
import { hasSendGridEmail } from '../domain/services/infrastructure-engine-selection.js';
import { stripeApiKeyMode, type StripeMode } from '../domain/plan/stripe-plugin.contract.js';
import { parseStripeBindings, retainedStripeSettings, stripeEnvironmentName } from '../domain/services/stripe-env.service.js';
import { usesGcpEnvironmentConnection } from '../domain/services/adapter.factory.js';
import { findPinnedGcpConnection, gcpConnectionScope, gcpCredentialsMatchProject } from '../domain/services/gcp-environment-target.js';
import { parseGitHubRepoFromRemote } from '../lib/git-remote.js';

export function requireVerifiedConnection(ctx: CommandContext, provider: string, project?: string, scope?: string) {
  const connection = ctx.repos.connections.findPreferredMatch(provider, scope);
  if (!connection) {
    throw new HvError('MISSING_CONNECTION', `No verified ${provider} connection found.`,
      connectionSetupOptions(provider, { project, scope }));
  }
  if (connection.status !== 'verified') throw new HvError('MISSING_CONNECTION', connectionVerificationMessage(connection));
  return connection;
}

type ConnectionUse = { environment: string | undefined; reason: string; packagePull: boolean };
type ChecklistItem = {
  provider: string;
  status: string;
  scope?: string;
  environments: string[];
  reasons: string[];
  guidance?: string;
  requiredCredentialKeys?: string[];
  missingCredentialKeys?: string[];
  connectionAction?: { project: string; provider: string; scope?: string; action: 'verify' | 'describe'; role?: string };
};

function summarizeUses(uses: ConnectionUse[]) {
  return {
    environments: [...new Set(uses.flatMap(use => use.environment ? [use.environment] : []))].sort(),
    reasons: [...new Set(uses.map(use => use.reason))].sort(),
  };
}

function needsGitHubImageKey(env: EnvironmentSpec, ci?: string): boolean {
  return ci === 'github-actions' && env.deploy?.strategy === 'branch' && env.deploy.trigger !== 'native'
    && providerRegistry.getMetadata(env.hosting.provider)?.orchestration?.ci?.requiresGitHubPackagePull === true;
}

export function usesGitHubImageKey(spec: ProjectSpec, environment?: string): boolean {
  const ci = resolveDevOpsSelection(spec)?.ci?.provider;
  return Object.entries(spec.environments).some(([name, env]) => (!environment || name === environment) && needsGitHubImageKey(env, ci));
}

/** A log line alone cannot establish which project or saved connection needs a key. */
export function imagePullKeySetup(spec: ProjectSpec | null, project: string, repository: string) {
  if (!spec || resolveDevOpsSelection(spec)?.code.scope !== repository || !usesGitHubImageKey(spec)) return;
  const pull = githubPackagePullSetup(repository);
  if (pull.requiredCredentialKeys.includes('apiToken')) return;
  return connectionSetupDetails('github', { project, ...pull });
}

export function requiredConnectionChecklist(ctx: CommandContext, spec: ProjectSpec, options: {
  environments?: readonly string[];
  gitRemoteUrl?: string;
} = {}) {
  const repository = parseGitHubRepoFromRemote(options.gitRemoteUrl ?? spec.gitRemoteUrl);
  const required = new Map<string, { provider: string; gcpProjectId?: string; stripeMode?: StripeMode; scopeHints: string[]; exactScope?: string; uses: ConnectionUse[] }>();
  const add = (provider: string, environment: string | undefined, reason: string, scopeHints: string[] = [], packagePull = false, exactScope?: string, stripeMode?: StripeMode) => {
    if (options.environments && (!environment || !options.environments.includes(environment))) return;
    const gcpProjectId = environment && usesGcpEnvironmentConnection(provider) ? spec.environments[environment]?.hosting.gcpProjectId : undefined;
    const key = `${provider}:${gcpProjectId ?? ''}:${stripeMode ?? ''}:${exactScope ? `exact:${exactScope}` : scopeHints.join('|')}`;
    const entry = required.get(key) ?? { provider, gcpProjectId, ...(stripeMode ? { stripeMode } : {}), scopeHints, ...(exactScope ? { exactScope } : {}), uses: [] };
    entry.uses.push({ environment, reason, packagePull });
    required.set(key, entry);
  };

  const devops = resolveDevOpsSelection(spec);
  const trackedProject = ctx.repos.projects.findByName(spec.project);
  for (const [envName, envSpec] of Object.entries(spec.environments)) {
    const trackedEnv = trackedProject
      ? ctx.repos.environments.findByProjectAndName(trackedProject.id, envName)
      : null;
    add(envSpec.hosting.provider, envName, 'hosting');
    if (envSpec.database) add(envSpec.database.provider, envName, 'database');
    if (envSpec.cache) add(envSpec.cache.provider, envName, 'cache');
    for (const req of cloudflareConnectionRequirementsForEnvironment(envSpec, trackedEnv)) {
      add('cloudflare', envName, req.reason, req.scopeHints, false, req.exactScope);
    }
    const sendgridReasons = sendgridUsageReasonsForEnvironment(envSpec, trackedEnv);
    if (
      hasSendGridEmail(envSpec.email)
      || (sendgridReasons.includes('persisted_email_binding') && !hasActiveSendGridIntegration())
    ) {
      add('sendgrid', envName, 'transactional email');
    }
    const stripeBindings = parseStripeBindings(trackedEnv);
    const retainedStripe = retainedStripeSettings(stripeBindings);
    if (envSpec.payments?.stripe) {
      const targetScope = retainedStripe.boundScope ?? stripeEnvironmentName(envName, envSpec.payments.stripe);
      const targetMode = envSpec.payments.stripe.mode ?? retainedStripe.boundMode;
      add('stripe', envName, 'payments', [targetScope], false, undefined, targetMode);
    } else if (retainedStripe.boundScope || retainedStripe.boundMode || Object.keys(stripeBindings.catalog.products).length > 0 || Object.keys(stripeBindings.webhooks).length > 0) {
      const targetScope = retainedStripe.boundScope ?? envName;
      add('stripe', envName, 'payments', [targetScope], false, undefined, retainedStripe.boundMode);
    }
    if (envSpec.deploy?.strategy === 'branch' && envSpec.deploy.trigger !== 'native' && devops?.ci) {
      const registration = devOpsProviderRegistry.ciProvider(devops.ci.provider);
      const packagePull = needsGitHubImageKey(envSpec, devops.ci.provider);
      add(
        registration?.connectionProvider ?? devops.ci.provider,
        envName,
        `${devops.ci.provider} deploy workflow`,
        [devops.code.scope], packagePull
      );
    }
    if (envSpec.ios) add('appstoreconnect', envName, 'iOS bundle ID / TestFlight', [envSpec.ios.bundleId]);
    if (envSpec.queues && Object.keys(envSpec.queues).length > 0) add(envSpec.hosting.provider, envName, 'queues');
    for (const storage of Object.values(envSpec.storage ?? {})) add(storage.provider, envName, 'object storage');
  }

  if (spec.github && spec.github.enabled !== false) {
    const repository = spec.github.repository ?? parseGitHubRepoFromRemote(spec.gitRemoteUrl);
    const environment = repositoryEnvironment(spec);
    add('github', environment, 'GitHub repository infrastructure', repository ? [repository] : []);
  }

  const items = Array.from(required.values())
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .flatMap((entry): ChecklistItem[] => {
      if (entry.provider === 'appstoreconnect' && !hasActiveIosIntegration()) {
        return [{
          provider: entry.provider,
          status: 'plugin_missing',
          ...(entry.scopeHints[0] ? { scope: entry.scopeHints[0] } : {}),
          ...summarizeUses(entry.uses),
          guidance: missingAppStorePluginMessage(),
        }];
      }
      if (entry.provider === 'cloudflare' && !hasActiveCloudflareIntegration()) {
        return [{
          provider: entry.provider,
          status: 'plugin_missing',
          ...(entry.scopeHints[0] ? { scope: entry.scopeHints[0] } : {}),
          ...summarizeUses(entry.uses),
          guidance: missingCloudflarePluginMessage(),
        }];
      }
      if (entry.provider === 'sendgrid' && !hasActiveSendGridIntegration()) {
        return [{
          provider: entry.provider,
          status: 'plugin_missing',
          ...(entry.scopeHints[0] ? { scope: entry.scopeHints[0] } : {}),
          ...summarizeUses(entry.uses),
          guidance: missingSendGridPluginMessage(),
        }];
      }
      const connectionProviders = providerRegistry.connectionProviders(entry.provider);
      const { gcpProjectId, scopeHints } = entry;
      if (gcpProjectId) {
        const scope = repository ? gcpConnectionScope(repository, gcpProjectId) : undefined;
        const connection = repository ? findPinnedGcpConnection(ctx.repos.connections, ctx.secretStore, connectionProviders, options.gitRemoteUrl ?? spec.gitRemoteUrl, gcpProjectId) : null;
        let status = connection ? 'unverified' : 'missing';
        if (connection && connection.status === 'verified') {
          try {
            const credentials = ctx.secretStore.decryptObject<Record<string, unknown>>(connection.credentialsEncrypted);
            if (gcpCredentialsMatchProject(credentials, gcpProjectId)) status = 'verified';
          } catch { /* Report an unreadable project connection as unverified. */ }
        }
        return [{ provider: entry.provider, status, ...(scope ? { scope: connection?.scope ?? scope } : {}), ...summarizeUses(entry.uses) }];
      }
      const candidates = connectionProviders.flatMap((connectionProvider) =>
        ctx.repos.connections.findAllByProvider(connectionProvider)
      );
      const connections = usesGcpEnvironmentConnection(entry.provider)
        ? candidates.filter(connection => !connection.scope?.includes('#gcp:'))
        : candidates;
      const exactLookupScope = entry.exactScope
        ? (entry.exactScope === 'global' ? null : entry.exactScope)
        : undefined;
      const scopedConnection = entry.exactScope !== undefined
        ? connectionProviders
          .map((connectionProvider) => ctx.repos.connections.findByProviderAndScope(connectionProvider, exactLookupScope ?? null))
          .find((candidate) => candidate !== null) ?? null
        : scopeHints.length > 0
          ? connectionProviders
            .map((connectionProvider) => ctx.repos.connections.findBestMatchFromHints(connectionProvider, scopeHints))
            .find((candidate) => candidate !== null) ?? null
          : null;
      const verifiedScopedConnection = entry.exactScope !== undefined
        ? (scopedConnection?.status === 'verified' ? scopedConnection : null)
        : scopeHints.length > 0
          ? connectionProviders
            .map((connectionProvider) => ctx.repos.connections.findBestVerifiedMatchFromHints(connectionProvider, scopeHints))
            .find((candidate) => candidate !== null) ?? null
          : null;
      const verified = entry.exactScope !== undefined || scopeHints.length > 0
        ? Boolean(verifiedScopedConnection)
        : connections.some((connection) => connection.status === 'verified');
      const scope = entry.exactScope ?? scopeHints[0];
      let status = 'missing';
      let modeMismatchGuidance: string | undefined;
      if (verified) {
        status = 'verified';
        if (entry.provider === 'stripe' && entry.stripeMode && verifiedScopedConnection) {
          try {
            const creds = ctx.secretStore.decryptObject<{ secretKey?: string; sandboxSecretKey?: string; liveSecretKey?: string }>(verifiedScopedConnection.credentialsEncrypted);
            const supportsMode = creds.secretKey
              ? stripeApiKeyMode(creds.secretKey) === entry.stripeMode
              : entry.stripeMode === 'sandbox' ? Boolean(creds.sandboxSecretKey) : Boolean(creds.liveSecretKey);
            if (!supportsMode) {
              status = 'unverified';
              modeMismatchGuidance = `The saved Stripe connection for "${scope ?? 'global'}" does not provide a ${entry.stripeMode} API key.`;
            }
          } catch {
            status = 'unverified';
            modeMismatchGuidance = 'Hypervibe could not read the saved Stripe credential. Reconnect it before continuing.';
          }
        }
      } else if ((entry.exactScope !== undefined || scopeHints.length > 0) && scopedConnection) {
        status = 'unverified';
      } else if (entry.exactScope === undefined && scopeHints.length === 0 && connections.length > 0) {
        status = 'unverified';
      }
      const base = { provider: entry.provider, ...(scope ? { scope } : {}), ...summarizeUses(entry.uses), status, ...(modeMismatchGuidance ? { guidance: modeMismatchGuidance } : {}) };
      const pulls = entry.uses.filter(use => use.packagePull);
      if (!pulls.length || !scope) return [base];

      const actionContext = { project: spec.project, provider: entry.provider };
      const primaryOnly = entry.uses.filter(use => !use.packagePull);
      const fulfilled = verified && primaryOnly.length ? [{ ...base, ...summarizeUses(primaryOnly) }] : [];
      const pending = verified ? { ...base, ...summarizeUses(pulls) } : base;
      if (verified) {
        try {
          if (githubPackagePullSource({ githubRepo: scope })) return [base];
        } catch {
          return [...fulfilled, {
            ...pending,
            status: 'unverified',
            requiredCredentialKeys: [],
            guidance: 'Hypervibe could not read the saved GitHub credential. Restore local credential access and check the project requirements again.',
          }];
        }
      }
      if (scopedConnection && scopedConnection.status !== 'verified') {
        return [...fulfilled, {
          ...pending,
          status: 'unverified',
          requiredCredentialKeys: [],
          guidance: 'Verify the saved GitHub connection, then check the project requirements again.',
          connectionAction: { ...actionContext, action: 'verify', ...(scopedConnection.scope ? { scope: scopedConnection.scope } : {}) },
        }];
      }
      const setup = githubPackagePullSetup(scope);
      const requiredCredentialKeys = setup.requiredCredentialKeys;
      const keyOnly = requiredCredentialKeys.length === 1;
      return [...fulfilled, {
        ...pending,
        status: 'missing',
        requiredCredentialKeys,
        missingCredentialKeys: verified ? ['packageReadToken'] : requiredCredentialKeys,
        guidance: keyOnly
          ? 'Railway needs one pasted GitHub key (read:packages) to pull the app’s private image. Add it to the saved GitHub connection.'
          : 'Sign in to GitHub with hv_connections provider="github" action="connect". Railway then needs one pasted GitHub key (read:packages) to pull the app’s private image.',
        // Sign in first. The key then goes on the connection that holds GitHub access (no scope for the sign-in).
        connectionAction: keyOnly
          ? { ...actionContext, action: 'describe', ...(setup.scope ? { scope: setup.scope } : {}), role: 'packageReadToken' }
          : { ...actionContext, action: 'describe', scope },
      }];
    });

  return {
    required: items,
    missing: items.filter((item) => item.status !== 'verified'),
  };
}
