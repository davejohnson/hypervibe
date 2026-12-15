import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import type { GitHubAdapter } from './github.adapter.js';
import type { CiDefinitionDiagnostics } from '../../../domain/ports/devops.port.js';
import { redactSensitiveString } from '../../../utils/redact-sensitive-string.js';

type Reader = Pick<GitHubAdapter, 'getFileContent' | 'observeSecretInventory'>;
type Checkout = { target: string; secret: string; canReview: boolean };

// Only a direct secret reference, optionally falling back to the job's own token,
// can be checked without evaluating the workflow or following arbitrary inputs.
const checkoutToken = /^\$\{\{\s*secrets(?:\.([a-z_][a-z0-9_]{0,254})|\['([a-z_][a-z0-9_]{0,254})'\])(?:\s*\|\|\s*(?:github\.token|secrets\.GITHUB_TOKEN))?\s*\}\}$/i;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i;

function checkouts(source: string, text: string): Checkout[] {
  const doc = parseDocument(text, { logLevel: 'silent' });
  if (doc.errors.length || doc.warnings.length) throw new Error('Unreadable workflow');
  const events = doc.get('on');
  if (events === 'workflow_call' || (isMap(events) && events.has('workflow_call'))
    || (isSeq(events) && events.items.some((_, index) => events.get(index) === 'workflow_call'))) return [];
  const jobs = doc.get('jobs');
  const triggers = isMap(events) ? events.items.map(item => item.key) : isSeq(events) ? events.items : [doc.get('on', true)];
  const supported = triggers.length > 0 && triggers.every(key => isScalar(key) &&
    (key.value === 'schedule' || key.value === 'workflow_dispatch'));
  const found: Checkout[] = [];
  if (!isMap(jobs)) return found;
  for (const job of jobs.items) {
    if (!isMap(job.value)) continue;
    const steps = job.value.get('steps');
    const runner = job.value.get('runs-on');
    const eligible = supported && !job.value.has('environment') && typeof runner === 'string'
      && /^(ubuntu|macos)-(latest|[0-9.]+)$/.test(runner);
    if (!isSeq(steps)) continue;
    for (const step of steps.items) {
      if (!isMap(step)) continue;
      const uses = step.get('uses');
      const inputs = step.get('with');
      if (typeof uses !== 'string' || !/^actions\/checkout@\S+$/i.test(uses) || !isMap(inputs)) continue;
      if (inputs.items.some(({ key }) => isScalar(key) && typeof key.value === 'string'
        && /^(ssh-key|github-server-url)$/i.test(key.value))) continue;
      const target = inputs.get('repository');
      const token = inputs.get('token');
      if (typeof target !== 'string' || !repository.test(target) || target.toLowerCase() === source.toLowerCase()) continue;
      const match = typeof token === 'string' && checkoutToken.exec(token);
      const secret = match && (match[1] ?? match[2]);
      const canReview = eligible && target.split('/')[0].toLowerCase() === source.split('/')[0].toLowerCase();
      if (secret && secret.toUpperCase() !== 'GITHUB_TOKEN') found.push({ target, secret, canReview });
    }
  }
  return found;
}

/** Inspect only the listed repository. A workflow can name arbitrary targets,
 * and the operator's access to them says nothing about the job's access. */
export async function checkoutWarnings(
  github: Reader, owner: string, repo: string, workflows: { path?: string; state: string }[],
  workflowAccess: CiDefinitionDiagnostics['workflowAccess'] = [],
): Promise<string[]> {
  const source = owner + '/' + repo;
  if (!repository.test(source)) return ['Could not verify the repository for the checkout access check.'];
  const files = new Set<string>();
  const warnings = new Set<string>();
  for (const { path, state } of workflows) {
    if (state !== 'active') continue;
    if (typeof path === 'string' && /^\.github\/workflows\/[a-z0-9_.-]+\.ya?ml$/i.test(path)) files.add(path);
    else warnings.add('Some workflow paths could not be checked for checkout access.');
  }

  const references: (Checkout & { file: string })[] = [];
  const paths = [...files].slice(0, 30);
  if (paths.length < files.size) warnings.add('Only the first 30 active workflow files were checked for checkout access.');
  // GitHub returns one page of workflows. Limit simultaneous Contents reads.
  for (let i = 0; i < paths.length; i += 5) {
    const reads = await Promise.allSettled(paths.slice(i, i + 5).map(async file => {
      const text = await github.getFileContent(owner, repo, file);
      if (!text || text.length > 512_000) throw new Error('Workflow unavailable');
      return checkouts(source, text).map(checkout => ({ file, ...checkout }));
    }));
    for (const read of reads) {
      if (read.status === 'fulfilled') references.push(...read.value);
      else warnings.add('Some workflow files could not be checked for checkout access.');
    }
  }

  if (references.length) {
    const inventory = await github.observeSecretInventory(owner, repo);
    const names = new Set(inventory.secrets.map(item => item.name.toUpperCase()));
    for (const { file, target, secret, canReview } of references) {
      if (warnings.size >= 10) {
        warnings.add('Showing the first 10 checkout access warnings.');
        break;
      }
      const context = file + ' checks out ' + target + '. ';
      if (inventory.state !== 'present') {
        warnings.add(context + 'Hypervibe could not verify ' + secret + ' in the repository secrets for ' + source + '. Check GitHub access to secret names.');
      } else if (!names.has(secret.toUpperCase())) {
        const review = canReview && [source, target, file].every(value => redactSensitiveString(value) === value)
          ? 'https://hypervibe.dev/app/workflow-access?' + new URLSearchParams({ source, target, workflow: file.slice('.github/workflows/'.length) })
          : undefined;
        const setup = review ? 'If both repositories are private, review read-only access with the Hypervibe GitHub App at ' + review
          : 'Ask the owner how this workflow gets read-only access. A missing secret does not establish that a personal token is needed.';
        const warning = context + secret + ' is missing from the repository secrets for ' + source
          + '. Check for an organization or environment secret first. If the target is private, the default GitHub token cannot read it. ' + setup;
        if (warnings.has(warning)) continue;
        warnings.add(warning);
        workflowAccess.push({ workflow: file, target, secretName: secret, ...(review && { recommendedSetupUrl: review }) });
      }
    }
  }
  return [...warnings];
}
