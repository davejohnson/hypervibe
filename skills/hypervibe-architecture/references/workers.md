# Background work and scaling to zero

Most application background queues sit idle most of the time. Choose the
simplest workload shape that fits the app's latency and budget across Google
Cloud, AWS, and Azure:

| Workload | Use when | Idle cost behavior |
| --- | --- | --- |
| `web` | Incoming HTTP requests and APIs | Scales to zero on Google Cloud and Azure unless `alwaysOn: true`; always running on AWS Fargate |
| `worker` with `mode: "on-demand"` *(recommended default)* | Bursty background jobs (emails, PDFs, syncs, renders, webhooks) | Sleeps at `$0` fixed compute when idle (except AWS without an auto-pausing Aurora + public web gate, where unconditional 5-minute Fargate fallback launches cost ~$3/mo per worker), wakes within seconds via the wake doorbell, and drains missed wakes via a 5-minute fallback check (see `aws.md` for AWS's Aurora auto-pause quiet-period tradeoff) |
| `worker` with `mode: "continuous"` *(explicit opt-in)* | Persistent stream consumers, WebSocket/gRPC listeners, or sub-second polling that cannot wait for a wake | Billed around the clock; always surface the monthly baseline before proposing it, especially in non-production environments |
| `cron` | Predictable scheduled batch tasks | Billed only while each scheduled run executes (avoid `* * * * *` cold container boots when an on-demand worker drain is cheaper) |

Existing specs that omit `mode` keep their current behavior with zero surprise
changes. Never add Railway-specific worker modes or infrastructure.

## Portable Postgres-first worker contract

Keep **PostgreSQL as the source of truth** for job state, retries, visibility,
and transactional enqueueing. Treat cloud wake infrastructure strictly as a
**doorbell**, never as the queue of record:

1. **Expose `POST /_hypervibe/drain`** on the worker's HTTP port (`PORT`,
   default `8080`) returning HTTP `200` with JSON
   `{ "drained": <number>, "hasMore": <boolean> }`.
2. **Bound each drain slice to 3 minutes or less.** That stays safely under
   Azure Container Apps' 240-second HTTP ingress cap and well within Google
   Cloud and AWS 10-minute outer task/request timeouts. If more jobs remain
   when the slice budget ends, return `{ "drained": n, "hasMore": true }`.
3. **Make claiming safe across duplicate wakes and timeouts:**
   - Run stale-job recovery inside the drain handler (not only in a
     never-ending loop).
   - Claim jobs atomically (`FOR UPDATE SKIP LOCKED`) with a per-attempt token
     (`attempt_id`) and lease expiration (`lease_expires_at`).
   - Enforce ownership
     (`WHERE id = $1 AND attempt_id = $2 AND status = 'running'`) on heartbeat
     renewal and completion writes so a timed-out attempt cannot overwrite a
     reclaimed job or repeat side effects.
4. **Ring the doorbell best-effort after committing the enqueue transaction.**
   Hypervibe injects `WORKER_WAKE_URL` (when one queue-triggered on-demand
   worker exists) and `WORKER_WAKE_URL_<NAME>` (always, uppercased) into every
   workload in the environment. Never fail a user request if the wake ping
   fails—the 5-minute fallback schedule drains any missed wake (on AWS with
   auto-pausing Aurora and public web services, quiet periods with zero web
   traffic skip the fallback to preserve database auto-pause, so a failed direct
   wake from a private producer waits until web traffic or another wake arrives;
   see [aws.md](aws.md)).

## Minimal best-effort wake helpers

### Node.js

```js
export async function wakeWorker(target = process.env.WORKER_WAKE_URL) {
  if (!target) return;
  try {
    if (target.startsWith('arn:aws:states:')) {
      // AWS Step Functions Express wake doorbell (uses the Fargate task role).
      const { SFNClient, StartExecutionCommand } = await import('@aws-sdk/client-sfn');
      await new SFNClient({}).send(new StartExecutionCommand({ stateMachineArn: target, input: '{}' }));
      return;
    }
    const headers = { 'content-type': 'application/json' };
    if (target.startsWith('https://cloudtasks.googleapis.com/')) {
      // Google Cloud Tasks tasks:buffer doorbell (uses the Cloud Run runtime service account).
      const tok = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
        headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(2000),
      }).then((r) => r.json());
      headers.authorization = `Bearer ${tok.access_token}`;
    }
    // Azure internal wake URL (http://<worker>/_hypervibe/drain) needs no auth header inside the VNet.
    await fetch(target, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(3000) });
  } catch { /* Best-effort doorbell: the 5-minute fallback schedule covers missed wakes. */ }
}
```

### Python

```python
import os, json, urllib.request

def wake_worker(target: str | None = None) -> None:
    target = target or os.environ.get("WORKER_WAKE_URL")
    if not target:
        return
    try:
        if target.startswith("arn:aws:states:"):
            import boto3
            boto3.client("stepfunctions").start_execution(stateMachineArn=target, input="{}")
            return
        headers = {"Content-Type": "application/json"}
        if target.startswith("https://cloudtasks.googleapis.com/"):
            meta = urllib.request.Request(
                "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
                headers={"Metadata-Flavor": "Google"},
            )
            with urllib.request.urlopen(meta, timeout=2) as r:
                headers["Authorization"] = f"Bearer {json.loads(r.read())['access_token']}"
        req = urllib.request.Request(target, data=b"{}", headers=headers, method="POST")
        urllib.request.urlopen(req, timeout=3).close()
    except Exception:
        pass  # Best-effort doorbell: the 5-minute fallback schedule covers missed wakes.
```

Read the target cloud sheet ([gcp.md](gcp.md), [aws.md](aws.md), or
[azure.md](azure.md)) for provider-specific worker resources, setup permissions,
timeouts, and idle cost behavior.
