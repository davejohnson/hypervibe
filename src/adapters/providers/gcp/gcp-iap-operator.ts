import { OAuth2Client } from 'google-auth-library';

const oauth = new OAuth2Client();
const issuer = 'https://cloud.google.com/iap';

// Only IAP's signed assertion for this dedicated management backend establishes the caller.
export async function googleIapOperator(assertion: string | string[] | undefined, audience: string): Promise<string | undefined> {
  if (typeof assertion !== 'string' || assertion.length > 16384) return;
  try {
    const header = JSON.parse(Buffer.from(assertion.split('.')[0] ?? '', 'base64url').toString());
    if (header?.alg !== 'ES256' || typeof header.kid !== 'string') return;
    const { pubkeys } = await oauth.getIapPublicKeys();
    const ticket = await oauth.verifySignedJwtWithCertsAsync(assertion, pubkeys, audience, [issuer]);
    const identity = ticket.getPayload();
    const now = Math.floor(Date.now() / 1000);
    if (identity && identity.exp > now && identity.exp - identity.iat <= 660 && identity.iat <= now + 30 && now - identity.iat < 660 &&
      /^(?:accounts\.google\.com:)?[1-9]\d{0,32}$/.test(identity.sub) && identity.email && !identity.email.endsWith('.gserviceaccount.com')) return identity.sub;
  } catch { /* No caller authority when Google's assertion cannot be verified. */ }
}

