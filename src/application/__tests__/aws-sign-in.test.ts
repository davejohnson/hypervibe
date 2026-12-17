import crypto from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { awsSignIns, dpopProof, signInToAws } from '../aws-sign-in.js';

afterEach(() => awsSignIns.clear());

describe('AWS sign-in', () => {
  it('signs a DPoP proof AWS can verify with the embedded public key', () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const [header, payload, signature] = dpopProof(privateKey, 'https://us-east-1.signin.aws.amazon.com/v1/token').split('.');
    const decoded = JSON.parse(Buffer.from(header!, 'base64url').toString());
    expect(decoded).toMatchObject({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256' } });
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toMatchObject({ htm: 'POST', htu: 'https://us-east-1.signin.aws.amazon.com/v1/token' });
    const publicKey = crypto.createPublicKey({ key: decoded.jwk, format: 'jwk' });
    expect(crypto.verify('sha256', Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
  });
});

it('leads with signing out of AWS once the person comes back to the page without having signed in', async () => {
  const waiting = await signInToAws({ region: 'us-east-1', context: { project: 'returning-' + Date.now() }, waitMs: 1, openBrowser: vi.fn() });
  if (waiting.status !== 'waiting') throw new Error('Expected a sign-in page, got ' + waiting.status);
  const first = await (await fetch(waiting.url)).text();
  expect(first).toMatch(/<a class="button" href="https:\/\/us-east-1\.signin\.aws\.amazon\.com\/v1\/authorize[^"]*">Sign in with AWS/);
  expect(first).not.toContain('Did AWS show');
  // AWS answers an expired browser session with a 400 page and never returns; Back is the only way here again.
  const back = await (await fetch(waiting.url)).text();
  expect(back).toContain('Did AWS show 400 Bad Request?');
  expect(back).toMatch(/<a class="button" href="https:\/\/signin\.aws\.amazon\.com\/oauth\?Action=logout[^"]*" target="_blank" rel="noopener noreferrer">Sign out of AWS/);
  expect(back).toMatch(/href="https:\/\/us-east-1\.signin\.aws\.amazon\.com\/v1\/authorize[^"]*">Sign in with AWS/);
});
