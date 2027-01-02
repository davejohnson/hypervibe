import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvalGuidance, withCommandReview } from '../command-review.js';
import { formatCommandResult } from '../presentation.js';
import { commandSuccess } from '../results.js';
import * as browserApprovedRun from '../browser-approved-run.js';
import * as localReviewService from '../local-review-service.js';
import { LocalReviewCatalog } from '../../adapters/storage/local-review-catalog.js';

const planId = '6f1c2b1e-8f0a-4c56-9d55-0d1f3a6f6a10';

const pending = { digest: 'ab'.repeat(32) };
const approved = { ...pending, approvedAt: '2026-01-01T00:00:00Z' };

describe('where a saved plan can be approved', () => {
  it.each([{ frontendAccess: 'lifecycle' }, { recaptchaAccess: 'assessments' }])('resumes browser-approved access with the saved identity for %o', (access) => {
    const id = 'setup-' + planId;
    const guidance = approvalGuidance('hv_connections', id, { planId: id }, { action: 'prepare', provider: 'cloudrun', ...access }, pending)!;
    expect(guidance.hint).toContain(id);
    expect(guidance.hint).not.toContain('adminAuth');
  });

  it('keeps the reviewed Cloud Armor expiry with the browser plan ID', () => {
    const id = 'setup-' + planId;
    const expiresAt = '2027-01-01T01:00:00.000Z';
    const input = { action: 'prepare', provider: 'cloudrun', frontendAccess: 'armorPreview' };
    for (const decision of [pending, approved]) {
      const result = approvalGuidance('hv_connections', id, { planId: id, expiresAt }, input, decision)!;
      expect(result.hint).toContain(id);
      expect(result.hint).toContain(JSON.stringify(expiresAt));
      expect(approvalGuidance('hv_connections', id, { planId: id }, input, decision)).toBeUndefined();
      expect(approvalGuidance('hv_connections', id, { expiresAt }, { ...input, gcpSetupPlanId: id }, decision)).toBeUndefined();
    }
  });

  it('offers chat and the review page for an ordinary plan, with the exact chat call', () => {
    const guidance = approvalGuidance('hv_plan', planId, { planId, confirmActions: ['database:postgres', 'service:old'] }, {}, pending)!;
    expect(guidance.agentInstruction.action).toBe('continue');
    // The plan is shown in chat, not only linked.
    expect(guidance.agentInstruction.message).toContain('Show the user this plan in chat');
    expect(guidance.agentInstruction.message).toContain('Name the cloud target (Google project, AWS account, or Azure subscription) and signed-in cloud account');
    expect(guidance.agentInstruction.message).toContain('They can approve in either place');
    expect(guidance.agentInstruction.message).toContain('Skip the wait if the user already approved this exact plan in chat');
    expect(guidance.agentInstruction.message).toContain('Only while undecided, call hv_review_wait');
    expect(guidance.agentInstruction.message).toContain(`call hv_apply with planId ${planId} and confirmActions exactly ["database:postgres","service:old"].`);
    expect(guidance.agentInstruction.message).toContain(`call hv_apply with planId ${planId} and useBrowserApproval=true.`);
    expect(guidance.hint).toContain('in chat or on the review page');
  });

  it('needs no action ids in chat when nothing in the plan needs confirmation', () => {
    expect(approvalGuidance('hv_plan', planId, { planId, confirmActions: [] }, {}, pending)!.agentInstruction.message).toContain(`call hv_apply with planId ${planId}. If they approve on the review page`);
  });

  it.each(['hv_launch', 'hv_migrate'])('offers both for %s', (command) => {
    const message = approvalGuidance(command, planId, { planId, confirmActions: ['database:postgres'] }, {}, pending)!.agentInstruction.message;
    expect(message).toContain(`continue ${command} with planId ${planId} and confirmActions exactly ["database:postgres"].`);
    expect(message).toContain(`continue ${command} with planId ${planId}, omitting confirmActions.`);
  });

  it('continues without asking once the review page approval is recorded', () => {
    expect(approvalGuidance('hv_plan', planId, { planId, confirmActions: ['a'] }, {}, approved)).toEqual({
      hint: `Call hv_apply with planId ${planId} and useBrowserApproval=true.`,
      agentInstruction: { action: 'continue', message: `The browser approval is recorded. Call hv_apply with planId ${planId} and useBrowserApproval=true.` },
    });
  });

  it('keeps Google Cloud setup and access checks on the review page only', () => {
    for (const id of ['setup-1b2c3d4e-0000-4000-8000-000000000000', 'probe-1b2c3d4e-0000-4000-8000-000000000000']) {
      const guidance = approvalGuidance('hv_connections', id, { planId: id, confirmActions: ['x'] }, { action: 'prepare' }, pending)!;
      expect(guidance.agentInstruction.message).toMatch(/^Share the review link so the user can approve this plan in their browser\./);
      expect(guidance.agentInstruction.message).toContain('Name the cloud target (Google project, AWS account, or Azure subscription) and signed-in cloud account');
      expect(guidance.agentInstruction.message).not.toContain('Skip the wait');
      expect(guidance.agentInstruction.message).not.toContain('in chat');
      expect(guidance.hint).toMatch(/^After browser approval, /);
    }
    expect(approvalGuidance('hv_connections', 'setup-1b2c3d4e-0000-4000-8000-000000000000', {}, { action: 'bootstrap' }, pending)).toBeUndefined();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('surfaces the local review server error instead of silently falling back to a file:// link for browser-only approvals', async () => {
    const setupId = 'setup-' + planId;
    vi.stubEnv('VITEST', '');
    vi.stubEnv('CI', '');
    vi.spyOn(browserApprovedRun, 'localReviewProfile').mockReturnValue('/tmp/hv-profile');
    vi.spyOn(LocalReviewCatalog.prototype, 'get').mockReturnValue({
      id: setupId, planId: setupId, kind: 'plan', title: 'Google Cloud project setup', project: 'demo',
      status: 'Awaiting approval', details: [], aliases: [], approval: { digest: pending.digest },
    });
    vi.spyOn(localReviewService, 'ensureLocalReviewOrigin').mockRejectedValue(
      new Error('A different Hypervibe build keeps restarting on the local review address 127.0.0.1:47832.'),
    );
    const envelope = await withCommandReview('hv_launch', { stopAfter: 'ci-workflow' }, commandSuccess({
      status: 'needs_access', accessId: 'ci-release', htmlPath: `/tmp/${setupId}.html`,
      grants: { planId: setupId, htmlPath: `/tmp/${setupId}.html` },
    }));
    expect(envelope.ok).toBe(true);
    expect(envelope.warnings?.join('\n')).toContain('127.0.0.1:47832');
    const rendered = formatCommandResult('hv_launch', envelope);
    expect(rendered).toContain('127.0.0.1:47832');
    expect(rendered).not.toContain(`file:///tmp/${setupId}.html`);
  });

  it('attaches the saved plan cloudTarget during withCommandReview so setup approvals also display the signed-in user', async () => {
    const setupId = 'setup-' + planId;
    vi.stubEnv('VITEST', '');
    vi.stubEnv('CI', '');
    vi.spyOn(browserApprovedRun, 'localReviewProfile').mockReturnValue('/tmp/hv-profile');
    vi.spyOn(LocalReviewCatalog.prototype, 'get').mockReturnValue({
      id: setupId, planId: setupId, kind: 'plan', title: 'Google Cloud project setup', project: 'demo',
      status: 'Awaiting approval', details: [], aliases: [], approval: { digest: pending.digest },
      report: {
        planId: setupId, project: 'demo', scope: 'Google Cloud project setup',
        cloudTarget: { provider: 'gcp', projectId: 'hv-demo-prod' }, actions: [], blocked: [], warnings: [],
      },
    });
    vi.spyOn(localReviewService, 'ensureLocalReviewOrigin').mockResolvedValue('http://127.0.0.1:47832/v/' + 'a'.repeat(48));
    const envelope = await withCommandReview('hv_connections', { action: 'prepare' }, commandSuccess({ planId: setupId }));
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ cloudTarget: { provider: 'gcp', projectId: 'hv-demo-prod' } });
  });
});
