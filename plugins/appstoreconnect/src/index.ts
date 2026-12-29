import type {
  HypervibePlugin,
  HypervibePluginSdk,
  PluginCommandContext,
} from '@hypervibe/hypervibe/plugin';
import {
  AppStoreConnectAdapter,
  createAppStoreConnectCredentialsSchema,
  parseAppStoreConnectCredentials,
} from './appstoreconnect.adapter.js';
import {
  resolveAppStoreConnectAdapter,
  resolveAppStoreConnectCredentials,
  summarizeBuild,
} from './appstore-ops.js';
import {
  applyIosAction,
  planIos,
} from './appstore-plan.js';

export {
  AppStoreConnectAdapter,
  createAppStoreConnectCredentialsSchema,
  parseAppStoreConnectCredentials,
  type AppScreenshot,
  type AppScreenshotSet,
  type AppStoreBetaGroup,
  type AppStoreBetaTester,
  type AppStoreConnectBuild,
  type AppStoreConnectCredentials,
  type AppStoreVersion,
  type AppStoreVersionLocalization,
  type ReviewSubmission,
} from './appstoreconnect.adapter.js';
export {
  addTestersToGroup,
  resolveAppStoreConnectAdapter,
  resolveAppStoreConnectCredentials,
  summarizeBuild,
  type BetaTesterInput,
} from './appstore-ops.js';
export {
  IOS_OPERATIONS,
  applyIosAction,
  isIosAction,
  matchProfileGuidance,
  observeIos,
  parseIosBindings,
  planIos,
  type IosBindings,
  type ObservedIos,
} from './appstore-plan.js';

const APPSTORE_SETUP_URL = 'https://appstoreconnect.apple.com/access/integrations/api';
const APPSTORE_SETUP_DOCS_URL = 'https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api';

const STATUS_SECTIONS = ['builds', 'groups', 'testers', 'readiness', 'capabilities'] as const;
type StatusSection = (typeof STATUS_SECTIONS)[number];
type AscPlatform = 'IOS' | 'MAC_OS' | 'TV_OS' | undefined;

function adapterOrThrow(ctx: PluginCommandContext, scopeHint?: string, project?: string): AppStoreConnectAdapter {
  const result = resolveAppStoreConnectAdapter(ctx, scopeHint);
  if ('error' in result) {
    if (result.connectionMissing) {
      const setup = ctx.connectionSetupOptions('appstoreconnect', { project, scope: scopeHint });
      const hint = `${setup.hint ?? ''} For multiple apps/teams use a scoped connection (scope="<bundle id>"). Uploads additionally require the Xcode command line tools (xcode-select --install).`.trim();
      ctx.throwError('MISSING_CONNECTION', result.error, {
        ...setup,
        hint,
      });
    }
    ctx.throwError('MISSING_CONNECTION', result.error, { next: ['hv_connections'] });
  }
  return result.adapter;
}

/**
 * Compute App Store submission readiness for the editable version
 * (build attached, localization metadata, screenshots).
 */
