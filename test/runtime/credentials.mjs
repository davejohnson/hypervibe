// Child process of the Go compatibility test. All inputs are synthetic and
// the parent supplies an isolated, disposable home and data directory.
import { readdirSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { getSecretStore, SecretStore } from '../../.build/runtime-source/adapters/secrets/secret-store.js';
import { initializeDatabase, SqliteAdapter } from '../../.build/runtime-source/adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../.build/runtime-source/adapters/db/repositories/connection.repository.js';
import { CloudSignInRepository } from '../../.build/runtime-source/adapters/db/repositories/cloud-sign-in.repository.js';
import { saveSignIn } from '../../.build/runtime-source/application/saved-sign-ins.js';

const { operation, connection, session, returned } = JSON.parse(readFileSync(0, 'utf8'));
if (process.env.HYPERVIBE_DATA_DIR !== process.cwd() || process.env.HOME !== process.cwd()) {
  throw new Error('Expected an isolated compatibility test directory');
}
const files = readdirSync('.');
if (operation === 'write' ? files.length !== 0 : operation !== 'verify' || !files.includes('hypervibe.db')) {
  throw new Error('Unexpected compatibility fixture state');
}

try {
  const store = getSecretStore();
  initializeDatabase();
  const connections = new ConnectionRepository();
  const provider = 'aws';
  const scope = 'team/app';
  const identity = 'synthetic-account';
  if (operation === 'write') {
    connections.create({ provider, scope, credentialsEncrypted: store.encryptObject(connection) });
    saveSignIn(provider, identity, session);
  } else {
    const saved = connections.findByProviderAndScope(provider, scope);
    const login = new CloudSignInRepository().find(provider, identity);
    if (!saved || !login?.sessionEncrypted) throw new Error('Missing synthetic records');
    for (const [index, [record, expected]] of [
      [saved.credentialsEncrypted, connection], [login.sessionEncrypted, session],
    ].entries()) {
      for (const encrypted of [record, returned[index]]) {
        if (!isDeepStrictEqual(store.decryptObject(encrypted), expected)) throw new Error('Credential round trip failed');
      }
    }
  }
} finally {
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
}
