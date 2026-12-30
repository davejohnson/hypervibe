import type { CloudflareTurnstileWidget } from '@hypervibe/hypervibe/plugin';
import { canonicalJsonSha256 } from './diagnostics.js';

export const cloudflareAccountIdPattern = /^[a-f0-9]{32}$/;
export const turnstileSiteKeyPattern = /^[A-Za-z0-9_-]{1,64}$/;
export const turnstileModes = ['managed', 'non-interactive', 'invisible'] as const;
const turnstileHostnamePattern = /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;
const OWNED_TURNSTILE_NAME = /^Hypervibe [A-Za-z0-9 -]{1,28} ([a-f0-9]{24})$/;
const pageSize = 100;

export function turnstileWidgetName(environmentName: string, owner: string): string {
  return `Hypervibe ${environmentName.slice(0, 28)} ${owner.slice(0, 24)}`.replace(/[^a-zA-Z0-9 -]/g, '-');
}

function ownedTurnstileWidgetOwner(name: string): string | undefined {
  return typeof name === 'string' ? OWNED_TURNSTILE_NAME.exec(name)?.[1] : undefined;
}

const failed = () => new Error(
  'Cloudflare could not verify Turnstile for the selected account. Check the account ID and that the connected token includes Account > Turnstile > Edit.'
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseHostname(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized.length > 253 || !turnstileHostnamePattern.test(normalized)) return undefined;
  return normalized;
}

export class CloudflareTurnstile {
  constructor(
    private readonly account: string,
    private readonly token: string,
    private readonly request: typeof fetch = fetch
  ) {
    if (!cloudflareAccountIdPattern.test(account)) throw failed();
  }

  private async get(path: string): Promise<unknown> {
    try {
      const response = await this.request(
        'https://api.cloudflare.com/client/v4/accounts/' + this.account + '/challenges/widgets' + path,
        {
          headers: { Authorization: 'Bearer ' + this.token },
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        }
      );
      if (!response.ok) throw failed();
      return await response.json();
    } catch {
      throw failed();
    }
  }

  private parse(raw: unknown): CloudflareTurnstileWidget {
    if (!isPlainObject(raw)) throw failed();
    const sitekey = raw.sitekey;
    const name = raw.name;
    const rawDomains = raw.domains;
    if (
      typeof sitekey !== 'string'
      || !turnstileSiteKeyPattern.test(sitekey)
      || typeof name !== 'string'
      || name.length > 254
      || !Array.isArray(rawDomains)
    ) {
      throw failed();
    }

    const mode = raw.mode;
    const validMode = typeof mode === 'string' && (turnstileModes as readonly string[]).includes(mode);
    const validDomains = rawDomains.length <= 250
      ? rawDomains.map(parseHostname)
      : [];
    const allDomainsValid = rawDomains.length <= 250 && validDomains.every((d): d is string => d !== undefined);
    const botFight = raw.bot_fight_mode;
    const clearance = raw.clearance_level;
    const ephemeral = raw.ephemeral_id;
    const offlabel = raw.offlabel;
    const region = raw.region;
    const extrasValid = (botFight === undefined || typeof botFight === 'boolean')
      && (clearance === undefined || (typeof clearance === 'string' && /^[a-z_]{1,40}$/.test(clearance)))
      && (ephemeral === undefined || typeof ephemeral === 'boolean')
      && (offlabel === undefined || typeof offlabel === 'boolean')
      && (region === undefined || region === 'world' || region === 'china');

    if (!validMode || !allDomainsValid || !extrasValid) {
      // Another team's widget, an IP hostname for example, must not stop this environment's work.
      if (rawDomains.length > 1000 || rawDomains.some((d) => typeof d !== 'string' || d.length > 253)) {
        throw failed();
      }
      return {
        siteKey: sitekey,
        name,
        domains: (rawDomains as string[]).map((domain) => domain.toLowerCase()).sort(),
        mode: 'managed',
        owner: ownedTurnstileWidgetOwner(name),
        kept: {},
        preservedFingerprint: canonicalJsonSha256(null),
        unsupported: true,
      };
    }

    // The secret and timestamps never enter a fingerprint or a review.
    const {
      sitekey: _id,
      name: _name,
      domains: _domains,
      mode: _mode,
      secret: _secret,
      created_on: _created,
      modified_on: _modified,
      ...preserved
    } = raw;

    return {
      siteKey: sitekey,
      name,
      domains: [...(validDomains as string[])].sort(),
      mode: mode as typeof turnstileModes[number],
      owner: ownedTurnstileWidgetOwner(name),
      kept: {
        bot_fight_mode: botFight as boolean | undefined,
        clearance_level: clearance as string | undefined,
        ephemeral_id: ephemeral as boolean | undefined,
        offlabel: offlabel as boolean | undefined,
        region: region as 'world' | 'china' | undefined,
      },
      preservedFingerprint: canonicalJsonSha256(preserved),
    };
  }

  /** The list omits widget secrets, so reviews read from it and never hold one. */
  async list(): Promise<CloudflareTurnstileWidget[]> {
    const widgets: CloudflareTurnstileWidget[] = [];
    for (let number = 1; ; number++) {
      if (number > 100) throw failed();
      const raw = await this.get('?' + new URLSearchParams({ page: String(number), per_page: String(pageSize) }).toString());
      if (!isPlainObject(raw) || raw.success !== true || !Array.isArray(raw.result) || !isPlainObject(raw.result_info)) {
        throw failed();
      }
      const info = raw.result_info;
      if (info.page !== number) throw failed();
      const perPage = info.per_page;
      if (perPage !== undefined && (typeof perPage !== 'number' || !Number.isInteger(perPage) || perPage <= 0)) {
        throw failed();
      }
      const total = info.total_count;
      if (total !== undefined && (typeof total !== 'number' || !Number.isInteger(total) || total < 0)) {
        throw failed();
      }
      widgets.push(...raw.result.map((entry) => this.parse(entry)));
      const served = perPage ?? pageSize;
      if (raw.result.length < served) {
        if (total !== undefined && total !== widgets.length) throw failed();
        break;
      }
    }
    if (new Set(widgets.map((row) => row.siteKey)).size !== widgets.length) throw failed();
    return widgets;
  }

  async read(id: string): Promise<CloudflareTurnstileWidget> {
    if (!turnstileSiteKeyPattern.test(id)) throw failed();
    const found = (await this.list()).filter((row) => row.siteKey === id);
    if (found.length !== 1) throw failed();
    return found[0]!;
  }

  /** The only private read: the single-widget response carries the secret. */
  async pair(id: string): Promise<{ siteKey: string; secret: string }> {
    if (!turnstileSiteKeyPattern.test(id)) throw failed();
    const raw = await this.get('/' + id);
    if (
      !isPlainObject(raw)
      || raw.success !== true
      || !isPlainObject(raw.result)
      || raw.result.sitekey !== id
      || typeof raw.result.secret !== 'string'
      || raw.result.secret.length === 0
    ) {
      throw failed();
    }
    return { siteKey: id, secret: raw.result.secret };
  }
}