async function computeReadiness(
  adapter: AppStoreConnectAdapter,
  appId: string,
  options: { platform?: AscPlatform; locale: string; screenshotDisplayType: string },
): Promise<Record<string, unknown>> {
  const version = await adapter.getEditableAppStoreVersion(appId, options.platform);
  if (!version) {
    return {
      version: null,
      missing: ['No editable App Store version found (expected PREPARE_FOR_SUBMISSION or similar state). Create a new version in App Store Connect.'],
    };
  }

  const build = await adapter.getAppStoreVersionBuild(version.id);
  const localizations = await adapter.listAppStoreVersionLocalizations(version.id);
  const localization = localizations.find((l) => l.locale.toLowerCase() === options.locale.toLowerCase()) ?? null;

  let screenshotSet: { id: string; screenshotDisplayType: string } | null = null;
  let screenshots: Array<{ id: string; fileName?: string; state?: string }> = [];
  if (localization) {
    const sets = await adapter.listAppScreenshotSets(localization.id);
    screenshotSet = sets.find((s) => s.screenshotDisplayType === options.screenshotDisplayType) ?? null;
    if (screenshotSet) {
      const items = await adapter.listAppScreenshots(screenshotSet.id);
      screenshots = items.map((s) => ({ id: s.id, fileName: s.fileName, state: s.assetDeliveryState?.state }));
    }
  }

  const checks = {
    hasBuildAttached: !!build,
    hasLocalization: !!localization,
    hasDescription: !!localization?.description,
    hasWhatsNew: !!localization?.whatsNew,
    hasScreenshotSet: !!screenshotSet,
    screenshotCount: screenshots.length,
  };
  const missing: string[] = [];
  if (!checks.hasBuildAttached) missing.push('Attach a build to the App Store version');
  if (!checks.hasLocalization) missing.push(`Create localization ${options.locale}`);
  if (checks.hasLocalization && !checks.hasDescription) missing.push(`Set description for ${options.locale}`);
  if (checks.hasLocalization && !checks.hasWhatsNew) missing.push(`Set what's new for ${options.locale}`);
  if (checks.hasLocalization && !checks.hasScreenshotSet) missing.push(`Create screenshot set ${options.screenshotDisplayType} for ${options.locale}`);
  if (checks.hasScreenshotSet && checks.screenshotCount === 0) missing.push(`Upload at least one screenshot for ${options.locale}/${options.screenshotDisplayType}`);

  return {
    version,
    locale: options.locale,
    screenshotDisplayType: options.screenshotDisplayType,
    readinessChecks: checks,
    missing,
    localizations: localizations.map((l) => ({
      id: l.id,
      locale: l.locale,
      hasDescription: !!l.description,
      hasWhatsNew: !!l.whatsNew,
    })),
    screenshotSet,
    screenshots,
  };
}

