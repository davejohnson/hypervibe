import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { localSecretRefs } from '../local-secret-refs.js';

describe('finding secret values that are already on this computer', () => {
  it('offers only keys that hold a value, prefers the environment file and flags the shared one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hv-refs-'));
    const own = path.join(dir, '.env.staging');
    const shared = path.join(dir, '.env');
    writeFileSync(own, 'API_KEY=from-staging\nCLIENT_ID=\n');
    writeFileSync(shared, 'API_KEY=from-dev\nCLIENT_ID=dev-client\nUNRELATED=x\n');
    const found = localSecretRefs(['API_KEY', 'CLIENT_ID', 'ABSENT'], [own, path.join(dir, '.env.missing'), shared]);
    expect(found.refs).toEqual({ API_KEY: `dotenv:${own}#API_KEY`, CLIENT_ID: `dotenv:${shared}#CLIENT_ID` });
    expect(found.shared).toEqual(['CLIENT_ID']);
    expect(JSON.stringify(found)).not.toMatch(/from-staging|dev-client/);
  });
});
