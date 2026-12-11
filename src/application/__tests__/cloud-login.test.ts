import { describe, expect, it } from 'vitest';
import { withCloudLogin } from '../cloud-login.js';
import { commandError, commandSuccess } from '../results.js';

describe('adding the machine login to a result', () => {
  const cloudTarget = { provider: 'aws', accountId: '123456789012', region: 'us-west-2' };
  const cloudLogin = { status: 'signed_in', user: 'user/pat', reachesTarget: true } as const;

  it('reads the login for the cloud account the result names and keeps the rest of the result', async () => {
    const asked: unknown[] = [];
    const result = await withCloudLogin(commandSuccess({ planId: 'plan-1', cloudTarget }), async (target) => { asked.push(target); return cloudLogin; });
    expect(asked).toEqual([cloudTarget]);
    expect(result.data).toEqual({ planId: 'plan-1', cloudTarget, cloudLogin });
  });

  it('does not look up a login for a result without a cloud account, or for a failure', async () => {
    const never = async () => { throw new Error('the login was read'); };
    const plain = commandSuccess({ planId: 'plan-1' });
    const failed = commandError('VALIDATION', 'Rejected.', { details: { cloudTarget } });
    expect(await withCloudLogin(plain, never)).toBe(plain);
    expect(await withCloudLogin(failed, never)).toBe(failed);
  });
});
