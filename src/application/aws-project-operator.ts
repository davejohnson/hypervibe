import { assumeAwsProjectRole } from '../adapters/providers/aws/tofu/aws-engine.backend.js';
import type { EngineAuthentication } from '../domain/ports/infrastructure-engine.port.js';
import { canonicalJsonSha256 } from '../lib/canonical-json.js';
import { discardAwsSignInSession, signInToAws } from './aws-sign-in.js';

export const awsProjectStateBucket = (repository: string, projectName: string, account: string, region: string) =>
  'hv-state-' + canonicalJsonSha256([repository.toLowerCase(), projectName, account, region]).slice(0, 24);

/** A personal AWS console sign-in supplies credentials in memory. The account
 * checks IAM authority again on every assumption, including an approved apply. */
export async function awsProjectOperatorAuthentication(account: string, region: string, bucket: string, project: string, repository: string,
  signal?: AbortSignal): Promise<EngineAuthentication | { blocked: string }> {
  const login = await signInToAws({ region, context: { project, repository, purpose: 'manage the infrastructure recorded in this project’s AWS account' } });
  if (login.status !== 'signed_in') {
    const blocked = login.status === 'waiting'
      ? (login.message.includes(login.url) ? `Finish your AWS sign-in: ${login.message}` : `Finish your AWS sign-in at ${login.url}`)
      : login.message;
    return { blocked };
  }
  const denied = (blocked: string) => { discardAwsSignInSession(login.session); return { blocked }; };
  if (login.session.accountId !== account) return denied('Your AWS sign-in belongs to a different account than the recorded project.');
  if (login.session.identityArn === `arn:aws:iam::${account}:root`) return denied('Sign in as an IAM user or IAM Identity Center user with permission to assume the project role. AWS prevents the account root user from assuming roles.');
  const auth = await assumeAwsProjectRole(account, region, bucket, login.session, signal);
  return 'blocked' in auth ? denied(auth.blocked) : auth;
}