export function createAppStoreConnectPlugin(sdk: HypervibePluginSdk): HypervibePlugin {
  const { z, definePlugin } = sdk;
  const credentialsSchema = createAppStoreConnectCredentialsSchema(z);
  const platformField = z.enum(['IOS', 'MAC_OS', 'TV_OS']).optional().describe('Platform (default: IOS)');
  const projectField = z
    .string()
    .optional()
    .describe('Project name or id. Omit to auto-detect from the active workspace git repository (or, for local CLI use outside a repository, the only project). Unknown names return the repository candidate and a bounded registered-project list so typos can be corrected safely.');

  return definePlugin({
    apiVersion: 3,
    name: '@hypervibe/plugin-appstoreconnect',
    version: '0.1.0',
    description: 'Apple App Store Connect provider, iOS bundle/capability/TestFlight convergence, and verified App Store review submission.',
    providers: [
      {
        name: 'appstoreconnect',
        displayName: 'App Store Connect',
        category: 'appstore',
        credentialsSchema,
        factory: (credentials) => {
          const parsed = parseAppStoreConnectCredentials(credentials);
          if (!parsed.success) throw new Error(parsed.error);
          const adapter = new AppStoreConnectAdapter();
          adapter.connect(parsed.data);
          return adapter;
        },
        guidance: {
          setupMethod: 'manual',
          displayName: 'App Store Connect',
          tokenType: 'App Store Connect team API key (keyId + issuerId + .p8 private key)',
          setupUrl: APPSTORE_SETUP_URL,
          setupDocsUrl: APPSTORE_SETUP_DOCS_URL,
          permissions: [
            'Create a Team Key under Users and Access -> Integrations (only Account Holder or Admin can generate one).',
            'App Manager role covers TestFlight groups/testers, builds, metadata, and App Store submissions.',
            'Use Admin role if Hypervibe should register bundle IDs and enable capabilities declared in the ios spec — Certificates, Identifiers & Profiles access requires it.',
          ],
          credentialExample: 'hv_connections provider="appstoreconnect" credentialsRef="file:/absolute/path/appstoreconnect.json"',
          notes: [
            'The JSON must include keyId, issuerId, and privateKey. The .p8 private key can only be downloaded once.',
            'Individual (per-user) keys do not work for provisioning operations; use a Team Key.',
          ],
        },
      },
    ],
    iosIntegration: {
      provider: 'appstoreconnect',
      packageName: '@hypervibe/plugin-appstoreconnect',
      plan: (ctx, params) => planIos(ctx, params),
      applyAction: (ctx, params) => applyIosAction(ctx, params),
      ciSecrets: (ctx, { environmentSpec }) => {
        if (!environmentSpec.ios?.release || environmentSpec.ios.release.promoteFrom) {
          return { secrets: [] };
        }
        const resolved = resolveAppStoreConnectCredentials(ctx, environmentSpec.ios.bundleId);
        if ('error' in resolved) {
          return { secrets: [], error: resolved.error };
        }
        return {
          secrets: [
            { name: 'APP_STORE_CONNECT_KEY_ID', value: resolved.credentials.keyId },
            { name: 'APP_STORE_CONNECT_ISSUER_ID', value: resolved.credentials.issuerId },
            { name: 'APP_STORE_CONNECT_PRIVATE_KEY', value: resolved.credentials.privateKey },
          ],
        };
      },
      submissionClient: (ctx, scopeHint) => {
        const apple = resolveAppStoreConnectAdapter(ctx, scopeHint);
        if ('error' in apple) return apple;
        return { client: apple.adapter };
      },
    },
    commands: [
      {
        name: 'hv_appstore_status',
        description: `Read-only App Store Connect overview for an app: TestFlight builds, beta groups, testers, App Store submission readiness, and App ID capabilities. Use include to limit scope. Requires an appstoreconnect connection (API key from ${APPSTORE_SETUP_URL}).`,
        presentationLabel: 'APP STORE STATUS',
        access: 'read',
        inputShape: {
          appIdentifier: z.string().describe('App bundle identifier (e.g. com.example.myapp)'),
          include: z.array(z.enum(STATUS_SECTIONS)).optional().describe('Sections to include (default: all of builds, groups, testers, readiness, capabilities)'),
          platform: platformField,
          locale: z.string().optional().describe('Localization to inspect for readiness (default: en-US)'),
          screenshotDisplayType: z.string().optional().describe('Screenshot display type to inspect for readiness (default: APP_IPHONE_65)'),
          limit: z.number().int().min(1).max(200).optional().describe('Max builds/testers to return (default: 10 builds, 200 testers)'),
        },
        execute: async (ctx, rawArgs) => {
          const appIdentifier = String(rawArgs.appIdentifier);
          const include = Array.isArray(rawArgs.include) ? rawArgs.include as StatusSection[] : undefined;
          const platform = rawArgs.platform as AscPlatform;
          const locale = typeof rawArgs.locale === 'string' ? rawArgs.locale : undefined;
          const screenshotDisplayType = typeof rawArgs.screenshotDisplayType === 'string' ? rawArgs.screenshotDisplayType : undefined;
          const limit = typeof rawArgs.limit === 'number' ? rawArgs.limit : undefined;

          const adapter = adapterOrThrow(ctx, appIdentifier);
          const sections = new Set<StatusSection>(include?.length ? include : STATUS_SECTIONS);
          const selectedSections = [...sections];
          const resolvedPlatform = platform ?? 'IOS';
          const resolvedLocale = locale ?? 'en-US';
          const resolvedScreenshotDisplayType = screenshotDisplayType ?? 'APP_IPHONE_65';
          const warnings: string[] = [
            ...(ctx.ignoredOptionWarnings('hv_appstore_status', `include=${JSON.stringify(selectedSections)}`, {
              platform: sections.has('readiness') ? undefined : platform,
              locale: sections.has('readiness') ? undefined : locale,
              screenshotDisplayType: sections.has('readiness') ? undefined : screenshotDisplayType,
              limit: sections.has('builds') || sections.has('testers') ? undefined : limit,
            }) ?? []),
          ];

          const app = await adapter.findAppByBundleId(appIdentifier);
          if (!app && (sections.has('builds') || sections.has('groups') || sections.has('testers') || sections.has('readiness'))) {
            ctx.throwError('NOT_FOUND', `App not found for bundle ID: ${appIdentifier}.`, {
              hint: 'Create the app in App Store Connect first, or check the bundle identifier. App ID capabilities are converged from the environment ios spec through hv_plan/hv_apply.',
            });
          }

          const data: Record<string, unknown> = { app };
          const section = async (name: StatusSection, fn: () => Promise<unknown>) => {
            if (!sections.has(name)) return;
            try {
              data[name] = await fn();
            } catch (error) {
              warnings.push(`Failed to load ${name}: ${ctx.describeError(error)}`);
            }
          };

          await section('builds', async () => {
            const requestedLimit = limit ?? 10;
            const builds = await adapter.listBuilds({ appId: app!.id, limit: requestedLimit });
            // Provider pagination is an optimization, not the public command
            // boundary. Keep the result bounded if the API/adapter over-returns.
            return builds.slice(0, requestedLimit).map(summarizeBuild);
          });
          await section('groups', () => adapter.listBetaGroups(app!.id));
          await section('testers', async () => {
            const requestedLimit = limit ?? 200;
            const testers = await adapter.listBetaTesters({ appId: app!.id, limit: requestedLimit });
            return testers.slice(0, requestedLimit);
          });
          await section('readiness', () => computeReadiness(adapter, app!.id, {
            platform: resolvedPlatform,
            locale: resolvedLocale,
            screenshotDisplayType: resolvedScreenshotDisplayType,
          }));
          await section('capabilities', async () => {
            const bundleId = await adapter.findBundleIdByIdentifier(appIdentifier);
            if (!bundleId) return { bundleId: null, capabilities: [], note: `Bundle ID not registered: ${appIdentifier}. Declare it in the environment ios spec and run hv_plan/hv_apply.` };
            return { bundleId, capabilities: await adapter.getBundleIdCapabilities(bundleId.id) };
          });

          return ctx.commandSuccess(data, { warnings });
        },
      },
      {
        name: 'hv_appstore_submit',
        description: 'Preview and explicitly confirm promotion of an exact tested TestFlight build to App Store review. Verifies manifest contents, compatible deployed server evidence, and the attached Apple build. An optional ios.release.promoteFrom selects the beta environment; confirmation preserves the exact selected runs and release fingerprint.',
        presentationLabel: 'APP STORE SUBMIT',
        access: 'write',
        inputShape: {
          project: projectField,
          environment: z.string().min(1).describe('Target environment whose deployed server gates submission'),
          appIdentifier: z.string().describe('App bundle identifier (e.g. com.example.myapp)'),
          platform: platformField,
          iosRunId: z.string().regex(/^[1-9][0-9]*$/).optional().describe('Exact successful beta workflow run. Omit for a preview of the latest available release.'),
          serverRunId: z.string().regex(/^[1-9][0-9]*$/).optional().describe('Exact successful target server run. Omit for a preview of the latest available release.'),
          releaseFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('Exact release fingerprint returned by the preview'),
          confirm: z.boolean().optional().describe('Approve the exact previewed build and run selection for App Store review'),
        },
        execute: async (ctx, rawArgs) => {
          if (!ctx.submitAppStoreRelease) {
            return ctx.commandError('UNSUPPORTED', 'App Store release submission is not available in this context.');
          }
          return ctx.submitAppStoreRelease({
            ...(typeof rawArgs.project === 'string' ? { project: rawArgs.project } : {}),
            environment: String(rawArgs.environment),
            appIdentifier: String(rawArgs.appIdentifier),
            ...(rawArgs.platform !== undefined ? { platform: rawArgs.platform as 'IOS' | 'MAC_OS' | 'TV_OS' } : {}),
            ...(typeof rawArgs.iosRunId === 'string' ? { iosRunId: rawArgs.iosRunId } : {}),
            ...(typeof rawArgs.serverRunId === 'string' ? { serverRunId: rawArgs.serverRunId } : {}),
            ...(typeof rawArgs.releaseFingerprint === 'string' ? { releaseFingerprint: rawArgs.releaseFingerprint } : {}),
            ...(typeof rawArgs.confirm === 'boolean' ? { confirm: rawArgs.confirm } : {}),
          });
        },
      },
    ],
    skill: [
      'Use `@hypervibe/plugin-appstoreconnect` to manage iOS App Store Connect resources and verified App Store releases:',
      '1. Connect with a Team API key (`keyId`, `issuerId`, `.p8` `privateKey`) via `hv_connections provider="appstoreconnect"`.',
      '2. Declare `ios` (bundle ID, capabilities, TestFlight groups/testers, and managed `release`) in `hv_spec`, then converge via `hv_plan` and `hv_apply`.',
      '3. Use `hv_appstore_status` for read-only TestFlight builds, groups, testers, submission readiness, and App ID capabilities.',
      '4. Use `hv_appstore_submit` to preview and explicitly confirm promoting a verified TestFlight build and compatible deployed server release to App Store review.',
    ].join('\n'),
  });
}

export default createAppStoreConnectPlugin;
