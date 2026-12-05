'use strict';

// Shared by the generated gate and the TestFlight uploader. The raw receipt is
// retained so the mobile manifest records the digest of the GitHub artifact.
function verifyCloudRunReceipt(evidence, expected, selection) {
  const { repository, sha, runId, attempt } = selection;
  if (evidence?.version !== 1 || evidence.status !== 'released' ||
    evidence.repository !== repository || evidence.environment !== expected.environment ||
    !/^[0-9a-f]{40}$/.test(sha) || evidence.revision !== sha ||
    !/^[1-9][0-9]*$/.test(runId) || evidence.runId !== runId ||
    !/^[1-9][0-9]*$/.test(attempt) || evidence.runAttempt !== attempt ||
    !Array.isArray(evidence.results) || evidence.results.length !== expected.resources.length) {
    throw new Error('Cloud Run release evidence does not match the selected repository, environment, commit and attempt');
  }
  const services = expected.resources.map(resource => {
    const result = evidence.results.find(value => value?.service === resource.service);
    const [image, digest, extra] = typeof result?.imageUri === 'string' ? result.imageUri.split('@') : [];
    if (!result || result.status !== 'released' || result.serviceId !== resource.serviceId ||
      result.resourceUid !== resource.resourceUid || image !== resource.imageRepository ||
      !/^sha256:[0-9a-f]{64}$/.test(digest) || extra !== undefined) {
      throw new Error(`Cloud Run release evidence does not verify the reviewed ${resource.service} workload`);
    }
    return resource.service;
  });
  return { source: { repository, sha }, services };
}

module.exports = { verifyCloudRunReceipt };
