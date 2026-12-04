import { z } from 'zod';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { recaptchaHostname, siteKeyPattern } from '../../../domain/spec/recaptcha.js';

const webSettings = z.object({
  integrationType: z.string(), allowedDomains: z.array(recaptchaHostname).max(250).optional(), allowAllDomains: z.boolean().optional(),
});
const key = z.object({
  name: z.string(), displayName: z.string(), createTime: z.iso.datetime({ offset: true }),
  webSettings: webSettings.optional(), labels: z.record(z.string(), z.string()).optional(),
  testingOptions: z.unknown().optional(), wafSettings: z.unknown().optional(),
});
export interface GoogleRecaptchaKey {
  siteKey: string; displayName: string; createTime: string; owner?: string; domains: string[];
  allowAll: boolean; websiteScore: boolean;
  /** The provider can resend sibling labels and web settings in its PATCH. */
  configurationFingerprint?: string;
  preservedFingerprint?: string;
}
export const ownerLabel = 'hypervibe-recaptcha-owner';
export class RecaptchaServiceDisabled extends Error {}
const failed = () => new Error('Google reCAPTCHA could not verify the selected key. Check the Google project, enabled reCAPTCHA Enterprise API, and the connected identity’s key permissions.');
export class GoogleRecaptcha {
  constructor(private readonly project: string, private readonly number: string, private readonly token: string,
    private readonly request: typeof fetch = fetch) {}

  private async get(path: string): Promise<unknown> {
    try {
      const response = await this.request('https://recaptchaenterprise.googleapis.com/v1/projects/' + this.project + '/keys' + path, {
        headers: { Authorization: 'Bearer ' + this.token }, redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 403) {
        const denied = z.object({ error: z.object({ details: z.array(z.unknown()) }) }).safeParse(await response.json());
        const disabled = z.object({ '@type': z.literal('type.googleapis.com/google.rpc.ErrorInfo'), reason: z.literal('SERVICE_DISABLED'),
          metadata: z.object({ service: z.literal('recaptchaenterprise.googleapis.com'), consumer: z.string() }) });
        if (denied.success && denied.data.error.details.some(detail => {
          const result = disabled.safeParse(detail);
          return result.success && [this.project, this.number].some(parent => result.data.metadata.consumer === 'projects/' + parent);
        })) {
          throw new RecaptchaServiceDisabled(`Google reports that the reCAPTCHA Enterprise API is disabled in ${this.project}. Check that this Google project owns the intended keys. Its API access page is https://console.cloud.google.com/apis/library/recaptchaenterprise.googleapis.com?project=${this.project}. After access is enabled, review the key again.`);
        }
        throw failed();
      }
      if (!response.ok) throw failed();
      return await response.json();
    } catch (error) {
      if (error instanceof RecaptchaServiceDisabled) throw error;
      throw failed();
    }
  }

  private parse(raw: unknown): GoogleRecaptchaKey {
    const parsed = key.safeParse(raw);
    if (!parsed.success) throw failed();
    const { name, createTime, displayName, webSettings, labels, wafSettings, testingOptions } = parsed.data;
    const parts = name.split('/');
    if (parts.length !== 4 || parts[0] !== 'projects' || ![this.project, this.number].includes(parts[1]!)
      || parts[2] !== 'keys' || !siteKeyPattern.test(parts[3]!)) throw failed();
    const document = z.record(z.string(), z.unknown()).parse(raw);
    const web = z.record(z.string(), z.unknown()).parse(document.webSettings ?? {});
    const { allowedDomains: _domains, allowAllDomains: _all, ...preservedWeb } = web;
    const { [ownerLabel]: _owner, ...preservedLabels } = labels ?? {};
    const preserved = { ...document, name: parts[3], labels: preservedLabels, webSettings: preservedWeb };
    return { siteKey: parts[3]!, configurationFingerprint: canonicalJsonSha256({ ...document, name: parts[3] }),
      preservedFingerprint: canonicalJsonSha256(preserved), createTime, displayName, owner: labels?.[ownerLabel],
      domains: [...(webSettings?.allowedDomains ?? [])].sort(), allowAll: webSettings?.allowAllDomains ?? false,
      websiteScore: webSettings?.integrationType === 'SCORE' && wafSettings == null && testingOptions == null };
  }

  async read(id: string): Promise<GoogleRecaptchaKey> {
    if (!siteKeyPattern.test(id)) throw failed();
    const current = this.parse(await this.get('/' + id));
    if (current.siteKey !== id) throw failed();
    return current;
  }

  async list(): Promise<GoogleRecaptchaKey[]> {
    const keys: GoogleRecaptchaKey[] = [];
    const pages = new Set<string>();
    let next = '';
    do {
      if (pages.has(next) || pages.size >= 100) throw failed();
      pages.add(next);
      const query = new URLSearchParams({ pageSize: '1000', ...(next && { pageToken: next }) });
      const page = z.object({ keys: z.array(z.unknown()).optional(), nextPageToken: z.string().optional() })
        .strict().safeParse(await this.get('?' + query.toString()));
      if (!page.success) throw failed();
      keys.push(...(page.data.keys ?? []).map(raw => this.parse(raw)));
      next = page.data.nextPageToken ?? '';
    } while (next);
    if (new Set(keys.map(row => row.siteKey)).size !== keys.length) throw failed();
    return keys;
  }

  async pair(id: string): Promise<{ siteKey: string; legacySecret: string }> {
    if (!siteKeyPattern.test(id)) throw failed();
    const response = z.object({ legacySecretKey: z.string().min(1) }).safeParse(await this.get('/' + id + ':retrieveLegacySecretKey'));
    if (!response.success) throw failed();
    return { siteKey: id, legacySecret: response.data.legacySecretKey };
  }
}
