import { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const responseSchema = z.object({
  Status: z.number().int().min(0).max(15), TC: z.boolean(), AD: z.boolean(), CD: z.boolean(),
  Question: z.array(z.object({ name: z.string(), type: z.number().int() })).length(1),
  Answer: z.array(z.object({ name: z.string(), type: z.number().int(), data: z.string() })).max(128).optional(),
});
export type PublicDnsRead = { status: 'known'; code: number; authenticated: boolean; answers: Array<{ name: string; type: number; data: string }> } | { status: 'unknown' };
export const normalizeDnsName = (name: string): string => name.toLowerCase().replace(/\.$/, '');

/** Account-free public DNS observation. No connection credentials enter requests. */
export class PublicDnsClient {
  /** Recursive NS answers can be the child's self-published records. Read the parent's referral independently. */
  async referral(name: string, server: string, signal: AbortSignal): Promise<string[]> {
    if (![name, server].every(value => /^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/.test(value))) throw new Error('Invalid DNS name.');
    const { stdout } = await promisify(execFile)('/usr/bin/dig',
      ['+noall', '+authority', '+norecurse', '+time=3', '+tries=1', '@' + server + '.', name + '.', 'NS'],
      { signal, timeout: 5000, maxBuffer: 32768, env: { HOME: '/var/empty', LC_ALL: 'C' } });
    return stdout.split('\n').flatMap(line => {
      const [owner, ttl, group, type, target, extra] = line.trim().split(/\s+/);
      return normalizeDnsName(owner) === name && /^\d+$/.test(ttl) && group === 'IN' && type === 'NS' && target && !extra ? [target] : [];
    });
  }

  /** Keep the DNSSEC validation outcome while comparing only records that carry application data. */
  async queryRecords(name: string, type: Parameters<PublicDnsClient['query']>[1], signal: AbortSignal): Promise<PublicDnsRead> {
    const read = await this.query(name, type, signal);
    return read.status === 'known' ? { ...read, answers: read.answers.filter(row => row.type !== 46) } : read;
  }

  async query(name: string, type: 1 | 2 | 5 | 6 | 15 | 16 | 28 | 257, signal: AbortSignal): Promise<PublicDnsRead> {
    try {
      const url = new URL('https://dns.google/resolve');
      url.search = new URLSearchParams({ name, type: String(type), cd: 'false', do: 'true', edns_client_subnet: '0.0.0.0/0' }).toString();
      const response = await fetch(url, { method: 'GET', signal, redirect: 'error', headers: { Accept: 'application/json' } });
      if (!response.ok) return { status: 'unknown' };
      const parsed = responseSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.TC || parsed.data.CD
        || normalizeDnsName(parsed.data.Question[0].name) !== name || parsed.data.Question[0].type !== type) return { status: 'unknown' };
      return { status: 'known', code: parsed.data.Status, authenticated: parsed.data.AD, answers: parsed.data.Answer ?? [] };
    } catch {
      // Resolver comments and errors can contain inputs; report only safe state.
      return { status: 'unknown' };
    }
  }
}
