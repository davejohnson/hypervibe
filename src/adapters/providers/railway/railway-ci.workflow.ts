import { productionReleaseSourceScript } from '../../../domain/services/production-release-source.js';
import type { BranchDeployStepResult, BranchDeployTarget, CiWorkflowDiagnostic } from '../../../domain/ports/ci-deploy.port.js';
import {
  buildDockerfileStep,
  providerListValueOrVariable,
  providerValueOrVariable,
} from '../../../domain/services/github-actions-workflow.js';
import type { ConnectionSetupDetails } from '../../../domain/services/connection-guidance.js';

export const RAILWAY_CI_REQUIRED_SECRETS = ['RAILWAY_API_TOKEN', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN'];

export function diagnoseRailwayWorkflowLog(text: string, imageKeySetup: () => ConnectionSetupDetails | undefined): CiWorkflowDiagnostic[] {
  const diagnostics: CiWorkflowDiagnostic[] = [];
  const runtimeErrors = text
    .split(/\r?\n/)
    .filter((line) => /##\[error\]|\b(?:Error|ERROR):/.test(line))
    .join('\n');

  if (
    /docker buildx imagetools inspect/i.test(text)
    && /ghcr\.io/i.test(text)
    && /403 Forbidden/i.test(text)
  ) {
    const connectionSetup = imageKeySetup();
    diagnostics.push({
      code: 'GHCR_IMAGE_PULL_FORBIDDEN',
      ...(connectionSetup && { connectionSetup }),
      severity: 'error',
      summary: connectionSetup
        ? 'The workflow pushed the image, but IMAGE_REGISTRY_USERNAME/IMAGE_REGISTRY_TOKEN cannot read it back from GHCR. Railway is not called until this check passes, so Railway will show no new deploy attempt.'
        : 'GitHub Packages refused access to the image.',
      evidence: 'docker buildx imagetools inspect returned 403 Forbidden for the GHCR image.',
      next: connectionSetup ? [
        `Railway pulls the image with the one pasted GitHub key (read:packages). If a replacement is needed, use ${connectionSetup.recommendedSetupUrl} with the same GitHub account that is signed in to Hypervibe.`,
        `Paste it on the local page that ${connectionSetup.credentialExample} opens, then run hv_plan and hv_apply to send it to the workflow.`,
        'Re-run the workflow with hv_ci_trigger, then inspect logs with hv_ci_status include=["logs"].',
      ] : ['Check which account and workflow need access to the image before requesting credentials.'],
    });
  }

  if (
    /Service Instance not found/i.test(runtimeErrors)
    || /has no service instance in environment/i.test(runtimeErrors)
  ) {
    diagnostics.push({
      code: 'RAILWAY_SERVICE_INSTANCE_MISSING',
      severity: 'error',
      summary: 'The Railway deploy workflow targeted a service id that has no service instance in the selected environment.',
      evidence: 'Railway reported "Service Instance not found" or the workflow detected a missing environment service instance.',
      next: [
        'Run hv_plan for this environment and apply the service create/update actions so Hypervibe creates environment-scoped Railway services and refreshes stored service ids.',
        'Then re-sync the deploy workflow with hv_plan + hv_apply so GitHub Actions receives the refreshed Railway service ids.',
        'Re-run the workflow with hv_ci_trigger after apply reports service and CI actions in sync.',
      ],
    });
  }

  if (
    /Railway API 400/i.test(runtimeErrors)
    && /Problem processing request/i.test(text)
    && /waitForDeployment/i.test(text)
  ) {
    diagnostics.push({
      code: 'RAILWAY_DEPLOY_POLLING_GRAPHQL_400',
      severity: 'error',
      summary: 'The workflow reached Railway deploy polling, then Railway returned a generic GraphQL 400. Older Hypervibe workflows passed the whole deploy mutation response as deploymentId instead of serviceInstanceDeployV2, which produces exactly this opaque Railway error.',
      evidence: 'Railway API 400 "Problem processing request" occurred inside waitForDeployment.',
      next: [
        'Re-sync the declarative deploy workflow with hv_plan + hv_apply so it extracts serviceInstanceDeployV2 before polling.',
        'Re-run the workflow with hv_ci_trigger.',
        'If it still fails after re-sync, inspect hv_ci_status include=["logs"]; newer workflows include the Railway GraphQL operation, redacted variables, and traceId.',
      ],
    });
  }

  if (/(?:Railway API (?:429|5\d{2})|Railway network error)\b/i.test(runtimeErrors)) {
    diagnostics.push({
      code: 'RAILWAY_API_TRANSIENT_FAILURE',
      severity: 'error',
      summary: 'Railway returned a rate-limit or server error while the deploy workflow was reading deployment state.',
      evidence: 'A runtime error reported a Railway network failure, API 429, or API 5xx; generated script source is excluded from this diagnosis.',
      next: [
        'Re-sync the deploy workflow with hv_plan + hv_apply so idempotent Railway reads use bounded retries.',
        'Re-run the workflow with hv_ci_trigger if the retry budget was exhausted.',
        'Inspect the retried operation with hv_ci_status include=["logs"] if the provider remains unavailable.',
      ],
    });
  }

  return diagnostics;
}

export function buildRailwayGitHubActionsSteps(target: BranchDeployTarget): BranchDeployStepResult {
  const buildCondition = target.promoteFromEnvironment
    ? "steps.deploy.outputs.operation != 'rollback' && !steps.promotion_release.outputs.image_uri"
    : "steps.deploy.outputs.operation != 'rollback'";
  const railwayEnvironmentId = providerValueOrVariable(target.providerEnvironmentId, 'RAILWAY_ENVIRONMENT_ID');
  const railwayServiceIds = target.providerServiceIds.length > 0
    ? providerListValueOrVariable(target.providerServiceIds, 'RAILWAY_SERVICE_IDS')
    : '${{ vars.RAILWAY_SERVICE_IDS }}';
  const requiredVariables = [
    ...(!target.providerEnvironmentId ? ['RAILWAY_ENVIRONMENT_ID'] : []),
    ...(target.providerServiceIds.length === 0 ? ['RAILWAY_SERVICE_IDS'] : []),
  ];
  return {
    displayName: 'Railway',
    releaseImageUri: "${{ steps.deploy.outputs.operation == 'rollback' && steps.rollback_evidence.outputs.image_uri || steps.promotion_release.outputs.image_uri || steps.release_image.outputs.image_uri }}",
    reviewDetails: [
      'Retries short-lived Railway network, rate-limit, and server errors while checking deployment progress.',
      'Waits for every Railway service to finish and includes recent provider logs when a deployment fails.',
    ],
    permissions: `    permissions:
      actions: read
      contents: read
      packages: write
`,
    steps: `      - name: Resolve image URI
        id: image
        if: ${buildCondition}
        uses: actions/github-script@v9
        env:
          DEPLOY_SHA: \${{ steps.deploy.outputs.sha }}
        with:
          script: |
            if (!process.env.DEPLOY_SHA) throw new Error('DEPLOY_SHA is required');
            const repo = process.env.GITHUB_REPOSITORY.toLowerCase();
            core.setOutput('uri', 'ghcr.io/' + repo + ':' + process.env.DEPLOY_SHA);
      - uses: docker/login-action@v3
        if: ${buildCondition}
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}
${buildDockerfileStep(target, buildCondition)}      - uses: docker/setup-buildx-action@v3
        if: ${buildCondition}
      - uses: docker/build-push-action@v6
        id: image_publish
        if: ${buildCondition}
        with:
          context: .
          file: \${{ steps.dockerfile.outputs.path }}
          push: true
          tags: \${{ steps.image.outputs.uri }}
          secrets: |
            npm_token=\${{ secrets.NODE_AUTH_TOKEN }}
      - name: Resolve immutable Railway image
        id: release_image
        if: ${buildCondition}
        uses: actions/github-script@v9
        env:
          IMAGE_TAG: \${{ steps.image.outputs.uri }}
          IMAGE_DIGEST: \${{ steps.image_publish.outputs.digest }}
        with:
          script: |
            const tag = (process.env.IMAGE_TAG || '').trim();
            const digest = (process.env.IMAGE_DIGEST || '').trim().toLowerCase();
            if (!tag || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
              throw new Error('Railway image publication did not return an immutable digest');
            }
            const repository = tag.replace(/:[^/:]+$/, '');
            core.setOutput('image_uri', repository + '@' + digest);
      - name: Verify Railway image pull credentials
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ secrets.IMAGE_REGISTRY_USERNAME }}
          password: \${{ secrets.IMAGE_REGISTRY_TOKEN }}
      - name: Verify Railway can read image
        run: docker buildx imagetools inspect "\${{ steps.deploy.outputs.operation == 'rollback' && steps.rollback_evidence.outputs.image_uri || steps.promotion_release.outputs.image_uri || steps.release_image.outputs.image_uri }}" >/dev/null
      - name: Deploy image to Railway
        id: runtime_deploy
        uses: actions/github-script@v9
        env:
${target.kind === 'production' ? `          HYPERVIBE_RELEASE_BRANCH_BASE64: ${JSON.stringify(Buffer.from(target.branch).toString('base64'))}
          HYPERVIBE_SOURCE_SHA: \${{ steps.deploy.outputs.sha }}
          HYPERVIBE_DEPLOY_OPERATION: \${{ steps.deploy.outputs.operation }}
` : ''}          RAILWAY_API_TOKEN: \${{ secrets.RAILWAY_API_TOKEN }}
          RAILWAY_ENVIRONMENT_ID: ${railwayEnvironmentId}
          RAILWAY_SERVICE_IDS: ${railwayServiceIds}
          IMAGE_REGISTRY_USERNAME: \${{ secrets.IMAGE_REGISTRY_USERNAME }}
          IMAGE_REGISTRY_TOKEN: \${{ secrets.IMAGE_REGISTRY_TOKEN }}
          IMAGE_URI: \${{ steps.deploy.outputs.operation == 'rollback' && steps.rollback_evidence.outputs.image_uri || steps.promotion_release.outputs.image_uri || steps.release_image.outputs.image_uri }}
          DEPLOY_SHA: \${{ steps.deploy.outputs.sha }}
        with:
          script: |
            const credentialDeployments = [];
            const endpoint = 'https://backboard.railway.app/graphql/v2';
            const required = ['RAILWAY_API_TOKEN', 'RAILWAY_ENVIRONMENT_ID', 'RAILWAY_SERVICE_IDS', 'IMAGE_REGISTRY_USERNAME', 'IMAGE_REGISTRY_TOKEN', 'IMAGE_URI', 'DEPLOY_SHA'];
            for (const key of required) {
              if (!process.env[key]) throw new Error(key + ' is required');
            }
            const serviceIds = process.env.RAILWAY_SERVICE_IDS.split(',').map((value) => value.trim()).filter(Boolean);
            if (serviceIds.length === 0) throw new Error('RAILWAY_SERVICE_IDS is empty');

            function operationName(query) {
              return (query.match(/\\b(?:query|mutation)\\s+(\\w+)/) || [])[1] || 'RailwayGraphQL';
            }

            function redact(value) {
              if (Array.isArray(value)) return value.map(redact);
              if (!value || typeof value !== 'object') return value;
              return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
                key,
                /token|password|secret|credential/i.test(key) ? '***' : redact(entry),
              ]));
            }

            function errorDetails(payload, body) {
              const errors = Array.isArray(payload?.errors) ? payload.errors : [];
              const messages = errors.map((error) => error.message).filter(Boolean);
              const traceIds = errors.map((error) => error.traceId).filter(Boolean);
              return [
                messages.length ? messages.join('; ') : body,
                traceIds.length ? 'traceId=' + traceIds.join(',') : '',
              ].filter(Boolean).join(' ');
            }

            const retryDelaysMs = [1000, 2000, 4000];

            function isTransientStatus(status) {
              return status === 429 || (status >= 500 && status <= 599);
            }

            async function railway(query, variables, options = {}) {
              const operation = operationName(query);
              const retryTransient = options.retryTransient === true;
              const maxAttempts = retryTransient ? retryDelaysMs.length + 1 : 1;
              for (let attempt = 0; attempt < maxAttempts; attempt++) {
                let response;
                try {
                  response = await fetch(endpoint, {
                    method: 'POST',
                    headers: {
                      Authorization: 'Bearer ' + process.env.RAILWAY_API_TOKEN,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ query, variables }),
                  });
                } catch (error) {
                  const detail = error instanceof Error ? error.message : String(error);
                  if (!retryTransient || attempt === maxAttempts - 1) {
                    throw new Error(
                      'Railway network error during ' + operation
                      + ' variables=' + JSON.stringify(redact(variables))
                      + ': ' + detail
                    );
                  }
                  const delayMs = retryDelaysMs[attempt];
                  core.warning(
                    'Retrying Railway ' + operation + ' after network error'
                    + ' (attempt ' + (attempt + 2) + '/' + maxAttempts + ', delay ' + delayMs + 'ms): '
                    + detail
                  );
                  await new Promise((resolve) => setTimeout(resolve, delayMs));
                  continue;
                }

                const body = await response.text();
                let payload;
                try {
                  payload = JSON.parse(body);
                } catch {
                  payload = null;
                }
                if (!response.ok) {
                  if (
                    retryTransient
                    && isTransientStatus(response.status)
                    && attempt < maxAttempts - 1
                  ) {
                    const delayMs = retryDelaysMs[attempt];
                    core.warning(
                      'Retrying Railway ' + operation + ' after API ' + response.status
                      + ' (attempt ' + (attempt + 2) + '/' + maxAttempts + ', delay ' + delayMs + 'ms)'
                    );
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                    continue;
                  }
                  throw new Error(
                    'Railway API ' + response.status + ' during ' + operation
                    + ' variables=' + JSON.stringify(redact(variables))
                    + ': ' + errorDetails(payload, body)
                  );
                }
                if (!payload) throw new Error('Railway API returned non-JSON during ' + operation + ': ' + body);
                if (payload.errors && payload.errors.length > 0) {
                  throw new Error(
                    'Railway GraphQL error during ' + operation
                    + ' variables=' + JSON.stringify(redact(variables))
                    + ': ' + errorDetails(payload, body)
                  );
                }
                return payload.data;
              }
              throw new Error('Railway request exhausted without a result during ' + operation);
            }

            function requireString(value, name) {
              if (typeof value !== 'string' || value.trim().length === 0) {
                throw new Error(name + ' must be a non-empty string, got: ' + JSON.stringify(redact(value)));
              }
              return value;
            }

            const serviceInstanceQuery = 'query ServiceEnvironmentInstance($serviceId: String!) { service(id: $serviceId) { id serviceInstances { edges { node { environmentId } } } } }';
            const updateMutation = 'mutation UpdateServiceImage($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }';
            const deployMutation = 'mutation DeployServiceImage($serviceId: String!, $environmentId: String!, $commitSha: String) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }';
            const deploymentQuery = 'query DeploymentStatus($id: String!) { deployment(id: $id) { id status url staticUrl diagnosis meta } }';
            const buildLogsQuery = 'query BuildLogs($deploymentId: String!) { buildLogs(deploymentId: $deploymentId) { timestamp severity message } }';
            const deploymentLogsQuery = 'query DeploymentLogs($deploymentId: String!, $limit: Int) { deploymentLogs(deploymentId: $deploymentId, limit: $limit) { timestamp severity message } }';
            const successStatuses = new Set(['SUCCESS']);
            const failedStatuses = new Set(['CRASHED', 'FAILED', 'REMOVED', 'SKIPPED']);

            function shortJson(value) {
              if (value === null || value === undefined) return '';
              if (typeof value === 'string') return value;
              try {
                return JSON.stringify(value);
              } catch {
                return String(value);
              }
            }

            function summarizeDeployment(deployment) {
              const parts = [];
              const diagnosis = shortJson(deployment.diagnosis);
              const meta = shortJson(deployment.meta);
              if (diagnosis) parts.push('diagnosis=' + diagnosis);
              if (meta) parts.push('meta=' + meta);
              return parts.join(' ');
            }

            function formatLogs(logs) {
              return (logs || [])
                .slice(-25)
                .map((log) => [log.timestamp, log.severity, log.message].filter(Boolean).join(' '))
                .filter(Boolean)
                .join('\\n');
            }

            async function logsFor(deploymentId) {
              const sections = [];
              for (const entry of [
                ['build logs', buildLogsQuery, 'buildLogs', { deploymentId }],
                ['deployment logs', deploymentLogsQuery, 'deploymentLogs', { deploymentId, limit: 100 }],
              ]) {
                try {
                  const data = await railway(entry[1], entry[3], { retryTransient: true });
                  const lines = formatLogs(data[entry[2]]);
                  if (lines) sections.push(entry[0] + ':\\n' + lines);
                } catch (error) {
                  sections.push(entry[0] + ' unavailable: ' + error.message);
                  core.warning('Could not read Railway ' + entry[0] + ' for ' + deploymentId + ': ' + error.message);
                }
              }
              return sections.join('\\n\\n');
            }

            async function ensureServiceInstance(serviceId, environmentId) {
              const hasInstance = async () => {
                const data = await railway(serviceInstanceQuery, { serviceId }, { retryTransient: true });
                const edges = (((data.service || {}).serviceInstances || {}).edges || []);
                return edges.some((edge) => (((edge || {}).node || {}).environmentId) === environmentId);
              };
              if (await hasInstance()) return;
              throw new Error(
                'Railway service ' + serviceId + ' has no service instance in environment ' + environmentId
                + '. Re-run Hypervibe hv_plan/hv_apply to create or rebind the environment service before CI deploys.'
              );
            }

            async function waitForDeployment(deploymentId, serviceId) {
              for (let attempt = 0; attempt < 90; attempt++) {
                const data = await railway(deploymentQuery, { id: deploymentId }, { retryTransient: true });
                const deployment = data.deployment;
                if (!deployment) {
                  throw new Error('Railway deployment query returned no deployment for id ' + deploymentId + ': ' + shortJson(data));
                }
                const status = deployment.status;
                core.info('Railway deployment ' + deploymentId + ' for service ' + serviceId + ' status: ' + status);
                if (successStatuses.has(status)) return deployment;
                if (failedStatuses.has(status)) {
                  const summary = summarizeDeployment(deployment);
                  const logs = await logsFor(deploymentId);
                  throw new Error(
                    'Railway deployment ' + deploymentId + ' for service ' + serviceId + ' failed with status ' + status
                    + (summary ? '. ' + summary : '')
                    + (logs ? '\\n\\nRecent Railway logs:\\n' + logs : '')
                  );
                }
                await new Promise((resolve) => setTimeout(resolve, 5000));
              }
              const logs = await logsFor(deploymentId);
              throw new Error('Timed out waiting for Railway deployment ' + deploymentId + ' for service ' + serviceId + (logs ? '\\n\\nRecent Railway logs:\\n' + logs : ''));
            }

            for (const serviceId of serviceIds) {
              await ensureServiceInstance(serviceId, process.env.RAILWAY_ENVIRONMENT_ID);
${target.kind === 'production' ? `              if (process.env.HYPERVIBE_DEPLOY_OPERATION !== 'rollback') {
${productionReleaseSourceScript.split('\n').map(line => '                ' + line).join('\n')}
              }
` : ''}              await railway(updateMutation, {
                serviceId,
                environmentId: process.env.RAILWAY_ENVIRONMENT_ID,
                input: {
                  source: { image: process.env.IMAGE_URI },
                  registryCredentials: {
                    username: process.env.IMAGE_REGISTRY_USERNAME,
                    password: process.env.IMAGE_REGISTRY_TOKEN,
                  },
                },
              });
              const deploymentData = await railway(deployMutation, {
                serviceId,
                environmentId: process.env.RAILWAY_ENVIRONMENT_ID,
                commitSha: process.env.DEPLOY_SHA,
              });
              const deploymentId = requireString(deploymentData.serviceInstanceDeployV2, 'serviceInstanceDeployV2 deployment id');
              await waitForDeployment(deploymentId, serviceId);
              credentialDeployments.push({ serviceId, deploymentIds: [deploymentId] });
            }
            core.setOutput('credential_deployments', JSON.stringify(credentialDeployments));
`,
    requiredSecrets: RAILWAY_CI_REQUIRED_SECRETS,
    requiredVariables,
  };
}
