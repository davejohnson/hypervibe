import { z } from 'zod';
import { canonicalJsonSha256 } from '../../../lib/canonical-json.js';
import { recaptchaHostname } from '../../../domain/spec/recaptcha.js';
import { cloudflareAccountIdPattern, turnstileModes, turnstileSiteKeyPattern } from '../../../domain/spec/turnstile.js';

const widget = z.object({
  sitekey: z.string().regex(turnstileSiteKeyPattern), name: z.string().max(254),
  domains: z.array(recaptchaHostname).max(250), mode: z.enum(turnstileModes),
  bot_fight_mode: z.boolean().optional(), clearance_level: z.string().regex(/^[a-z_]{1,40}$/).optional(),
  ephemeral_id: z.boolean().optional(), offlabel: z.boolean().optional(), region: z.enum(['world', 'china']).optional(),
}).passthrough();
/** Enough of any widget to see whether it collides with a new one. */
const otherWidget = z.object({ sitekey: z.string().regex(turnstileSiteKeyPattern), name: z.string().max(254),
  domains: z.array(z.string().max(253)).max(1000) }).passthrough();
const pageSize = 100;
const page = z.object({ success: z.literal(true), result: z.array(z.unknown()),
  result_info: z.object({ page: z.number().int().positive(), per_page: z.number().int().positive().optional(),
    total_count: z.number().int().nonnegative().optional() }).passthrough() }).passthrough();

export interface CloudflareTurnstileWidget {
  siteKey: string; name: string; domains: string[]; mode: typeof turnstileModes[number];
  /** Widgets carry no labels, so the locally built name is the ownership record. */
  owner?: string;
  /** Settings this environment does not choose. An update sends them back unchanged so Cloudflare cannot reset them. */
  kept: { bot_fight_mode?: boolean; clearance_level?: string; ephemeral_id?: boolean; offlabel?: boolean; region?: 'world' | 'china' };
  /** Every setting other than the name, hostnames and mode. */
  preservedFingerprint: string;
  /** Has a hostname or setting outside what Hypervibe manages. Listed so it still blocks a colliding create; never managed. */
  unsupported?: true;
}

/** `Hypervibe <environment> <owner>`: built locally, so a cloud-returned name never enters a review as free text. */
export function turnstileWidgetName(environmentName: string, owner: string): string {
  return `Hypervibe ${environmentName.slice(0, 28)} ${owner.slice(0, 24)}`.replace(/[^a-zA-Z0-9 -]/g, '-');
}
const ownedName = /^Hypervibe [A-Za-z0-9 -]{1,28} ([a-f0-9]{24})$/;

const failed = () => new Error('Cloudflare could not verify Turnstile for the selected account. Check the account ID and that the connected token includes Account > Turnstile > Edit.');

export class CloudflareTurnstile {
  constructor(private readonly account: string, private readonly token: string, private readonly request: typeof fetch = fetch) {
    if (!cloudflareAccountIdPattern.test(account)) throw failed();
  }

  private async get(path: string): Promise<unknown> {
    try {
      const response = await this.request('https://api.cloudflare.com/client/v4/accounts/' + this.account + '/challenges/widgets' + path, {
        headers: { Authorization: 'Bearer ' + this.token }, redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw failed();
      return await response.json();
    } catch { throw failed(); }
  }

  private parse(raw: unknown): CloudflareTurnstileWidget {
    const parsed = widget.safeParse(raw);
    if (!parsed.success) {
      // Another team's widget, an IP hostname for example, must not stop this environment's work.
      const other = otherWidget.safeParse(raw);
      if (!other.success) throw failed();
      return { siteKey: other.data.sitekey, name: other.data.name, domains: other.data.domains.map(domain => domain.toLowerCase()).sort(),
        mode: 'managed', owner: ownedName.exec(other.data.name)?.[1], kept: {}, preservedFingerprint: canonicalJsonSha256(null), unsupported: true };
    }
    const { sitekey, name, domains, mode, bot_fight_mode, clearance_level, ephemeral_id, offlabel, region } = parsed.data;
    // The secret and timestamps never enter a fingerprint or a review.
    const { sitekey: _id, name: _name, domains: _domains, mode: _mode, secret: _secret, created_on: _created, modified_on: _modified,
      ...preserved } = z.record(z.string(), z.unknown()).parse(raw);
    return { siteKey: sitekey, name, domains: [...domains].sort(), mode, owner: ownedName.exec(name)?.[1],
      kept: { bot_fight_mode, clearance_level, ephemeral_id, offlabel, region },
      preservedFingerprint: canonicalJsonSha256(preserved) };
  }

  /** The list omits widget secrets, so reviews read from it and never hold one. */
  async list(): Promise<CloudflareTurnstileWidget[]> {
    const widgets: CloudflareTurnstileWidget[] = [];
    for (let number = 1; ; number++) {
      if (number > 100) throw failed();
      const answer = page.safeParse(await this.get('?' + new URLSearchParams({ page: String(number), per_page: String(pageSize) }).toString()));
      if (!answer.success || answer.data.result_info.page !== number) throw failed();
      widgets.push(...answer.data.result.map(raw => this.parse(raw)));
      // Stop only on a page shorter than Cloudflare says it serves, and never trust a total that disagrees.
      const { per_page: served = pageSize, total_count: total } = answer.data.result_info;
      if (answer.data.result.length < served) {
        if (total !== undefined && total !== widgets.length) throw failed();
        break;
      }
    }
    if (new Set(widgets.map(row => row.siteKey)).size !== widgets.length) throw failed();
    return widgets;
  }

  async read(id: string): Promise<CloudflareTurnstileWidget> {
    if (!turnstileSiteKeyPattern.test(id)) throw failed();
    const found = (await this.list()).filter(row => row.siteKey === id);
    if (found.length !== 1) throw failed();
    return found[0]!;
  }

  /** The only private read: the single-widget response carries the secret. */
  async pair(id: string): Promise<{ siteKey: string; secret: string }> {
    if (!turnstileSiteKeyPattern.test(id)) throw failed();
    const response = z.object({ success: z.literal(true), result: z.object({ sitekey: z.literal(id), secret: z.string().min(1) }).passthrough() })
      .passthrough().safeParse(await this.get('/' + id));
    if (!response.success) throw failed();
    return { siteKey: id, secret: response.data.result.secret };
  }
}
