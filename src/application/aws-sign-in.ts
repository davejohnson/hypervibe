import crypto from 'crypto';
import { browserSignIn, type BrowserSignInResult, type BrowserSignInReview, ProjectSignIns, type RememberLogin } from './browser-sign-in.js';
import { AWS_SIGN_OUT_URL, awsAuthorizeUrl, awsSignInSession, exchangeAwsCode, renewAwsSession, type AwsSignInSession } from '../adapters/providers/aws/aws-signin.client.js';
export { dpopProof, type AwsSignInSession } from '../adapters/providers/aws/aws-signin.client.js';
import type { OperatorLogin } from '../lib/operator-login.js';
import type { ConnectContext } from './local-connect-page.js';
import { awsName } from './saved-sign-ins.js';

/**
 * Hypervibe's own AWS browser sign-in (no AWS CLI): the documented AWS
 * Sign-In OAuth flow used by `aws login` (same-device client, PKCE, DPoP).
 * The person signs in on AWS's own page; Hypervibe receives short-lived
 * credentials. A sign-in for a project's chosen account is saved encrypted
 * and renewed for as long as AWS allows; any other stays in memory.
 */
export type AwsSignInResult = BrowserSignInResult<AwsSignInSession>;

/** What the person approves on the page right after signing in, so setup needs one sign-in and one click. */
export type AwsSignInReview = BrowserSignInReview;

const awsIdentity = (session: AwsSignInSession) => /^arn:aws[^:]*:(iam|sts)::\d{12}:.+/.test(session.identityArn) ? session.identityArn : '';
const awsSavedSignIn = { schema: awsSignInSession, identity: awsIdentity, renew: renewAwsSession };
const awsPrincipal = (session: AwsSignInSession) => session.identityArn.split(':').slice(5).join(':');
export const awsSignIns = new ProjectSignIns<AwsSignInSession>('aws', awsIdentity, session => awsName(session.identityArn));

/** Non-interactive lookup of the project's live or saved renewable AWS sign-in. Never opens a browser. */
export function savedAwsLogin(login: OperatorLogin): Promise<AwsSignInSession | undefined> {
  return awsSignIns.saved(login, awsSavedSignIn, 60_000);
}

/** Permit a fresh browser choice when the previous sign-in is for the wrong account or no longer authorized. */
export function discardAwsSignInSession(session: AwsSignInSession) {
  awsSignIns.discard(session);
}

/**
 * Opens Hypervibe's sign-in page and waits for the person to sign in to AWS.
 * Reuses a live session from this process. Under MCP a later call picks up a
 * sign-in that finished after the wait.
 */
export async function signInToAws(params: { region: string; context?: Partial<ConnectContext>; waitMs?: number; openBrowser?: (url: string) => void; /** Skip Hypervibe's intro page and open AWS's sign-in directly. */ direct?: boolean;
  remember?: RememberLogin;
  review?: (session: AwsSignInSession) => Promise<AwsSignInReview | undefined> }): Promise<AwsSignInResult> {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { held, accept, isCurrent, identity, expectedAccount, repository } = awsSignIns.forProject(params.context?.project, params.remember);
  const context: Partial<ConnectContext> = {
    ...(repository ? { repository } : {}),
    ...(expectedAccount ? { account: expectedAccount } : {}),
    ...params.context,
  };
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
    returnedHtml: (signInHref) => `<h1>Did AWS show 400 Bad Request?</h1>
<p class="lead">AWS does that when this browser still holds an expired AWS session. Sign out of AWS, then sign in again.</p>
<p><a class="button" href="${AWS_SIGN_OUT_URL}" target="_blank" rel="noopener noreferrer">Sign out of AWS ↗</a></p>
<p>Then <a href="${signInHref}">Sign in with AWS ↗</a></p>`,
    sessionLabel: (session) => {
      const principal = awsPrincipal(session);
      return principal ? `${principal} · account ${session.accountId}` : `account ${session.accountId}`;
    },
    sessionSummary: (session) => {
      const principal = awsPrincipal(session);
      return principal ? `${principal} (account ${session.accountId})` : `Account ${session.accountId}`;
    },
    saved: awsSavedSignIn,
  }, held, { ...params, context, accept, isCurrent, identity });
}
