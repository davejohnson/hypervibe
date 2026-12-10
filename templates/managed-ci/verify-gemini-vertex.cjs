const project = process.env.GOOGLE_CLOUD_PROJECT;
const location = process.env.GOOGLE_CLOUD_LOCATION;
const token = process.env.VERTEX_ACCESS_TOKEN;

async function main() {
  if (!token) {
    throw new Error('Google Cloud did not return an access token from Workload Identity Federation.');
  }
  if (!project || !location) {
    throw new Error('Missing GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION for Vertex AI verification.');
  }
  const host = location === 'global'
    ? 'aiplatform.googleapis.com'
    : `${location}-aiplatform.googleapis.com`;
  const model = process.env.VERTEX_VERIFY_MODEL || 'gemini-2.5-flash';
  const url = `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:countTokens`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.totalTokens !== 'number') {
    const err = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
    const status = typeof err.status === 'string' ? err.status : '';
    const detail = typeof err.message === 'string' ? err.message : '';
    const combined = `${status} ${detail}`.toLowerCase();
    if (res.status === 403 || combined.includes('permission_denied') || combined.includes('aiplatform')) {
      throw new Error(
        `Vertex AI rejected prediction access on ${project}/${location} (HTTP ${res.status}${status ? ` ${status}` : ''}${detail ? `: ${detail}` : ''}). `
        + 'Ensure aiplatform.googleapis.com is enabled and the federated principal or service account holds roles/aiplatform.user.'
      );
    }
    throw new Error(
      `Vertex AI countTokens verification failed on ${project}/${location} (HTTP ${res.status}${status ? ` ${status}` : ''}${detail ? `: ${detail}` : ''}).`
    );
  }
  console.log(`Verified keyless Gemini (Vertex AI) access on ${project}/${location} (countTokens=${body.totalTokens}).`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
