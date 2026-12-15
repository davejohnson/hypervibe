const { appendFileSync } = require('node:fs');

const endpoint = 'https://hypervibe.dev/api/v1/workflow-checkouts';
const valid = value => typeof value === 'string' && /^[A-Za-z0-9_.=+/-]+$/.test(value);

async function issue(env, request, mask, output) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error('Allow id-token: write on the checkout job.');
  }
  const target = env.CHECKOUT_REPOSITORY;
  if (typeof target !== 'string' || !/^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i.test(target)) {
    throw new Error('Use the approved owner/repository name.');
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.actions.githubusercontent.com')) {
    throw new Error('Use a GitHub-hosted runner.');
  }
  url.searchParams.set('audience', endpoint);
  const response = await request(url, { headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(15000) });
  const proof = response.ok && (await response.json()).value;
  if (!valid(proof)) throw new Error('GitHub could not verify this job.');
  mask(proof);
  const result = await request(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
    headers: { Authorization: 'Bearer ' + proof, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target }) });
  const token = result.status === 201 && (await result.json()).token;
  if (!valid(token)) throw new Error('Check Hypervibe checkout access and start a new run on the current default branch.');
  mask(token);
  output('token=' + token + '\n');
}

async function revoke(env, request) {
  if (!valid(env.CHECKOUT_TOKEN)) throw new Error('Missing checkout credential.');
  const response = await request('https://api.github.com/installation/token', { method: 'DELETE', redirect: 'error',
    headers: { Authorization: 'Bearer ' + env.CHECKOUT_TOKEN }, signal: AbortSignal.timeout(15000) });
  if (response.status !== 204) throw new Error('Could not confirm checkout token revocation.');
}

if (require.main === module) {
  const cleanup = process.argv[2] === 'revoke';
  const work = cleanup ? revoke(process.env, fetch) : issue(process.env, fetch,
    value => console.log('::add-mask::' + value), line => appendFileSync(process.env.GITHUB_OUTPUT, line));
  work.catch(() => {
    console.error(cleanup ? '::error::Could not verify token revocation. Temporary access expires automatically.'
      : '::error::Check id-token: write and the workflow permission in Hypervibe. Start a new run on the current default branch.');
    process.exitCode = 1;
  });
}
module.exports = { issue, revoke };
