import { describe, expect, it } from 'vitest';
import { exactTestInboundMxDelete } from '../dns-engine.js';

const zone = { provider: 'cloudflare' as const, zoneId: 'a'.repeat(32), zoneName: 'example.com', scope: { accountId: 'b'.repeat(32) } };
const record = 'c'.repeat(32);
const hostname = 'old.staging.example.com';
const address = 'cloudflare_dns_record.record_f001';
const before = { id: record, zone_id: zone.zoneId, type: 'MX', name: hostname, content: 'mx.sendgrid.net', priority: 10, ttl: 300, proxied: false };
const row = { mode: 'managed', type: 'cloudflare_dns_record', address, change: { before, actions: ['delete'], after: null } };
const verify = (rows: unknown[]) => exactTestInboundMxDelete({ resource_changes: rows }, zone, hostname, address, zone.zoneId + '/' + record);
describe('removing the public MX of a replaced disposable test receiver', () => {
  it('accepts just the saved native MX deletion', () => { expect(verify([row])).toBe(true); });
  it.each([[], [row, row], [{ ...row, change: { ...row.change, actions: ['delete', 'create'] } }],
    [{ ...row, change: { ...row.change, before: { ...before, id: 'd'.repeat(32) } } }],
    [{ ...row, change: { ...row.change, before: { ...before, content: 'elsewhere.example.com' } } }],
  ])('rejects a changed plan or provider identity', (...rows) => { expect(verify(rows)).toBe(false); });
});
