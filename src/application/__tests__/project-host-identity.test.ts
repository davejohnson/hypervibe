import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteAdapter } from '../../adapters/db/sqlite.adapter.js';
import { ConnectionRepository } from '../../adapters/db/repositories/connection.repository.js';
import { ProjectHostGoogleIdentity } from '../../adapters/providers/gcp/project-host-identity.js';
import { SecretStore } from '../../adapters/secrets/secret-store.js';
import { projectSpecSchema } from '../../domain/spec/spec.schema.js';
import { createCommandContext } from '../context.js';
import { resolveEngineContext } from '../infrastructure-engine.js';

const scope = {
  cloudProjectId: 'sample-team-project', cloudProjectNumber: '123456789',
  hostServiceAccountEmail: 'project-manager@sample-team-project.iam.gserviceaccount.com',
  runtimeServiceAccountEmail: 'app-runtime@sample-team-project.iam.gserviceaccount.com',
};
const account = 'instance/service-accounts/' + scope.hostServiceAccountEmail + '/token';
const token = { access_token: 'metadata-only-token', token_type: 'Bearer', expires_in: 1800 };

function metadata(overrides: Record<string, string> = {}, flavor = 'Google') {
  const fields: Record<string, string> = {
    'project/project-id': scope.cloudProjectId,
    'project/numeric-project-id': scope.cloudProjectNumber,
    'instance/service-accounts/default/email': scope.hostServiceAccountEmail,
    [account]: JSON.stringify(token),
    ...overrides,
  };
  const read = vi.fn(async (input: string, init: RequestInit) => {
    const base = 'http://metadata.google.internal/computeMetadata/v1/';
    expect(input.startsWith(base)).toBe(true);
    expect(new Headers(init.headers).get('metadata-flavor')).toBe('Google');
    expect(init.redirect).toBe('error');
    const value = fields[input.slice(base.length)];
    if (value === undefined) throw new Error('Unexpected endpoint');
    return new Response(value, { headers: { 'Metadata-Flavor': flavor } });
  });
  vi.stubGlobal('fetch', read);
  return read;
}

let data: string;
beforeEach(() => {
  data = mkdtempSync(path.join(tmpdir(), 'hv-host-identity-'));
  vi.stubEnv('HYPERVIBE_DATA_DIR', data);
  vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', path.join(data, 'unavailable-desktop-credentials.json'));
  SqliteAdapter.getInstance(path.join(data, 'hypervibe.db')).migrate();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  SqliteAdapter.resetInstance();
  SecretStore.resetInstance();
  rmSync(data, { recursive: true, force: true });
});

it('uses the enrolled Compute identity for engine and API calls without opening a saved cloud connection', async () => {
  const read = metadata();
  const person = vi.spyOn(ConnectionRepository.prototype, 'findByProviderAndScope');
  const ctx = createCommandContext();
  const project = ctx.repos.projects.create({ name: 'team-app', gitRemoteUrl: 'https://github.com/sample/team-app.git' });
  const environment = ctx.repos.environments.create({ projectId: project.id, name: 'production', platformBindings: {
    provider: 'cloudrun', projectId: scope.cloudProjectId, environmentId: 'us-central1', engine: { kind: 'opentofu' },
  } });
  const spec = projectSpecSchema.parse({ version: 1, project: project.name, environments: {
    production: { hosting: { provider: 'cloudrun', region: 'us-central1' }, services: {} },
  } });
  const host = await ProjectHostGoogleIdentity.verify(scope);
  const context = await resolveEngineContext(ctx, project, spec, environment.name, host);
  expect(context).toMatchObject({ environment, gcpProjectId: scope.cloudProjectId, runtimeServiceAccountEmail: scope.runtimeServiceAccountEmail,
    auth: { env: { GOOGLE_OAUTH_ACCESS_TOKEN: token.access_token, GOOGLE_PROJECT: scope.cloudProjectId }, redact: [token.access_token] } });
  if ('blocked' in context) throw new Error(context.blocked);
  expect(await context.adapter.engineAccessToken()).toBe(token.access_token);
  expect(Object.keys(context.auth.env).sort()).toEqual(['GOOGLE_OAUTH_ACCESS_TOKEN', 'GOOGLE_PROJECT']);
  expect(person).not.toHaveBeenCalled();
  const wrongProject = structuredClone(spec);
  wrongProject.environments.production!.hosting.gcpProjectId = 'different-project';
  expect(await resolveEngineContext(ctx, project, wrongProject, environment.name, host)).toHaveProperty('blocked');
  expect(person).not.toHaveBeenCalled();
  read.mockClear();
  expect(await resolveEngineContext(ctx, project, spec, environment.name)).toHaveProperty('blocked');
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ['a different project ID', { 'project/project-id': 'another-project' }],
  ['a different native project number', { 'project/numeric-project-id': '987654321' }],
  ['a substituted host account', { 'instance/service-accounts/default/email': scope.runtimeServiceAccountEmail }],
  ['malformed credentials', { [account]: JSON.stringify({ ...token, token_type: 'Basic' }) }],
  ['an expired credential', { [account]: JSON.stringify({ ...token, expires_in: 0 }) }],
] as const)('rejects %s', async (_description, fields) => {
  metadata(fields);
  await expect(ProjectHostGoogleIdentity.verify(scope)).rejects.toThrow();
});

it('requires the Google metadata header and a separate application runtime in this project', async () => {
  metadata({}, '');
  await expect(ProjectHostGoogleIdentity.verify(scope)).rejects.toThrow();
  const read = metadata();
  await expect(ProjectHostGoogleIdentity.verify({ ...scope, runtimeServiceAccountEmail: scope.hostServiceAccountEmail })).rejects.toThrow();
  await expect(ProjectHostGoogleIdentity.verify({ ...scope, runtimeServiceAccountEmail: 'app-runtime@other-project.iam.gserviceaccount.com' })).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});
