// Launch the built server with a repository and database owned by the Swift test.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { SqliteAdapter } from '../../dist/adapters/db/sqlite.adapter.js';
import { ProjectRepository } from '../../dist/adapters/db/repositories/project.repository.js';
import { EnvironmentRepository } from '../../dist/adapters/db/repositories/environment.repository.js';
import { ProjectSpecRepository } from '../../dist/adapters/db/repositories/spec.repository.js';
import { ConnectionRepository } from '../../dist/adapters/db/repositories/connection.repository.js';
import { projectSpecSchema } from '../../dist/domain/spec/spec.schema.js';

globalThis.fetch = async (url) => {
  if (String(url).startsWith('https://web.example.com/')) return new Response('ok');
  if (String(url).endsWith('/actions/workflows')) return Response.json({ total_count: 1, workflows: [{ id: 101, name: 'Hypervibe / release', path: '.github/workflows/hypervibe-release.yml', state: 'active' }] });
  if (process.argv[2] === 'browser-github') {
    if (String(url).endsWith('/user')) return Response.json({ login: 'octo', id: 42 });
    if (String(url).includes('/user/installations?')) return Response.json({ installations: [] });
    if (String(url).endsWith('/repos/example/companion-contract')) return new Response(null, { status: 404 });
  }
  throw new Error('Offline companion contract test');
};
process.env.HYPERVIBE_SECRET_KEY = '00'.repeat(32);
// The client starts one server per operation; seed the repository and database once.
if (!existsSync('.git')) {
  mkdirSync('.hypervibe');
  SqliteAdapter.getInstance().migrate();
  const name = 'companion-contract';
  const scope = `example/${name}`;
  const gitRemoteUrl = `https://github.com/${scope}`;
  execFileSync('git', ['init', '--quiet']);
  execFileSync('git', ['remote', 'add', 'origin', gitRemoteUrl]);
  const project = new ProjectRepository().create({ name, gitRemoteUrl, defaultPlatform: 'cloudrun' });
  const spec = projectSpecSchema.parse({ version: 1, project: name, gitRemoteUrl, primaryEnvironment: 'blue', environments: {
    staging: { production: false, hosting: { provider: 'cloudrun' }, services: { web: { workloadKind: 'web' } },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'main' } },
    // Promotes through CI from the release branch.
    production: { production: true, hosting: { provider: 'cloudrun' }, services: { web: { workloadKind: 'web' } },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'release', autoDeploy: false, promoteFrom: 'staging' } },
    // A custom promotion target: only its settings mark it as one.
    live: { production: true, hosting: { provider: 'cloudrun' }, services: { web: { workloadKind: 'web' } },
      deploy: { strategy: 'branch', trigger: 'ci', branch: 'live', autoDeploy: false, promoteFrom: 'staging' } },
    // No deploy settings at all: a direct deploy.
    blue: { production: true, hosting: { provider: 'cloudrun' }, services: { web: { workloadKind: 'web' } } },
    'product-review': { production: false, hosting: { provider: 'cloudrun' }, services: { web: { workloadKind: 'web' } } },
  } });
  if (process.argv[2] === 'public-health') {
    spec.environments.staging.hosting.provider = 'aws';
    spec.environments.staging.services.private = { workloadKind: 'web', public: false };
    spec.environments.staging.services.worker = { workloadKind: 'worker' };
    new EnvironmentRepository().create({ projectId: project.id, name: 'staging', platformBindings: {
      provider: 'aws', services: Object.fromEntries(['web', 'private', 'worker'].map(name =>
        [name, { serviceId: name, url: 'https://web.example.com/' + name }])),
    } });
  }
  new ProjectSpecRepository().insert(project.id, 1, spec);
  writeFileSync('.hypervibe/spec.json', JSON.stringify(spec));
  // "verified-github" as an argument gives the deployment test a usable GitHub
  // connection; the connections test keeps the plain pending one.
  if (process.argv[2] === 'browser-github') {
    const { getSecretStore } = await import('../../dist/adapters/secrets/secret-store.js');
    const expires = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
    new ConnectionRepository().upsertVerifiedBatch([{ provider: 'github', scope: null, credentialsEncrypted: getSecretStore().encryptObject({
      apiToken: 'fixture-access', refreshToken: 'fixture-refresh', login: 'octo', userId: 42, accessExpiresAt: expires, refreshExpiresAt: expires,
    }) }]);
  } else if (process.argv[2] === 'verified-github') {
    const { getSecretStore } = await import('../../dist/adapters/secrets/secret-store.js');
    const connections = new ConnectionRepository();
    connections.updateStatus(connections.create({ provider: 'github', scope, credentialsEncrypted: getSecretStore().encryptObject({ apiToken: 'fixture-token' }) }).id, 'verified');
  } else {
    new ConnectionRepository().create({ provider: 'github', scope, credentialsEncrypted: 'fixture' });
  }
}
await import('../../dist/mcp.js');
