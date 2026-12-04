import { writeFileSync } from 'node:fs';

// The release job receives Google's downloaded Desktop app registration. Extract
// only the public installed-app parameters that Hypervibe actually exchanges.
const invalidRegistration = 'Supply the Google Auth Platform JSON download for a Desktop app with a loopback redirect.';
function desktopClient(raw) {
  if (!raw) return { clientId: '' };
  let registration;
  try {
    registration = JSON.parse(raw);
  } catch {
    throw new Error(invalidRegistration);
  }
  const client = registration?.installed;
  const fields = ['client_id', 'client_secret', 'project_id', 'auth_uri', 'token_uri', 'auth_provider_x509_cert_url', 'redirect_uris'];
  const loopback = ['http://localhost', 'http://127.0.0.1', 'http://[::1]'];
  if (!client || Object.keys(registration).length !== 1 || Object.keys(client).some(key => !fields.includes(key))
      || typeof client.client_id !== 'string' || !/^\d+(?:-[a-z0-9]+)?\.apps\.googleusercontent\.com$/.test(client.client_id)
      || !['https://accounts.google.com/o/oauth2/auth', 'https://accounts.google.com/o/oauth2/v2/auth'].includes(client.auth_uri)
      || client.token_uri !== 'https://oauth2.googleapis.com/token' || !Array.isArray(client.redirect_uris)
      || !client.redirect_uris.length || !client.redirect_uris.every(uri => loopback.includes(uri))
      || (client.client_secret !== undefined && (typeof client.client_secret !== 'string' || !/^GOCSPX-[\w-]{16,128}$/.test(client.client_secret)))) {
    throw new Error(invalidRegistration);
  }
  return { clientId: client.client_id, ...(client.client_secret && { clientSecret: client.client_secret }) };
}

const client = desktopClient(process.env.HYPERVIBE_GOOGLE_DESKTOP_REGISTRATION);
writeFileSync('src/adapters/providers/gcp/google-desktop-client.json', JSON.stringify(client) + '\n');
console.log(client.clientId ? 'Configured Google browser sign-in for this release.' : 'Building without a registered Google browser sign-in client.');
