import crypto from 'crypto';
import { operatorLogin, requireSameOperator } from '../lib/operator-login.js';
import { browserSignIn, type BrowserSignInResult, type BrowserSignInReview, ProjectSignIns, type RememberLogin } from './browser-sign-in.js';
import { AWS_SIGN_OUT_URL, awsAuthorizeUrl, exchangeAwsCode, type AwsSignInSession } from '../adapters/providers/aws/aws-signin.client.js';
export { dpopProof, type AwsSignInSession } from '../adapters/providers/aws/aws-signin.client.js';
import type { ConnectContext } from './local-connect-page.js';

/**
 * Hypervibe's own AWS browser sign-in (no AWS CLI): the documented AWS
 * Sign-In OAuth flow used by `aws login` (same-device client, PKCE, DPoP).
 * The person signs in on AWS's own page; Hypervibe receives short-lived
 * credentials. Only an explicit project account can reuse them across chats.
 */
export type AwsSignInResult = BrowserSignInResult<AwsSignInSession>;

/** What the person approves on the page right after signing in, so setup needs one sign-in and one click. */
export type AwsSignInReview = BrowserSignInReview;

export const awsSignIns = new ProjectSignIns<AwsSignInSession>('aws', session => /^arn:aws[^:]*:(iam|sts)::\d{12}:.+/.test(session.identityArn) ? session.identityArn : '');

/** Permit a fresh browser choice when the previous sign-in is for the wrong account or no longer authorized. */
export function discardAwsSignInSession(session: AwsSignInSession) {
  awsSignIns.discard(session);
  const login = operatorLogin('aws');
  const stored = login?.readAccess?.();
  if (stored?.provider === 'aws' && stored.sessionToken === session.sessionToken) login?.discardAccess?.();
}

/**
 * Opens Hypervibe's sign-in page and waits for the person to sign in to AWS.
 * Reuses a live session from this process. Under MCP a later call picks up a
 * sign-in that finished after the wait.
 */
export async function signInToAws(params: { region: string; context?: Partial<ConnectContext>; waitMs?: number; openBrowser?: (url: string) => void; /** Skip Hypervibe's intro page and open AWS's sign-in directly. */ direct?: boolean;
  remember?: RememberLogin;
  review?: (session: AwsSignInSession) => Promise<AwsSignInReview | undefined> }): Promise<AwsSignInResult> {
  if (!params.remember) {
    const login = operatorLogin('aws', params.context?.project);
    const stored = login?.readAccess?.();
    if (stored?.provider === 'aws') {
      requireSameOperator(login?.identity, stored.identityArn, 'aws');
      return { status: 'signed_in', session: stored };
    }
  }
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { held, accept, isCurrent } = awsSignIns.forProject(params.context?.project, params.remember);
  return browserSignIn<AwsSignInSession>({
    cloud: 'AWS', identityProvider: 'AWS', logName: 'aws', reuseMarginMs: 60_000,
    // A UUID, as the AWS CLI sends.
    newState: () => crypto.randomUUID(),
    origins: (port) => [`http://127.0.0.1:${port}`],
    redirectUri: (port) => `http://127.0.0.1:${port}/oauth/callback`,
    authorizeUrl: (request) => awsAuthorizeUrl(params.region, request),
    isCallback: (url) => url.pathname === '/oauth/callback',
    exchange: ({ code, verifier, redirectUri }) => exchangeAwsCode({ region: params.region, code, verifier, redirectUri, key: privateKey }),
    defaultPurpose: 'set up Hypervibe on your AWS account',
    signInLink: 'authorize', retryLink: 'connect',
    connectNotesHtml: `<p class="muted small">Opens AWS's own sign-in page. Use the account you want your app to run in.</p>
<p class="muted small">AWS shows <em>400 Bad Request</em>? That is an AWS bug with an expired AWS session in this browser. <a href="${AWS_SIGN_OUT_URL}" target="_blank" rel="noopener noreferrer">Sign out of AWS ↗</a>, then click Sign in with AWS again.</p>`,
    sessionLabel: (session) => `account ${session.accountId}`,
    sessionSummary: (session) => `Account ${session.accountId}`,
  }, held, { ...params, accept, isCurrent });
}
