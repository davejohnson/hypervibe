import { isDeepStrictEqual } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { fetchWithRetry } from '../../../utils/fetch-retry.js';
import { GcpBootstrapClient } from './gcp-bootstrap.client.js';
import { databaseHostGrantTitle, type DatabaseHostAccessTarget, type DatabaseHostGrants } from './tofu/gcp-database-host-access.js';

export interface DatabaseHostTokens { hostToken: string; consumerToken: string }

const policySchema = z.object({ version: z.union([z.literal(1), z.literal(3)]).optional(), etag: z.string().min(1),
  bindings: z.array(z.object({ role: z.string(), members: z.array(z.string()), condition: z.object({
    title: z.string(), expression: z.string(), description: z.string().optional(),
  }).optional() })) });

/** Native observations on both sides of the attachment. Each deployment token stays within its own project. */
export async function observeDatabaseHostAccess(target: DatabaseHostAccessTarget, tokens: DatabaseHostTokens,
  ownerAdminToken: () => Promise<string>, owned: DatabaseHostGrants, desired: DatabaseHostGrants, removing: boolean, read: typeof fetch = fetchWithRetry) {
  const host = target.hostEnvironment;
  const get = async (url: string, token: string, operation: string, post?: object) => {
    const response = await read(url, { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(post && { method: 'POST', body: JSON.stringify(post) }) });
    if (!response.ok) throw new Error('Google could not verify ' + operation + ' (HTTP ' + response.status + ').');
    return response.json().catch(() => { throw new Error('Google did not return a readable response for ' + operation + '.'); });
  };
  const bootstrap = (accessToken: string) => new GcpBootstrapClient({ accessToken, fetch: read, sleep: setTimeout });
  const consumer = bootstrap(tokens.consumerToken);
  const owner = bootstrap(tokens.hostToken);
  const api = 'sqladmin.googleapis.com';
  const hostProject = host.gcpProjectId;
  const members = new Set(Object.values({ ...owned, ...desired }).map(grant => grant.member));
  const readPolicy = async () => {
    const url = 'https://cloudresourcemanager.googleapis.com/v3/projects/' + hostProject + ':getIamPolicy';
    const body = { options: { requestedPolicyVersion: 3 } };
    const initial = await read(url, { method: 'POST', headers: { Authorization: 'Bearer ' + tokens.hostToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    if (initial.status === 403) return get(url, await ownerAdminToken(), 'the database host project IAM policy', body);
    if (!initial.ok) throw new Error('Google could not verify the database host project IAM policy (HTTP ' + initial.status + ').');
    return initial.json().catch(() => { throw new Error('Google did not return a readable IAM policy for the database host project.'); });
  };
  const [consumerApi, ownerApi, instanceResponse, accounts, policyResponse] = await Promise.all([
    consumer.getServiceState(target.consumerProjectId, api), owner.getServiceState(hostProject, api),
    get('https://sqladmin.googleapis.com/v1/projects/' + hostProject + '/instances/' + host.instanceName, tokens.hostToken, 'the original database server'),
    Promise.all([...members].sort().map(async member => {
      const email = member.slice('serviceAccount:'.length);
      const account = await consumer.getServiceAccount(target.consumerProjectId, email.split('@')[0]);
      if (!account || account.email !== email || account.projectId !== target.consumerProjectId || account.disabled || !/^[1-9]\d+$/.test(account.uniqueId)) {
        throw new Error('Google could not verify the original workload service account ' + email + '.');
      }
      return [email, account.uniqueId];
    })),
    readPolicy(),
  ]);
  if (consumerApi !== 'ENABLED' || ownerApi !== 'ENABLED') throw new Error('Cloud SQL Admin API must be enabled on both the application project and the database host project.');
  const verified = z.object({ project: z.literal(hostProject), name: z.literal(host.instanceName), region: z.literal(target.region),
    createTime: z.literal(host.createdAt), connectionName: z.literal(hostProject + ':' + target.region + ':' + host.instanceName),
    state: z.literal('RUNNABLE'), instanceType: z.literal('CLOUD_SQL_INSTANCE'), databaseVersion: z.string().regex(/^POSTGRES_[1-9]\d*$/),
    settings: z.object({ userLabels: z.record(z.string(), z.string()), dataApiAccess: z.string().optional(),
      databaseFlags: z.array(z.object({ name: z.string(), value: z.string() })).optional() }) }).safeParse(instanceResponse);
  if (!verified.success || verified.data.settings.userLabels['managed-by'] !== 'hypervibe'
    || verified.data.settings.userLabels['hv-environment'] !== host.id.toLowerCase() || Object.hasOwn(verified.data.settings.userLabels, 'hv-shared-database')) {
    throw new Error('Google could not verify the original dedicated database instance and its owning environment.');
  }
  if (target.onDemand && !removing && (verified.data.settings.dataApiAccess !== 'ALLOW_DATA_API' ||
    !verified.data.settings.databaseFlags?.some(flag => flag.name === 'cloudsql.iam_authentication' && flag.value === 'on'))) {
    throw new Error('The host instance needs the Cloud SQL Data API and IAM database authentication for this on-demand worker. Review database.allowWorkerQueries on the owning environment, apply its plan (Cloud SQL may restart), then plan this environment again.');
  }
  const policy = policySchema.safeParse(policyResponse);
  if (!policy.success) throw new Error('Google did not return a complete readable IAM policy for the database host project.');
  if (!removing && policy.data.bindings.some(binding => binding.members.some(member => members.has(member))
    && !binding.condition && ['roles/owner', 'roles/editor', 'roles/cloudsql.admin', 'roles/secretmanager.admin', 'roles/secretmanager.secretAccessor',
      'roles/iam.securityAdmin', 'roles/resourcemanager.projectIamAdmin'].includes(binding.role))) {
    throw new Error('A workload identity already holds project-wide administration or secret access in the database host project. Review that grant before attaching this database.');
  }
  const known = Object.values({ ...owned, ...desired });
  const title = databaseHostGrantTitle(target);
  for (const binding of policy.data.bindings.filter(binding => binding.condition?.title === title)) {
    if (binding.members.some(member => !known.some(grant => grant.member === member && grant.role === binding.role))) {
      throw new Error('The host has an unrecorded connection grant for this environment. Recover the original private state before continuing.');
    }
  }
  const observed: DatabaseHostGrants = {};
  for (const [address, grant] of Object.entries({ ...owned, ...desired })) {
    const bindings = policy.data.bindings.filter(binding => binding.members.includes(grant.member) && binding.role === grant.role);
    if (!bindings.length) continue;
    const condition = bindings[0].condition;
    if (bindings.length !== 1 || policy.data.version !== 3 || !condition ||
      !isDeepStrictEqual({ ...condition, description: condition.description ?? '' }, grant.condition[0])) {
      throw new Error('The host project already has a different ' + grant.role + ' grant for ' + grant.member + '. Review its ownership and scope before attaching this database.');
    }
    observed[address] = grant;
  }
  if (!isDeepStrictEqual(observed, owned)) throw new Error('The host project connection grants differ from their private OpenTofu state. Recover the original grant ownership before continuing.');
  return accounts;
}
