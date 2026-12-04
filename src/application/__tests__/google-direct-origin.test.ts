import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, get } from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { directAddresses, googleDirectTarget, verifyDirectHttps } from '../google-direct-origin.js';
import { PublicDnsClient } from '../../adapters/dns/public-dns.client.js';

describe('direct Google HTTPS evidence', () => {
  it('connects to the chosen IP, sends the mapped SNI and Host, verifies its certificate, and requires a successful health response', async () => {
    const path = mkdtempSync(join(tmpdir(), 'hv-test-direct-https-'));
    const certFile = join(path, 'cert.pem');
    const keyFile = join(path, 'key.pem');
    const hostname = 'app.example.test';
    const seen: unknown[] = [];
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + hostname,
        '-out', certFile, '-keyout', keyFile], { stdio: 'ignore' });
      const cert = readFileSync(certFile);
      const server = createServer({ cert, key: readFileSync(keyFile) }, (req, res) => {
        seen.push([(req.socket as TLSSocket & { servername: string }).servername, req.headers.host, req.url]);
        res.writeHead(req.url === '/healthy' ? 200 : 503).end();
      });
      try {
        await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        const connect: NonNullable<Parameters<typeof verifyDirectHttps>[3]> =
          (options, reply) => get({ ...options, port, ca: cert }, reply);
        expect(await verifyDirectHttps(hostname, '/healthy', '127.0.0.1', connect)).toBe(true);
        expect(await verifyDirectHttps(hostname, '/broken', '127.0.0.1', connect)).toBe(false);
        expect(await verifyDirectHttps('other.example.test', '/healthy', '127.0.0.1', connect)).toBe(false);
        expect(seen).toEqual([[hostname, hostname, '/healthy'], [hostname, hostname, '/broken']]);
      } finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
    } finally { rmSync(path, { recursive: true, force: true }); }
  });

  it('stages an in-zone Google address target when a subdomain mapping supplies IPs', () => {
    const mapping = { state: 'present' as const, domain: 'web.example.com', uid: 'uid', namespace: 'project', serviceName: 'web', ready: true,
      certificate: 'issued', sourceFingerprint: 'observed', dnsRecords: [
        { name: 'web.example.com', key: 'gcp_domain_a', type: 'A' as const, values: ['216.239.32.21'], ttl: 300, proxied: false },
      ] };
    const target = googleDirectTarget(mapping, 'example.com');
    expect(target?.host).toMatch(/^hv-origin-[0-9a-f]+\.example\.com$/);
    expect(target?.records).toEqual([{ ...mapping.dnsRecords[0], name: target!.host }]);
  });

  it('accepts only the reviewed public CNAME and its complete address set', async () => {
    const host = 'www.example.test', target = 'origin.example.test';
    const cname = { name: host, type: 5, data: target + '.' };
    const ipv4 = { name: target, type: 1, data: '192.0.2.1' };
    const required = [{ name: target, key: 'traffic', type: 'A' as const, values: [ipv4.data], ttl: 300 }];
    const query = vi.spyOn(PublicDnsClient.prototype, 'query').mockImplementation(async (_host, type) => ({
      status: 'known', code: 0, authenticated: false, answers: type === 1 ? [cname, ipv4] : [cname],
    }));
    try {
      expect(await directAddresses(host, required, target)).toEqual([ipv4.data]);
      cname.data = 'unrelated.example.test.';
      expect(await directAddresses(host, required, target)).toEqual([]);
    } finally { query.mockRestore(); }
  });

  it('accepts equivalent IPv6 spelling and rejects extra or unrelated DNS answers', async () => {
    const host = 'origin.example.test';
    const rows = [{ name: host + '.', type: 1, data: '192.0.2.2' }, { name: host, type: 28, data: '2001:db8::2' }];
    const query = vi.spyOn(PublicDnsClient.prototype, 'query').mockImplementation(async (_name, type) =>
      ({ status: 'known', code: 0, authenticated: false, answers: rows.filter(row => row.type === type) }));
    try {
      const required = [{ key: 'a', name: host, type: 'A' as const, values: ['192.0.2.2'], ttl: 300 },
        { key: 'aaaa', name: host, type: 'AAAA' as const, values: ['2001:db8:0:0:0:0:0:2'], ttl: 300 }];
      expect(await directAddresses(host, required)).toEqual(['192.0.2.2', '2001:db8::2']);
      rows.push({ name: host, type: 1, data: '192.0.2.4' });
      expect(await directAddresses(host, required)).toEqual([]);
      rows.pop();
      rows[0]!.name = 'wrong.example.test.';
      expect(await directAddresses(host, required)).toEqual([]);
    } finally { query.mockRestore(); }
  });
});
