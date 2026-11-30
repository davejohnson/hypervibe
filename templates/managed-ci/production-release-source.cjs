// This function also runs in generated GitHub Actions, before the selected code is trusted.
module.exports = async function productionReleaseSourceProblem(branch, workflowRef, workflowSha, sourceSha, readRef, trustedReleaseHead) {
  let tip;
  try {
    tip = trustedReleaseHead(await readRef('heads/' + branch), branch);
  } catch {
    return 'GitHub could not verify the production branch ' + branch + '. Retry when the branch is accessible.';
  }
  if (workflowRef !== 'refs/heads/' + branch || workflowSha !== tip || sourceSha !== tip) {
    return 'The production branch ' + branch + ' is at ' + tip + '. Start a new deployment from that commit.';
  }
};
