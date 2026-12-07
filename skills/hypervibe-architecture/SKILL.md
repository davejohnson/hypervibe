---
name: hypervibe-architecture
description: Plan a cloud topology, background worker setup, or migration for an app managed by Hypervibe. Use when choosing which environments or workload modes to use, scaling workers to zero, consolidating resources, changing traffic or data ownership, or comparing designs under a budget.
---

# Plan the architecture around the running app

Start with the outcome the owner wants. Identify environments by what they serve, the data they hold and their provider identities. A new environment with the desired name can still be the wrong one to keep.

For an existing app, compare the repository's desired state with Hypervibe's read-only observations. Follow a real request from its public hostname to its origin. Locate current writes, jobs, uploads and any other callers of resources the change would affect. The DNS record, a forwarding service and the underlying hosting attachment can have different owners. A successful health check confirms a response; use route evidence to identify which app responded. A copy receipt establishes what matched at its recorded time.

Show the proposed layout in the owner's terms. Say what stays, what moves, what goes away, and why. Prefer changing the serving app in place when its identity and data can be preserved. If a replacement is necessary, identify the dependency it solves. Distinguish a shared database server from shared tables or credentials. Keep the owner's cost ceiling, retention choices and acceptable downtime with the proposal. Check fixed charges and usage separately; omit an optional service that exceeds the ceiling.

Order the move around what the owner needs to keep working. For each proposed prerequisite, name what removing the resource now would break and who still needs it. Use the owner's stated tolerance for loss or downtime. An environment name alone cannot establish that tolerance. If a consequence falls outside their decision, ask about that consequence once.

For a live HTTPS hostname, establish when the destination can issue its certificate. If it requires moving visitors first and the owner needs continuity, consider a Google global external Application Load Balancer with DNS authorization. Google can issue its certificate while the old route serves traffic. Test the new address using the public hostname, then switch DNS. For several app projects, check whether they belong to the same Google Cloud organization before proposing a shared load balancer. A dedicated frontend can start in the serving app's project. [Certificate authorization](https://docs.cloud.google.com/certificate-manager/docs/domain-authorization) and [cross-project routing](https://docs.cloud.google.com/load-balancing/docs/https).

For example, an owner may want working signup tests on the new staging app and explicitly accept losing the old test inbox immediately. In that case, proceed with the approved cleanup and track a delivery test with the new app. If the same receiver also handles customer mail, verify that mail reaches its new destination before removing the receiver. Continue work that does not use it.

Verify a replacement through its intended public path when the next step depends on continuity. Decide which copy can accept writes during a data move and how new writes would survive a rollback. Retire resources in their exact provider scope. Keep or discard historical copies according to the owner's decision.

Use Hypervibe's operating skill and supported plan and apply workflow. Put app-specific consequences alongside the relevant actions in the review using the facilities available in that version. Identify any material consequence the saved review cannot represent before presenting it for approval. A different operation or a similarly named resource is not a substitute for a missing capability. Report the specific gap and continue independent work.


## Background work and scaling to zero

Most application background queues sit idle most of the time. Choose the simplest workload shape that fits the app's latency and budget across Google Cloud, AWS and Azure:

| Workload | Use when | Idle cost behavior |
| --- | --- | --- |
| `web` | Incoming HTTP requests and APIs | Scales to zero on Google Cloud and Azure unless `alwaysOn: true`; always running on AWS Fargate |
| `worker` with `mode: "on-demand"` (recommended default) | Bursty background jobs (emails, PDFs, syncs, renders, webhooks) | Sleeps at `$0` fixed compute when idle, wakes within seconds via the wake doorbell, and drains missed wakes via a 5-minute fallback check |
| `worker` with `mode: "continuous"` (explicit opt-in) | Persistent stream consumers, WebSocket/gRPC listeners, or sub-second polling that cannot wait for a wake | Billed around the clock; always surface the monthly baseline before proposing it, especially in non-production environments |
| `cron` | Predictable scheduled batch tasks | Billed only while each scheduled run executes |

Existing specs that omit `mode` keep their current behavior with zero surprise changes. Never add Railway-specific worker modes or infrastructure.

### Portable Postgres-first worker contract

Keep **PostgreSQL as the source of truth** for job state, retries, visibility and transactional enqueueing. Treat cloud wake infrastructure strictly as a **doorbell**, never as the queue of record:

1. **Expose `POST /_hypervibe/drain`** on the worker's HTTP port (`PORT`, default `8080`) returning HTTP `200` with JSON `{ "drained": <number>, "hasMore": <boolean> }`.
2. **Bound each drain slice to 3 minutes or less.** That stays safely under Azure Container Apps' 240-second HTTP ingress cap and well within Google Cloud and AWS 10-minute outer task/request timeouts. If more jobs remain when the slice budget ends, return `{ "drained": n, "hasMore": true }`.
3. **Make claiming safe across duplicate wakes and timeouts:**
   - Run stale-job recovery inside the drain handler (not only in a never-ending loop).
   - Claim jobs atomically (`FOR UPDATE SKIP LOCKED`) with a per-attempt token (`attempt_id`) and lease expiration (`lease_expires_at`).
   - Enforce ownership (`WHERE id = $1 AND attempt_id = $2 AND status = 'running'`) on heartbeat renewal and completion writes so a timed-out attempt cannot overwrite a reclaimed job or repeat side effects.
4. **Ring the doorbell best-effort after committing the enqueue transaction.** Hypervibe injects `WORKER_WAKE_URL` (when one queue-triggered on-demand worker exists) and `WORKER_WAKE_URL_<NAME>` (always, uppercased) into every workload in the environment. Never fail a user request if the wake ping fails—the 5-minute fallback schedule drains any missed wake.

#### Minimal best-effort wake helper (Node.js)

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

#### Minimal best-effort wake helper (Python)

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

### Cloud reference sheets

Read the target cloud's reference sheet before finalizing a topology, budget estimate or timeout budget:

- [Google Cloud reference](references/gcp.md)
- [AWS reference](references/aws.md)
- [Azure reference](references/azure.md)
