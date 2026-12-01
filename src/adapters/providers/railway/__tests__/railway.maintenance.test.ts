import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Environment } from '../../../../domain/entities/environment.entity.js';
import { RailwayAdapter } from '../railway.adapter.js';

const projectId = 'railway-project';
const environmentId = 'railway-environment';
const serviceId = 'railway-service';
const reviewedId = 'deployment-before-maintenance';
const restoredId = 'restored-deployment';
const schedule = '0 * * * *';
const snapshot = {
  serviceId, environmentId, deploymentId: reviewedId, workloadKind: 'cron' as const,
  wasRunning: true, numReplicas: 3, sleepApplication: true, cronSchedule: schedule,
};

function fixture() {
  const stored = { ...snapshot };
  const environment: Environment = {
    id: 'environment-1', projectId: 'project-1', name: 'production',
    platformBindings: {
      provider: 'railway', projectId, environmentId, services: { cron: { serviceId } },
      maintenance: { state: 'entering', workloads: { cron: stored } },
    },
    createdAt: new Date(), updatedAt: new Date(),
  };
  const history = { id: reviewedId, projectId, environmentId, serviceId, status: 'REMOVED', canRedeploy: true };
  const state = {
    latestId: 'earlier-failed-attempt', status: 'FAILED', active: false,
    cronSchedule: null as string | null, runningAfterRedeploy: restoredId,
  };
  const updates: Array<Record<string, unknown>> = [];
  const redeployments: string[] = [];
  const request = vi.fn(async (document: unknown, variables?: Record<string, unknown>) => {
    const operation = String(document);
    if (operation.includes('query GetServiceInstance')) {
      expect(variables).toEqual({ serviceId, environmentId });
      return { serviceInstance: {
        numReplicas: 3, sleepApplication: true, cronSchedule: state.cronSchedule,
        activeDeployments: state.active ? [{ id: state.latestId }] : [],
        latestDeployment: { id: state.latestId, status: state.status },
      } };
    }
    if (operation.includes('deployment(id:')) {
      expect(variables).toEqual({ id: reviewedId });
      return { deployment: history };
    }
    if (operation.includes('mutation ServiceInstanceUpdate')) {
      const input = variables?.input as Record<string, unknown>;
      updates.push(input);
      if ('cronSchedule' in input) state.cronSchedule = input.cronSchedule as string | null;
      return { serviceInstanceUpdate: true };
    }
    if (operation.includes('mutation DeploymentRemove')) {
      expect(variables).toEqual({ id: reviewedId });
      Object.assign(state, { latestId: 'earlier-failed-attempt', status: 'FAILED', active: false });
      return { deploymentRemove: true };
    }
    if (operation.includes('deploymentRedeploy(id:')) {
      redeployments.push(String(variables?.id));
      Object.assign(state, { latestId: state.runningAfterRedeploy, status: 'SUCCESS', active: true });
      return { deploymentRedeploy: { id: restoredId } };
    }
    throw new Error('Unexpected Railway operation: ' + operation);
  });
  const adapter = new RailwayAdapter();
  (adapter as unknown as { client: { request: typeof request } }).client = { request };
  return { adapter, environment, stored, history, state, updates, redeployments };
}

afterEach(() => vi.unstubAllEnvs());

describe('RailwayAdapter maintenance', () => {
  it('removes the reviewed deployment, then restores that deployment even when the latest attempt is different', async () => {
    const { adapter, environment, state, updates, redeployments } = fixture();
    Object.assign(state, { latestId: 'newer-deployment', status: 'SUCCESS', active: true, cronSchedule: schedule });
    await expect(adapter.suspendMaintenanceWorkload(environment, snapshot)).resolves.toMatchObject({ success: false });
    expect(updates).toEqual([]);
    state.latestId = reviewedId;
    await expect(adapter.observeMaintenanceWorkload(environment, serviceId, 'cron'))
      .resolves.toMatchObject({ state: 'running', ...snapshot });
    await expect(adapter.suspendMaintenanceWorkload(environment, snapshot)).resolves.toMatchObject({
      success: true, data: { applied: 1, skipped: 0 },
    });
    await expect(adapter.suspendMaintenanceWorkload(environment, snapshot)).resolves.toMatchObject({
      success: true, data: { applied: 0, skipped: 1 },
    });
    await expect(adapter.resumeMaintenanceWorkload(environment, snapshot)).resolves.toMatchObject({
      success: true, data: { applied: 1, skipped: 0 },
    });
    expect(redeployments).toEqual([reviewedId]);
    expect(updates).toEqual([
      { cronSchedule: null }, { numReplicas: 3, sleepApplication: true }, { cronSchedule: schedule },
    ]);
  });

  it('leaves a pre-existing failed service unknown without a matching snapshot and a removed deployment', async () => {
    const { adapter, environment, stored, history } = fixture();
    const observe = () => adapter.observeMaintenanceWorkload(environment, serviceId, 'cron');
    history.status = 'SUCCESS';
    await expect(observe()).resolves.toMatchObject({ state: 'unknown' });
    history.status = 'REMOVED';
    stored.environmentId = 'wrong-environment';
    await expect(observe()).resolves.toMatchObject({ state: 'unknown' });
    stored.environmentId = environmentId;
    stored.wasRunning = false;
    await expect(observe()).resolves.toMatchObject({ state: 'unknown' });
    delete environment.platformBindings.maintenance;
    await expect(observe()).resolves.toMatchObject({ state: 'unknown' });
  });

  it.each([
    ['FAILED', true, null], ['QUEUED', false, null], ['FAILED', false, schedule],
  ] as const)('requires no active deployment, no cron and a stopped status (%s, %s, %s)', async (status, active, cronSchedule) => {
    const { adapter, environment, state } = fixture();
    Object.assign(state, { status, active, cronSchedule });
    await expect(adapter.observeMaintenanceWorkload(environment, serviceId, 'cron')).resolves.toMatchObject({ state: 'unknown' });
  });

  it.each(['id', 'projectId', 'environmentId', 'serviceId'] as const)('blocks restore before any writes if archived deployment %s changed', async field => {
    const { adapter, environment, state, history, updates, redeployments } = fixture();
    Object.assign(state, { latestId: reviewedId, status: 'REMOVED' });
    history[field] = 'different';
    await expect(adapter.resumeMaintenanceWorkload(environment, snapshot)).resolves.toMatchObject({ success: false });
    expect(updates).toEqual([]);
    expect(redeployments).toEqual([]);
  });

  it('keeps cron disabled when a different deployment becomes active during restore', async () => {
    vi.stubEnv('HYPERVIBE_RAILWAY_WAIT_DELAY_MS', '0');
    const { adapter, environment, state, updates, redeployments } = fixture();
    state.runningAfterRedeploy = 'concurrent-deployment';
    await expect(adapter.resumeMaintenanceWorkload(environment, snapshot)).resolves.toMatchObject({ success: false });
    expect(redeployments).toEqual([reviewedId]);
    expect(updates).not.toContainEqual({ cronSchedule: schedule });
  });
});
