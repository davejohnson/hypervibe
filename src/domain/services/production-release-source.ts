import { createRequire } from 'node:module';
import { releaseSource } from './github-release-source.js';

export const productionReleaseSourceProblem = createRequire(import.meta.url)('../../../templates/managed-ci/production-release-source.cjs') as (
  branch: string, workflowRef: string, workflowSha: string, sourceSha: string,
  readRef: (ref: string) => Promise<unknown>, trustedReleaseHead: typeof releaseSource.trustedReleaseHead,
) => Promise<string | undefined>;

/** Both functions come from standalone .cjs templates, so generated source is independent of the TypeScript compiler. */
export const productionReleaseSourceScript = [
  releaseSource.trustedReleaseHead.toString(),
  productionReleaseSourceProblem.toString(),
  "const releaseBranch = Buffer.from(process.env.HYPERVIBE_RELEASE_BRANCH_BASE64, 'base64').toString('utf8');",
  'const problem = await productionReleaseSourceProblem(releaseBranch, context.ref, context.sha,',
  '  process.env.HYPERVIBE_SOURCE_SHA, async ref => (await github.rest.git.getRef({...context.repo, ref})).data, trustedReleaseHead);',
  'if (problem) throw new Error(problem);',
].join('\n');

export function productionReleaseSourceStep(name: string, branch: string, managedDeploy = false): string {
  return [
    '      - name: ' + name,
    ...(managedDeploy ? ["        if: steps.deploy.outputs.operation != 'rollback'"] : []),
    '        uses: actions/github-script@v9',
    '        env:',
    '          HYPERVIBE_RELEASE_BRANCH_BASE64: ' + JSON.stringify(Buffer.from(branch).toString('base64')),
    '          HYPERVIBE_SOURCE_SHA: ' + (managedDeploy ? '${{ steps.deploy.outputs.sha }}' : '${{ github.sha }}'),
    '        with:',
    '          script: |',
    ...productionReleaseSourceScript.split('\n').map(line => '            ' + line),
  ].join('\n') + '\n';
}
