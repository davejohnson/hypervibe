# Engine workload diagnostics

For a Cloud Run incident, use `hv_logs source="service"` with the project,
environment, service and both `since` and `until`. Supply ISO timestamps with a
time zone and up to three fractional digits. The start is inclusive and the end is exclusive. Results are a
bounded tail. Narrow the interval if it fills the requested limit. Without a
window, the command still returns recent logs. Deployment status is current.

For a [Cloud Logging request entry](https://docs.cloud.google.com/logging/docs/reference/v2/rest/v2/LogEntry#HttpRequest)
with an empty or plain text payload, Hypervibe shows the available HTTP method, status,
byte counts and latency. Request size includes headers. The summary omits URLs, addresses,
referrers and user agents. Timing alone cannot identify which request caused
a crash.

`hv_logs source=service` and the deployment observations in `hv_health` have
read-only capabilities on the existing AWS and Azure engine connections. These
capabilities have ordinary-CI transport and command coverage; they have not been
validated against live AWS or Azure access. They do not add legacy hosting
lifecycle adapters or claim worker backlog, schedule delivery, or application
operation health.

Apply projects exact native identities from the private retained OpenTofu state
into non-secret service bindings. This also repairs older bindings on a no-op
apply. Missing or unreadable state preserves existing recovery identity; it does
not establish cloud absence. Reads use the persisted ARN/ARM identity and its
environment region. They never discover a replacement by reconstructing the
logical service name. ECS releases retain their returned task-definition ARN.

| Capability | AWS | Azure |
| --- | --- | --- |
| Web logs | Bound ECS group and the web container's exact stream prefix | Exact Container App in its environment's verified Log Analytics workspace |
| Worker/job logs | Bound ECS group and exact container stream prefix | Exact Container App or Container Apps Job in that workspace |
| Web deployment | The exact ECS service's primary rollout and running count | Current revision identity, provisioning and health; an older ready revision cannot establish success |
| Worker deployment | Exact ECS service and primary rollout; zero desired tasks can be converged | Current Container App revision |
| Job execution | Latest retained task for the exact task-definition ARN and cluster | Latest observed execution matching the current container images |

Logs cover the last 24 hours, return at most 500 entries and truncate each message
after redaction to 4,096 characters. AWS reads at most 20 CloudWatch pages;
Azure asks the workspace for a bounded ordered result. Read failures, malformed
responses, repeated/excessive pagination and Azure partial-query errors are
errors, never empty success. `errorsOnly` filters the bounded scan. A missing
log group is an error; a complete empty log query is successful empty evidence.

Deployment reads keep present, absent and unknown distinct. Access errors and
missing fields remain unknown; provider-confirmed missing workloads are reported
as deployment failures with absent presence. AWS task inventory and Azure job
execution inventory are bounded. ECS retains stopped task history only briefly;
no retained execution remains unknown. An active task definition or provisioned
job alone is not a successful execution. Azure execution image correlation does
not prove that unchanged-image configuration was applied to that execution.
Worker/job-only environments report deployment evidence with HTTP checks marked
not applicable. Successful HTTP with unknown deployment evidence is displayed as
unknown, not healthy.

`hv_logs source=build` and `source=deployments` remain unavailable on these engine
connections. The deployment observations described here are part of `hv_health`.
GCP and Railway retain their existing log and deployment-status implementations.

## Provider contracts used

The reconstructed transport fixtures follow these primary API references,
reviewed 2026-11-16. They are not captured cloud responses or pinned-schema
certification. Tests intercept only HTTP transport for the diagnostic clients;
SQLite connection resolution, shared commands, AWS request serialization and
Azure requests execute normally.

- AWS [FilterLogEvents](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_FilterLogEvents.html): empty pages can carry a continuation token; results are ordered oldest first.
- AWS [DescribeServices](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_DescribeServices.html) and [failure reasons](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/api_failures_messages.html): exact ARN failures and primary rollout state.
- AWS [ListTasks](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ListTasks.html) and [DescribeTasks](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_DescribeTasks.html): exact cluster/family scope, pagination, task-definition identity and limited stopped-task retention.
- Azure Container Apps API `2025-01-01`: [current revisions](https://learn.microsoft.com/en-us/rest/api/resource-manager/containerapps/container-apps-revisions/get-revision?view=rest-resource-manager-containerapps-2025-01-01) and [job executions](https://learn.microsoft.com/en-us/rest/api/resource-manager/containerapps/jobs-executions/list?view=rest-resource-manager-containerapps-2025-01-01).
- Azure [Container Apps Log Analytics queries](https://learn.microsoft.com/en-us/azure/container-apps/log-monitoring), [job log queries](https://learn.microsoft.com/en-us/azure/container-apps/tutorial-event-driven-jobs) and [Log Analytics response format](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/api/response-format).

The tests live under `src/tools/__tests__/engine-diagnostics.test.ts` and
`src/application/__tests__/engine-workload-bindings.test.ts`, included by ordinary
`npm test` in `.github/workflows/hypervibe-acceptance.yml`. Shared provider-log,
health, presentation and provider-roster checks cover the retained callers.

## Review access before launch and after changes

Cloud infrastructure plans show `accessReview` alongside their actions. It lists public-facing web services, bucket configuration supplied to workloads, declared database aliases and secret readers. A change in a supported native access setting appears on the action before approval. For example, enabling anonymous blob reads at the container level still depends on the storage account policy.

`hv_status` shows the recorded cloud settings observed during the latest infrastructure plan and the controls reported by the latest apply. Each has a date. Run a fresh infrastructure plan to check for drift. Inherited account permissions, application login requirements and effective database grants can remain unknown.

## Alarms without a GitHub repository

Set `"alarms": true` on an AWS, Azure or Google Cloud environment to create its cloud alarms and dashboard. Hypervibe reads their state from the cloud each time `hv_status` runs and returns it as `alarms`.

- `state: "reported"` lists each alarm as `firing`, `ok` or `no-data`, with `firing` giving the number that are firing.
- `state: "off"` means the environment has not asked for alarms.
- `state: "unknown"` means the alarms could not be read or are not all created yet. It never means quiet.

On Google Cloud the alarms belong to the project, so `hv_launch` shows them as one monitoring change to approve. The same approval gives Hypervibe's deployment identity read-only access to Cloud Monitoring (`roles/monitoring.viewer`), which is what lets `hv_status` read alarm state there.

Google Cloud environments can also set `alarmEmail` to a team inbox with the owner's consent. The address is part of the project spec and can be visible to repository readers. Hypervibe offers the choice during setup and when inspecting older apps. Choosing `false` records dashboard only. Leaving the choice unset keeps existing alarms unchanged. AWS and Azure alarms remain dashboard only.

Review the destination in the infrastructure plan before applying. Google Cloud sends email when incidents open and close. With email enabled, each web service needs at least three 5xx responses in a five-minute window to open an incident. Charts still show every error. Other policies keep their thresholds. Changing or disabling delivery requires a new plan. Hypervibe removes only its own channel and refuses to force it off other policies. A successful plan or a quiet alarm does not verify inbox delivery.

New projects default `projectCare.alarms: true`, which enables native `alarms: true` on each new Cloud Run, AWS ECS or Azure Container Apps environment with no scheduled GitHub Actions polling workflow.

| Cloud | Data-resource signals in the native dashboard and alerts |
| --- | --- |
| AWS | S3 server errors for each declared bucket and capacity utilization of the shared Aurora writer. |
| Azure | Availability of the environment’s Blob storage account and storage utilization on the PostgreSQL Flexible Server. Each metric covers the named account or server. |
| Google Cloud | Dedicated Cloud SQL instance CPU, Memorystore Redis memory use, Cloud Storage server errors and Pub/Sub subscription backlog age. For PostgreSQL databases on a shared Cloud SQL instance, the deadlock alert uses the tenant database name. |

Native dashboards and alert rules can add charges under the cloud account’s pricing and allowances; review the resources in the saved plan. To retire alarms, set `alarms: false` with `hv_spec` and apply the reviewed plan. (If an older project had `.github/workflows/hypervibe-observe-<environment>.yml` from the removed `runtimeObservation` cron, delete that workflow file and replace `runtimeObservation` with `alarms: true`.)

## Trace a customer request

Run `hv_logs source="request"` with the project, environment and support reference. The command searches the latest 500 log entries per bound service. The result contains timestamps, service names, stages and attempt numbers. A service whose logs could not be read is marked unavailable. Railway searches the latest deployment of each service. Requests that cross deployments can have missing events. In a shared Azure workspace, matching events require the bound environment or workload resource ID as well as the environment and workload names.

To instrument an app, generate a random UUID for each incoming operation and give the customer that reference. Carry it in the queued message across retries. Log a single line when an event actually happens, for example:

```js
const reference = crypto.randomUUID();
console.info(`hv.trace ${reference} received 1`);
// Include reference in the queued work. After the queue acknowledges the write:
console.info(`hv.trace ${reference} queued 1`);
```

Workers use the same reference and a positive attempt number. Supported stages are `received`, `queued`, `worker-started`, `worker-failed`, `worker-completed`, `provider-accepted`, `provider-rejected`, `delivered` and `delivery-failed`. Keep one reference per independently delivered operation. Record acceptance after an acknowledgement and app-reported delivery after observing a linked receipt. These markers populate `events` and `appReportedDelivery`. Keep customer details and message contents out of markers.

For independent SendGrid verification, generate a fresh random UUID with `crypto.randomUUID()` for each send. Save that value with the operation. Include four string fields in the send's `custom_args`: `hv_reference` (the support reference), `hv_receipt_nonce` (the fresh UUID), `hv_project` and `hv_environment` (the exact Hypervibe names). When the app receives and validates SendGrid's signed Event Webhook, match its metadata to the saved operation and log the full event message ID:

```js
console.info(`hv.trace ${reference} sendgrid-receipt ${attempt} ${event.sg_message_id} ${nonce}`);
```

Run the same request lookup with `verifyReceipt=true`. Hypervibe reads at most one exact message. It reports the provider's timestamp and outcome only when the returned ID and metadata match and the timeline has consistent evidence. A missing link, competing receipts, denied access or an incomplete history leaves `delivery` unknown. A delivered event confirms acceptance by the recipient's mail server. The Mail Send response's `X-Message-ID` can differ from the full event ID. [SendGrid message timeline](https://www.twilio.com/docs/sendgrid/api-reference/email-logs/filter-messages-by-id)
