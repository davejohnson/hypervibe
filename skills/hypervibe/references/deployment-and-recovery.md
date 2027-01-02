# Deployment and recovery

## Plan and apply infrastructure

Read the selected application's desired state and current tool schemas. Express
hosting, databases, storage, queues, domains, DNS, email, CI, schedules, and other
supported managed resources in `hv_spec`. Use `hv_plan` to observe drift and
compute dependencies, then `hv_apply` for the exact reviewed plan.

Preserve explicit user choices. Infer ordinary names and supported reversible
defaults without a questionnaire; obtain only the missing access, ambiguous
ownership/billing choice, or consequential confirmation required by the plan.
Present costs honestly, including uncertainty. An authorization for one action
does not authorize another provider resource or a changed plan.

Stop dependent work after a blocked, failed, pending, or confirmation-required
stage. Report what worked, what stopped, and the next decision in a few plain
sentences. An explicit
bounded `agentInstruction.action="continue"` permits only the stated work.
Broad investigation or iteration requires the user's request and still cannot
bypass resource ownership, confirmation, or secret boundaries.

Provider acknowledgment is not convergence. Verify exact identities and changed
state through Hypervibe's results; unknown observation remains unknown.
Read-only inspection must not adopt repository edits, change desired state, or
write local environment files.

## Deploy or promote a release

For an existing manual environment, use `hv_deploy` directly with the named
environment and the requested `cloud` (`gcp`, `aws` or `azure`). This checks
the destination. Keep the saved settings. The owner's explicit direction
to release that code there counts once. Supply `confirm=true` for that
protected release. A preview, a question or a different approval does not
authorize a release. Preserve any separate migration, cost and access gates.
If the target differs, stop. If setup is missing, explain what the initial
launch requires before starting it. Verify with `hv_health`.

For managed CI, use
`hv_ci_status` to identify the reviewed workflow, `hv_ci_trigger` to dispatch it,
and `hv_ci_status` to monitor the result. Verify service health after a successful
release. Do not dispatch or inspect managed CI through a code-host connector,
provider CLI, browser, or direct API to work around a Hypervibe blocker.

On Cloud Run, check the named service in its environment with `hv_health`.
An HTTP redirect to Google sign-in confirms that the sign-in page is in the
way. Report the rollout and the signed-in app check separately. Only claim the
app works behind sign-in after an authorized user has reached it.

Production can release independently when the project also has staging. Set
`deploy.promoteFrom` when the owner requests promotion of a verified release.
If an installed workflow already requires staging, explain the effect of
removing that requirement in the workflow pull request.

For an existing Railway app linked to a GitHub branch, keep `strategy="branch"`
and `trigger="native"` to retain the source for manual releases. To turn off
automatic releases before a policy change lands, run `hv_plan` with
`scope="pause-autodeploy"` from the published production branch, review its
service targets and apply that plan. Check the switches in
`hv_status.deploySource.autoDeployByService`. Each service should read
`false` before merging the policy change. Railway may omit the trigger branch
after a pause. Use the explicit switch result. An unknown value needs a fresh
provider check. Re-enabling pushes or releasing manually requires Railway to
confirm the branch again. Set `deploy.autoDeploy=false` in the environment's published
spec to keep this policy. A later explicit `hv_deploy` releases the reviewed
branch commit for that environment.

### Change a setting without releasing new code

Save the value first, then apply it. Non-secret values go in the environment's
`envVars` through `hv_spec`; secrets go through `hv_plan` `secretRefs` or the
`hv_secrets action="collect"` page, never chat. Review `hv_plan`, then `hv_apply`.

- Google Cloud, AWS and Azure: the apply restarts the services on the image that
  is already running. It never releases new commits, and no deploy is needed.
- Managed-CI environments (existing Railway branch deploys): the value is saved,
  but running services keep the old one until the next deployment. `hv_status`
  reports `restartRequired`. To activate it without new commits, run
  `hv_deploy env=<env> redeployCurrent=true`. It redeploys the exact verified
  image already running through the reviewed workflow, with no build and no new
  commits. The run is labelled as a rollback in the CI provider because it uses
  the same verified restore. Follow it with `hv_ci_status`, then `hv_health`.
  Do not dispatch an older `commit_sha` through `hv_ci_trigger` for this: a
  forward deploy is blocked whenever the spec changed after that commit.

The existing Railway rollback workflow refuses the release already running. Do not push a commit, re-run a provider deployment or use
a provider console to force a restart. If the deploy workflow needs a sync first,
the tools say so: merge the pull request and run `hv_plan`/`hv_apply` again to
update the applied deployment contract before dispatching (`redeployCurrent=true`
restarts the existing image without updating that contract marker).

### Roll back application code

On Google Cloud, AWS and Azure, pass the full Git commit SHA to
`hv_rollback project=<project> env=<env> action=preview toSha=<sha>`.
Hypervibe looks for a successful complete deployment in this environment. It
first checks local deploy receipts, then the configured GitHub release workflow
and its original image artifact. Show the target services, image digests and
source run to the owner. Execute the same SHA with `action=execute` and
`confirm=true` for a protected environment.

This operation switches the app images and keeps the current database, files
and runtime settings. Check whether the older code can use the current schema.
Hypervibe skips the release-command job. Any migration embedded in application
startup still runs when the app starts. If one workload fails, inspect the
returned results and `hv_status` to see which workloads switched. Check a
representative record through the restored app before reporting data recovery.

For a manual AWS deployment with one public stateless web service, an owner can
declare `deploy.statelessRollback: true` and a public readiness route. When the
owner asks to roll back, use `hv_runs` for that project and environment. Inspect
the earlier successful apply with `action: "get"`, then preview its run ID with
`hv_rollback action="preview" toRunId=…`. Describe the release and time in the
approval. If several releases match, ask which one the owner meant. Execution
checks the exact service, image,
startup settings and the same public readiness endpoint. Stateful apps, historic
runs without this evidence and changed runtime contracts remain blocked. The
path has offline coverage; a live AWS restore is still outstanding.

Ordinary deployment does not require backup setup, an archive bucket or fresh
recovery evidence. Read backup coverage through `hv_status` or an explicit backup
plan; ordinary plans do not run recurring-backup health checks or read recovery
archives. Keep backup gaps visible without presenting them as release
prerequisites. To request the cloud's built-in PostgreSQL backups, set
`database.automatedBackups: true` and review the infrastructure plan.
Independent daily backup programs use `hv_plan scope="backups"` and their own
confirmations. Explicit destructive-operation checkpoints retain their separate
prerequisite and confirmation rules.

### Recover a file from a daily bucket backup

Use `hv_backup_file` on Google Cloud, AWS or Azure. Choose the environment and
its application bucket name from the spec (`storageName`). List the available
UTC dates, then list the files for one date. If the response has a `nextOffset`,
pass it as `offset` to see the next page. To download, supply the exact
`objectKey` and an absolute `outputFile` path on the computer running Hypervibe.

After backup setup, commit the updated `.hypervibe/bindings.json` so teammates
can recover files from their own checkout using the project’s cloud connection.
For a backup created by an older version, use the original installation to
review and apply its existing backup setup, then commit the updated bindings.

These commands recover one invoice from the production uploads bucket.

```sh
hypervibe backup file --env production --storage-name uploads
hypervibe backup file --env production --storage-name uploads --date 2026-11-01
hypervibe backup file --env production --storage-name uploads --date 2026-11-01 \
  --action download --object-key 'invoices/42.pdf' --output-file /tmp/recovered-invoice.pdf
```

The containing directory must exist. Hypervibe creates a new private file
after its length and SHA-256 match the retained copy. It preserves existing
files and reports the saved path. Cloud storage reads and outbound transfer
can incur the provider's usual charges. Access requires the original
environment and archive records and a working connection to that cloud.

Ordinary repository changes preserve existing backup programs and never publish
a new one. Plan backup publication for the environment whose backups are
requested, even when the canonical GitHub environment differs or has backups
disabled. That scoped proposal changes only its selected backup program. To
retire a managed program, declare backups disabled and review a backup-scoped
removal; retained data and native snapshots remain untouched.

When the owner also wants an old Railway archive deleted, retire its backup
workflow first. Remove the bucket from desired storage and set
`backups.retireArchive` on the disabled policy to its bound `name`, `provider`,
`externalId`, `projectId` and `environmentId`. The ordinary environment plan
reviews deletion of that one archive and its contents. Disabling backups alone
keeps existing archives.

The managed workflow schedules one backup per day. Each backup verifies its
restore and reports its outcome in GitHub Actions. Inspect the run with
`hv_ci_status` and its receipt artifact when available. To inspect retained
evidence between runs, dispatch the backup workflow with `hv_ci_trigger` and
`inputs: { "operation": "health" }`. The daily-only workflow has no separate
scheduled health checks or GitHub issue alerts. To upgrade an older workflow
that still runs hourly, select the matching published helper digest and
reconcile that environment through `hv_plan scope="backups"`, confirmed
`hv_apply` and review and merge of the proposed files.

The existing environment policy and reviewed deployment bindings determine the
release path. Portable managed CI is the normal push-deploy path where
implemented. Do not change deploy-source settings or workflow content outside
the lifecycle, and do not create missing infrastructure from CI.

Preserve exact candidate source/image evidence for releases and release commands.
A branch name or caller-provided digest does not prove provider-resolved source.
Successful staging evidence covers only its actual workloads, integrations, and
data configuration; identify differences before promotion.

On Google Cloud, `hv_deploy` reports the migration job's outcome separately from
each service's health. When Cloud Run identifies the execution, follow the
result's `hv_logs` arguments to read that run's output. For recent output across
the environment's migration job, use `hv_logs source="release-command"` with
the project and environment and omit `execution`.

Use the application's existing web/worker/cron topology. Background workers on
request-scaled platforms need continuous execution and nonzero capacity; HTTP
health probes are per-service configuration, and jobs have different provider
semantics. Let the current capability/schema express these settings rather than
assuming a provider resource type from the workload label.

## Pause an app or move visitors to a replacement

For a user who wants to copy database or bucket data themselves, use explicit
application maintenance on the source environment:

```json
{ "maintenance": { "enabled": true, "mode": "application" } }
```

Merge this into the existing environment through `hv_spec`, preserving its
hosting, services, database, and storage. Run a full `hv_plan`, apply the reviewed
actions with their required confirmations, and verify the result before the
user starts copying. Hypervibe serves a Cloudflare 503 page and suspends the
declared scheduled jobs, workers, and web services. This pause does not open
database access, change a database write fence, or read, change, or copy bucket
contents. Keep private data access private.

Explain that current application jobs and uploads should finish first. The
pause does not prove that external clients stopped writing or that a persistent
worker completed its current job. GCP native scheduled jobs wait for existing
executions to finish; provider stop/scaling behavior on other workloads is not
evidence of graceful application completion. Report an unknown or pending stop
as incomplete and stop dependent work.

Keep `mode: "application"` explicit: omitted mode retains data maintenance,
including PostgreSQL fencing. Application maintenance blocks automated
`dataMigration`. Later full plans keep an enabled application pause isolated
even when ordinary settings drift. Do not use a service-filtered plan, direct
deployment, or provider tool to restart the app around that boundary. A paused
environment cannot switch hosting providers; prepare a separate target through
its own Hypervibe plan and apply instead.

Check the source with `hv_status scope="domain-adoption"` for its existing DNS
receipt. A source already forwarding through a Worker can adopt the unchanged
CNAME while keeping its existing domainTarget and maintenance settings.
When Railway already serves the hostname but Hypervibe has no binding, inspect
the exact Railway web attachment and Cloudflare traffic record. Set the
hostname, zone, proxy setting and observed record ID and value in the source
spec. Use a source plan with `scope="domain-adoption"` to review the attachment
and DNS import. Apply each reviewed stage until that scope verifies the route.
For a target protected by staging promotion, configure the original public URL
before promoting so the release uses the intended links and redirects.

After the user's manual copy, verify the target app against its intended data
and storage before moving visitors. If the user wants the existing public URL
to reach a prepared `next` environment's public `web` service, set this on the
paused source:

```json
{
  "domainTarget": { "environment": "next", "service": "web" },
  "maintenance": { "enabled": true, "mode": "application", "page": "off" }
}
```

Review and apply the source's full plan, then check the public URL. Hypervibe
keeps a Cloudflare Worker on the source hostname and forwards requests to the
verified target provider HTTPS URL. The source stays paused. Domain ownership,
DNS, and the provider custom-domain attachment remain with the source; do not
describe this as a domain transfer. Keep Cloudflare proxying enabled. Do not
assign the same hostname to the target, chain targets, or bypass an unavailable
target observation. A completed routing action does not prove the copied data
or the target app works; report those checks separately.
Configure the target app for the original public URL and its trusted forwarding
settings. The Worker does not rewrite app-generated absolute URLs or cookie
domains. Verify authentication, redirects, links, and uploads through the
original hostname after switching traffic.
After an uncertain routing result, preserve the requested page/target and saved
transition state. Follow Hypervibe's recovery result before selecting another
target or page; do not clear bindings or retry through Cloudflare directly.

To retire Railway after forwarding has been verified, set `edgeDomain` on
the Google Cloud target with `hostname`, `service` and `fromEnvironment`.
Use the target's `hv_plan scope="domain-handoff"` and review each saved step.
Hypervibe updates the existing proxied CNAME, verifies the Worker through the
public hostname, releases the Railway attachment, and records the target as
owner. Verify that the target serves the hostname before retiring the source.

If the target needs repair before you request the Railway release, remove
only its `edgeDomain` with `hv_spec`. Keep the source paused and forwarding.
If a handoff apply already started, run the same target handoff plan. Review
and apply each step. Hypervibe verifies the original Railway attachment and
Worker and, if needed, restores the same proxied CNAME to Railway before
cancelling the transfer. The Worker continues forwarding to the Google target
throughout. Plan the target repair normally after cancellation.

Once Railway release has been requested, keep the target's original
`edgeDomain` and review the handoff plan again. After Railway confirms the
attachment is gone, Hypervibe can verify the same native Google service,
Worker and DNS, remove the obsolete Railway verification records and finish
transferring ownership even if the app is unhealthy. Use `hv_status` to check
the app and the ordinary target infrastructure plan for repairs. Verify a
healthy public response before retiring the source. An unknown attachment or
changed service identity keeps the transfer pending.

### Move the forwarded hostname to native Google HTTPS

Once the target owns the forwarding route, use `hv_spec` to replace its
`edgeDomain` with the same hostname as a native `domain` or additional domain,
the same public Cloud Run service and the same Cloudflare zone with DNS-only
routing. Keep other native aliases and their adopted DNS records in the spec.
Run the target's `hv_plan scope="infrastructure"` and review each saved stage.
Hypervibe verifies domain ownership and stages the Google mapping. For a
zone apex, it stages the returned Google addresses at a separate origin name
so Cloudflare can flatten the existing CNAME without deleting the serving record.

Use `hv_plan scope="domain-handoff"` on the target. The switch requires a
current Google-issued certificate for the hostname and a successful HTTPS
health response when connected directly to Google's addresses. Google labels native mappings Preview, discourages them for production, and may
need the serving DNS changed before it can issue the certificate. If this
prevents verification, the Worker continues serving and the direct cutover stays
blocked. For an explicitly non-production environment (`production: false`),
`hv_plan scope="domain-handoff" allowPendingCertificate=true` reviews moving DNS
to Google first so Google can issue the certificate; explain that HTTPS can be
unavailable until Google finishes and that the Worker stays available for
rollback. Discuss this limitation before choosing native mapping for a
production apex.
[Google's requirements and limits](https://docs.cloud.google.com/run/docs/mapping-custom-domains)

After a reviewed in-place DNS switch, Hypervibe waits at least the previous
five-minute DNS TTL, verifies public DNS and HTTPS again, and offers to withdraw
only the original Worker route. Its script remains installed. To roll back
before that withdrawal, restore the original target spec with `edgeDomain`;
review and apply the target handoff plan again. Retain the Google mapping while
cached clients finish switching back. Removing the hostname from the spec
altogether requests retirement and can interrupt service.

While forwarding remains enabled, `hv_status` names the Cloudflare Worker that forwards the
hostname to the target. It is in use even though its name starts with
`hv-maintenance-`; never delete it in Cloudflare. To stop forwarding, for
example before tearing the target down, remove the target's `edgeDomain` with
`hv_spec` and review `hv_plan scope="domain-handoff"` on the target. Apply the
step and run the same plan again: the first step removes the DNS record
Hypervibe manages (the address stops working until the user points it
elsewhere), the second removes the Worker and route. Tell the user this before
they confirm. Other plans and teardown stay blocked until both are applied. If
a step stops because Cloudflare cannot be read or the route changed, nothing
was removed; fix access and plan again. This path is tested with fakes only.

To show the maintenance page again, change `page` to `"active"` while keeping
application maintenance enabled and the target declared, then plan and apply.
This restores the 503 response on the same route without restarting the source
or stopping writes through the target's other endpoints.

To resume the source, remove `domainTarget` and `page` if present and set
`maintenance: { "enabled": false, "mode": "application" }`, then plan, apply,
and verify the source app. Removing maintenance entirely also restores using
the saved mode when no target remains. Hypervibe restores saved workload
settings before removing the route; it does not copy target data back. Explain
any writes made since the switch before proposing a return to the source, and
never call traffic restoration a data rollback. Verify provider and application
results for this move; offline tests are not proof of live compatibility.

## Opt in to a dedicated Google HTTPS load balancer

For a Cloud Run web service, `hv_spec` accepts an environment `googleHttpsLoadBalancer` and an optional app-wide
`googleRoutingBudgetUsd`.
The frontend needs a hostname, logical service and an independently selected
existing DNS zone. For example:

```json
{
  "googleRoutingBudgetUsd": 30,
  "environments": {
    "production": {
      "googleHttpsLoadBalancer": {
        "hostname": "app.example.com",
        "service": "web",
        "dns": {
          "provider": "cloudflare",
          "zone": { "id": "existing-zone-id", "accountId": "existing-account-id", "name": "example.com" },
          "policy": { "proxy": "off" }
        }
      }
    }
  }
}
```

Honor the app's ceiling when the owner sets one. Show the cost review for every paid route. Hypervibe models each
dedicated frontend independently at USD 0.025 per hour for forwarding, about
USD 18.25 for 730 hours or USD 18.60 for a 31-day month. Processing, transfer,
the service and other Google charges are additional. The routing budget gates
the configured fixed estimate. Cloud billing can exceed it with usage. Keep a
working lower-cost route if the app's ceiling is below these amounts.
[Google Cloud network pricing](https://cloud.google.com/vpc/network-pricing)

Use `hv_connections provider="cloudrun" action="prepare" frontendAccess="lifecycle"`
with the selected project and environment to review the Google APIs and the
deployment identity's project-scoped load-balancing and certificate permissions.
Use the ordinary target infrastructure plan and apply steps. First Google supplies
a per-project certificate DNS authorization.

With `public: false`, preparation stops at the authorization. Give the current DNS
administrator only the name, type and value in the verified
`customDomains[].verificationRecord` returned by `hv_apply`. If it is missing,
leave DNS unchanged, publish the ownership record and run `hv_plan` for a
fresh read. Do not repeat the apply. Keep the existing traffic records and
nameservers. This step does not issue a certificate, publish DNS, open a listener
or grant public access. Keep existing public frontends in place during preparation.
Changing the service to public requires a separate review and approval.

When another administrator manages DNS for additional names on this same
service, list them together in `googleHttpsLoadBalancer.externalHostnames`
before issuing the certificate. Start with a private service. Use one to
four exact hostnames, without wildcards. Keep the original hostname and its
zone. Hypervibe manages only that zone's records. Send the administrator
each external name's verified CNAME from `customDomains[].verificationRecord`
and keep the existing traffic records. Keep these CNAMEs for renewal.

After separate public access approval, Google must verify every name for the
shared certificate. Check `hv_plan` for each `customDomains[].trafficRecord`
after HTTPS and any HTTP redirect are working. Only after switch approval,
give the administrator the exact A records. A `replaceCname` identifies the
old CNAME to replace with that A record. Use DNS only. Recheck each address
until serving. Never guess a missing address. Keep the list together for
the life of the frontend. Move traffic away and remove the external proof
records before retiring it. Multi-name coverage is offline only.

For a public service, the saved DNS plan publishes the authorization and
Hypervibe waits for public DNS and an issued certificate before preparing the paid
listener. Traffic uses IPv4, HTTPS on port 443, and the declared regional Cloud
Run backend. Set `redirectHttp: true` when existing HTTP links should redirect to
the same hostname over HTTPS. Hypervibe checks that redirect directly at Google
before moving an existing Worker route. The redirect adds a forwarding rule to the same IP address. Google’s forwarding-rule tier determines any additional cost. The traffic plan checks the live certificate, Google routing chain
and direct HTTPS. Review any adoption of an existing IPv4 record. Public DNS and
the application health check both need to verify before the hostname is serving.
[Google's serverless load balancer](https://docs.cloud.google.com/load-balancing/docs/https/setup-global-ext-https-serverless)
and [DNS-authorized certificates](https://docs.cloud.google.com/certificate-manager/docs/deploy-google-managed-dns-auth).

When Hypervibe owns the forwarding Worker and its traffic record, select the
same hostname, public Cloud Run service and DNS zone for the load balancer.
The infrastructure plan stages Google's address on a separate name while the
Worker serves. Once Google serves healthy HTTPS directly for the public hostname,
use the domain-handoff plan to move its existing CNAME. After the previous DNS
TTL and a healthy public HTTPS response, withdraw the Worker route. Review
`retireForwarder=true` to remove its unused script. The DNS switch review
includes instructions to restore the Worker before its route is withdrawn. If
Google no longer has the HTTPS certificate or listener and still has redirect
resources, move any remaining traffic to a working route before reviewing
frontend retirement and recreation.

For a different serving CNAME or IPv6 route, identify its owner and prepare its
hostname handoff before provisioning the listener. To retire a dedicated
frontend, first move or release any public traffic that still depends on it. Remove the
frontend from the spec and apply its reviewed DNS retirement before deleting
the Google resources. The final ownership check confirms each Google resource is
gone. The generated configuration and synthetic provider stages are exercised in
CI. Live provisioning and production traffic require verification in the target
account.

### Restrict the public entry point and preview firewall matches

First verify that the existing Google HTTPS route serves every declared name.
Keep the DNS records direct during this review. Move health checks, callbacks
and workers off the native service URL first. Do not combine this with DNS
changes, a forwarding Worker transfer or a release. Review each option inside
`googleHttpsLoadBalancer` separately.

- `loadBalancerOnly: true` requires manual releases, a health path and a public
  web service without native aliases. Public requests must use Google load
  balancing. Internal Google traffic can still reach Cloud Run. The invoker
  permission stays in place. This does not require Cloudflare or prevent
  requests sent straight to Google's load balancer. Check every HTTPS name
  and confirm the direct service URL refuses external traffic. Release and
  rollback probes use the recorded primary name.
- `cloudArmorPreview: true` attaches two sensitivity-one preview rules for
  SQL injection and cross-site scripting. The default rule allows requests.
  There is no blocking or rate limit. The backend logs requests at full
  sampling. URLs and client addresses may be recorded. Review log access,
  retention and sensitive query parameters before approval. Policy, request
  and logging charges are additional. Check preview matches in Google logs.
  Do not treat a successful plan or missing matches as proof of enforcement.

The deployment identity needs the existing frontend access plus
`compute.securityPolicies.{create,get,update,use,delete}` and
`compute.backendServices.setSecurityPolicy`. The permission check grants
nothing. If access is missing, stop for a separate scoped access review.
Keep foreign or enforced policies intact. Do not grant a broad administrator role.

Remove the relevant option and review the inverse change to restore direct
ingress or detach the preview and remove its request logging. Verify recovery
before reverting callers to native URLs. Remove the preview while the route
is still live, before retiring DNS. [Cloud Run ingress](https://docs.cloud.google.com/run/docs/securing/ingress),
[Cloud Armor rules](https://docs.cloud.google.com/armor/docs/waf-rules) and
[request logging](https://docs.cloud.google.com/armor/docs/request-logging).

## Monitor an environment with native cloud alarms

Include native monitoring in the regular setup of Cloud Run, AWS ECS and
Azure Container Apps. Respect explicit opt-outs. On Google Cloud, offer
incident email without waiting for the owner to ask. Name the app and
environments, suggest a team inbox and explain that the address can appear
in Git. Ask once for the selected environments, with dashboard only as
an alternative for existing alarms. A missing answer must never block launch
or select an address. If the owner declines, set only `alarmEmail: false`
and preserve the current monitoring and cost settings.

With permission, use `hv_spec` to set `alarms: true` and `alarmEmail` to the
chosen address or a list of 2–16 distinct addresses per Google Cloud environment.
Set `alarmEmail: false` for dashboard only. Show who will receive incident
messages. Metric alerts notify on opening and closing. Cloud Run worker pools
also have a log alert for out-of-memory events. Repeat events can notify again
every five minutes, up to 20 times a day per pool, with no closing email.
Email-enabled web alerts require three or more 5xx responses per service
in five minutes. Charts include individual failures. Job, worker and data
alerts retain their thresholds. Never infer delivery from a quiet alarm.
Use `hv_launch stopAfter="infrastructure"` (or `hv_plan` / `hv_apply`) to
review and apply native dashboards and alert policies. Plan again after a
Google Cloud infrastructure change to review monitoring for its applied targets.
`hv_status` reads alarm state on demand with no scheduled GitHub Actions cron.
Show the plan’s coverage gaps and any cloud monitoring charges when reviewing
costs. To retire alarms, clear any incident recipient, set `alarms: false`
and apply the reviewed removal.

## Diagnose, inspect, and adopt

Before retiring a Railway source after a Google Cloud move, use `hv_migrate retirementStatus=true` with the project, source and target names. For each finding, identify which removal it affects and which service or data the owner wants to preserve. Carry accepted losses into the removal review. Skip optional checks that only prove a discarded feature still works. A required tool check still governs its operation. Continue independent approved removals.

If the requested deletion is unsupported and the owner chooses to do it by hand, give them the exact provider resource link, the button to use and what it deletes. Check the scope first, especially when a project contains several environments. Report completion after there is evidence of deletion.

Use `hv_status`, `hv_health`, `hv_logs`, `hv_ci_status`, or the appropriate current
read-only capability for the user's question. Preserve known public URLs and
their environment/source even when DNS is unmanaged. Do not infer a domain or
DNS provider from an application name.

When `hv_health` reports a bindings conflict for another environment, it skipped
that deployment. Report the selected endpoint’s result separately. Check the
other environment’s recorded identities before drawing conclusions about it.

`hv_inspect` performs read-only provider forensics. Start with its advertised
discovery mode if selectors or capabilities are unknown, then use only the exact
supported scope. A same-named resource is a candidate, not proof of ownership.
Duplicate or incomplete identities remain ambiguous. A successful response that
omits necessary evidence cannot establish absence or health.

Use `hv_import` only when the user explicitly wants to adopt existing provider
infrastructure. Present the exact observed resources and mappings, then use its
required confirmation. Do not use import as a repair shortcut that replaces
accepted desired state, or as a way to perform read-only discovery.

When the app supplies a support reference, use `hv_logs source="request"` with its exact project, environment and reference. Use `verifyReceipt=true` to check a linked SendGrid message. Report the last observed step, app-reported delivery and provider-confirmed delivery separately. The [request marker format](https://github.com/davejohnson/hypervibe/blob/main/docs/engine-diagnostics.md#trace-a-customer-request) explains how to carry the reference through queued work and link a receipt.

Keep diagnostics value-free. Configuration-key presence does not prove active
usage, credential validity, monitoring access, or runtime health. A successful
administrative database connection does not prove the application uses the same
target or credential. Report supported alignment evidence and remaining gaps.

For database credential incidents, distinguish raw references, resolved provider
configuration, selected deployment configuration, fresh SQL authentication and
application operation. `databaseConsumers` includes declared database aliases;
unchanged reference strings do not mean a running workload has current values.
Keep each affected workload pending until its intended deployment configuration
is active and older deployments have drained. Unknown provider evidence is not
proof of completion.

Database authentication belongs to the reviewed credential lifecycle. Its native
probe verifies the selected replacement, role and database; administrative access
does not establish application connection settings, runtime provenance or use.
Separately authorized `hv_db_query` diagnostics can check session identity, but
its managed connection path may require temporary access authorization. Report
that evidence separately from application authentication. Database names and
schemas are distinct. Do not rename either as a credential fix.

Railway database operations do not create public TCP proxies. Existing reachable
endpoints and cleanup of access recorded by earlier operations remain supported.
Without a verified private connection or reachable endpoint, report the access
limitation rather than opening a public port.

If the user explicitly authorizes a private diagnostic connection, an operator
may use Railway CLI in their own terminal. Check `railway connect --help` for
`--ssh`, `--project` and `--environment`; older versions require an upgrade.
The [official CLI v5.27.0 source](https://github.com/railwayapp/cli/blob/v5.27.0/src/commands/connect.rs)
supports this scoped command without changing the linked project:

```sh
railway connect '<verified-service-name>' --project '<project-id>' --environment '<environment-id>' --ssh
```

Independently match the current service name to the exact bound service first:
this command accepts a name, not a service ID. Always pass `--ssh`; bare
`connect` may choose a public proxy. Forced SSH errors do not fall back to public
access. Use the CLI's own authorized session and an already registered local SSH
key. [First-time key registration](https://docs.railway.com/cli/ssh) is a separate
access grant, requiring its own authorization. Exit the database client to close
the local tunnel. No public endpoint is created.

Do not run `--tunnel-only` through agent-captured output: it
[prints passwords and connection URLs](https://docs.railway.com/cli/connect).
Keep this operator terminal workflow separate from Hypervibe automation; do not
collect CLI output, process arguments or connection strings as evidence. A tunnel
or administrative SQL login does not verify application credentials, deployment
provenance or operation. This exception authorizes no SQL mutations, credential
rotation, deployment or other infrastructure changes.

Hypervibe has paused runtime secret age reports and managed password rotation
on Google Cloud, AWS and Azure. Earlier specs may contain `secretRotation` or
`database.passwordGeneration`. Hypervibe ignores those fields on upgrade.
Existing credentials stay in place. For an interrupted change, keep the old
credential available and use `hv_plan` to review any pending database or
workload updates. Verify the app with `hv_health` before retiring a key at
its issuer. A saved review that starts a password rotation requires a new plan.

## Operational tasks and recovery

Use supported Hypervibe commands and current action schemas for one-off database
or application tasks. Do not temporarily change a release command to run a data
operation. Preserve the exact environment, provider target, and deployment lock;
an uncertain previous execution must be reconciled before any repeat that might
duplicate effects.

For rollback or restore, inspect existing evidence through the supported
Hypervibe workflow before proposing the action. Keep source identity, retained
recovery point, release provenance, and requested destination explicit. Distinguish
configured backups, an available point, compatible evidence, available images,
and a verified restore. None implies the others.

Use `hv_rollback` and the current plan/capabilities when appropriate. Unsupported
provider combinations, missing recovery prerequisites, and unknown observations
remain blockers. Do not reconstruct historical evidence from the current desired
state or replace a retained baseline to make recovery appear possible.

For managed-CI environments that need delegated runtime secret updates without
deploying or changing unrelated infrastructure, use `hv_plan scope="secrets"`
with `secretRefs`. For isolated removal of retained provider resources adopted
through `hv_import` cleanup modes (on providers with a cleanup driver), use
`hv_plan scope="retained-cleanup"` without deploy inputs.

For iOS App Store Connect releases (after installing the opt-in plugin with
`hypervibe plugin add @hypervibe/plugin-appstoreconnect`), use
`hv_appstore_status` for read-only TestFlight builds, beta groups, testers,
submission readiness and App ID capabilities, and `hv_appstore_submit` to
preview and explicitly confirm promoting a verified TestFlight build to App
Store review after verifying compatible deployed server evidence.

For cloud shutdown and destruction, follow the supported order and require exact
consequential confirmations at each step:

1. Remove each cloud environment with `hv_plan scope="teardown"` (adding
   `deleteFinalSnapshot=true` on AWS when the user also wants the final database
   snapshot deleted) and `hv_apply`, then commit and push the removed release
   workflow and spec/binding updates.
2. On Google Cloud with `database.placement: "app"`, remove the empty shared
   database server with `hv_plan scope="shared-database" intent="remove"` and
   `hv_apply` (two confirmed steps: turn off deletion protection, then delete).
3. Remove Hypervibe's cloud project/account setup with
   `hv_connections action="remove-project"` (preview first, then confirm with
   `previewId` and `confirm=true`): `provider="cloudrun"` with `gcpProjectId`
   and `adminAuth="default"` (deletes a Hypervibe-created Google project,
   including its container image repository, build bucket, Hypervibe state
   bucket and logs), `provider="aws"` with `awsAccountId`, or `provider="azure"`
   (confirming with `azureSubscriptionId` from the preview).
4. Use `hv_destroy` only when the user wants to delete **local Hypervibe records**
   (never touches provider resources).

Preserve dependencies and stop after failed or unknown deletion. Report success
only when terminal absence is verified; a submitted deletion request is not
proof that data is gone.

End with the practical outcome, exact public links where available, and any
failed, skipped, pending, blocked, unsupported, or untested part. A command never
attempted because a prerequisite failed is skipped, not failed.

## Initial PostgreSQL import

Use this only for a trusted local custom-format backup (`pg_dump -Fc`) and
an idle, empty, dedicated Google Cloud SQL PostgreSQL database with restricted
app access. Additional roles and default grants must be absent. Keep the app
and other writers stopped throughout. Install a compatible `pg_restore` in
the standard system or Homebrew location on the Hypervibe host. Allow space
for a private temporary copy of the backup.

1. Call `hv_plan` with explicit `project`, `env`, `scope="database-import"` and
   `postgresArchive` set to the absolute path of a regular `.dump` file.
2. Confirm the trusted source, digest, environment, Google project and instance
   with the owner. Backups can execute SQL as the application database owner.
   Use the exact approved `hv_apply` with no deployment inputs.
3. Compare the table and row totals and key records with the original before
   releasing. The import skips source ownership and access grants. It does
   not include external files. If interrupted, inspect the live database
   before planning again. A new import refuses existing data.


## Migrating between environments

Use `hv_migrate` to move an app's data and settings between environments; it
needs no separate transfer-access preparation.

- **Inspecting a private Railway PostgreSQL source:** Call `hv_migrate` with
  `inspectSource=true` (requires pre-registered SSH identity and trusted host
  keys) to review one query returning PostgreSQL version, user-table count, and
  estimated live rows. Works with any destination name, even undeclared. If the
  source spec already records `database.version`, `hv_migrate` uses it directly
  without SSH inspection.
- **Target support:** New destinations default to OpenTofu-managed Google Cloud.
  At `needs_setup_approval`, show the target/version changes and confirm with
  `confirmSetup`. Empty first releases ask for `confirmRelease`. Existing AWS
  destinations support importing runtime settings only (`settings_ready` ->
  prepare infrastructure plan separately; data and traffic stay put). Guided
  migration to Azure is unavailable.
- **Data copy & limits:** Final cutover and large-data copies are not yet
  live-verified; say so before relying on them. Before asking approval to copy,
  disclose in plain words that while the copy job runs, source access is held in
  a temporary secret in the target GCP project (which the app there could read)
  and deleted when the job ends. Fresh post-copy comparison (`verifyOnly`) of a
  private Railway database is refused; the copy's own check is its proof. Copy
  and verification read objects across providers and can incur transfer charges.
  A prior file receipt without byte verification needs a reviewed refresh before
  release or cutover.
- **Data-only rehearsal / refresh:** Use `hv_migrate` with `from`, `to`, and
  `copyOnly="preview"` on an existing Google Cloud destination. Review database,
  buckets, replacement, temporary access, and costs, then pass `confirmCopyOnly`.
  Stop at `copied` and report verification. Keep `copyOnly` separate from full
  migration flags.
- **Full migration & cutover:** Full migration also stops at
  `needs_secret_import` and `needs_copy_approval` while the source keeps serving.
  Pass `refreshData=true` only after approval to replace a verified copy, and
  `verifyOnly=true` where supported to compare rows/checksums/files. For
  SendGrid Inbound Parse, check whether the callback targets Railway directly
  (keeping the source needed) or moves with the public hostname (include its
  downtime in the maintenance window and re-verify delivery after cutover). At
  `needs_cutover_approval`, show the steps and maintenance window, then continue
  with `cutover=true` and `confirmCutover=true`.

## Managed databases, upgrades, and recovery

- **Shared vs dedicated servers:** New AWS and Azure production/staging
  databases share one app-owned server (configured once in `databaseServers.aws`
  or `databaseServers.azure`). Set `database.placement: "dedicated"` for an
  isolated server; if production already owns a dedicated server, staging cannot
  join it—ask the owner before adding a separate billable server. On Google
  Cloud, `database.placement: "app"` shares one Cloud SQL server; tearing down
  an environment removes only its database and leaves the server billed until
  removed via `hv_plan scope="shared-database" intent="remove"`. Placement cannot
  be changed in place on an already-provisioned Cloud SQL database.
- **Google Cloud shared server upgrades & connections:** All environments on a
  shared Cloud SQL server share one PostgreSQL major version. Raising
  `database.version` upgrades the whole server in place: warn the user which
  environments are affected, that they will be unavailable for up to an hour
  (~45 minutes on the smallest server), and that it is irreversible; never split
  an environment onto its own server just to change versions. Each database on
  that server defaults to 5 connections (max 20 total across the app's
  environments); raise `database.connections` via `hv_spec` + `hv_plan` +
  `hv_apply` (no app restart) if logs show "too many connections". AWS and Azure
  do not impose a per-environment connection cap.
- **Database-only app access (GCP):** New dedicated Cloud SQL databases record
  `database.appAccess: "database-only"` (can migrate schema, no server admin
  rights). Existing dedicated instances can opt in via `hv_spec` and confirming
  `database-access:postgres` in `hv_plan` (preserves password, removes public
  DB access, keeps on-demand worker read access).
- **Point-in-time / backup restore copy:** Set `database.restoreCopy.at` (or
  `database.restoreCopy.backupRunId` for a standard GCP backup) and review the
  normal plan. Explain that the separate server contains every database on the
  source and incurs charges until removed; keep app traffic on the existing
  database unless asked to switch.

## Domains, DNS, and redirects

- **Before moving a domain to Google:** Use `hv_connections view="google-dns-zone"`
  with the project, Google environment and exact zone in `scope`, e.g. `example.org`.
  Check the project ID and compare Google's nameservers with public DNS.
  `found` alone proves neither control of live DNS nor permission to write.
  `absent` applies only to the selected project. On `api_disabled`, review
  `hv_connections provider="gcp-dns" action="prepare"` with the same project
  and environment, omitting scope. This only enables Cloud DNS. After browser
  approval and verification, check the zone again. Stop on other blocks. Keep the
  current delegation until all records and forwarding rules are accounted for,
  replacement answers are verified, and the owner approves the switch.
- **Empty public Google zone:** If the zone is absent and another provider
  serves the registered domain, use `hv_spec` to set `googleDnsZone` on the
  original Hypervibe-created Google environment. Use `hv_plan` with project,
  env and `scope="dns-zone"` alone. The delegation check requires `/usr/bin/dig`
  and access to parent nameservers. Show the saved browser review. Google
  [charges for the zone](https://cloud.google.com/dns/pricing) from creation,
  even before delegation. Only after approval, use `hv_apply` with the same
  project, env, planId and `useBrowserApproval=true`. Verify the returned zone
  and nameservers. A failed or interrupted apply must be checked before a fresh
  review. Removing the app or clearing the field leaves the zone in place.
  This step copies no records and never changes registrar settings.
- **DNS selection:** Configure `environment.dns` independently of hosting
  (Cloudflare, Google Cloud DNS, Route 53, or Azure DNS) using an existing
  verified zone ID and scope (never infer ownership from a name match). Plan
  DNS via `hv_plan`, apply its saved stage, and re-plan dependent work. All four
  DNS backends have pinned-provider local coverage, while live apply,
  propagation, and teardown remain live-unverified—state that gap honestly.
- **Multiple hostnames:** Use `environment.domain` (plus optional
  `domainService`) for the canonical hostname and `environment.domains` for
  additional hostnames (inheriting the primary service unless specified). On
  `needs_dns`, save the connected zone selection for every returned hostname in
  one `hv_spec` update and continue; pending DNS changes batch into one plan
  while verifying each hostname separately.
- **Cloudflare `www` redirects:** For a public apex on Cloudflare DNS, leave
  `www` out of serving hostnames unless the owner wants it served directly.
  Hypervibe defaults to a permanent `www` -> apex redirect at Cloudflare once
  the apex serves HTTPS (`hv_plan scope="domain-redirects"`). Verify the live
  redirect before declaring both names working; resolve conflicts if `www`
  already carries traffic. Set `domainRedirects: []` to opt out.
- **Cloudflare Email Routing:** For declared `email.forwarding`, use
  `hv_plan scope="email-routing"` via OpenTofu (destination addresses must accept
  Cloudflare's verification email before planning rules; live-unverified).
- **Cloud-specific HTTPS notes:** AWS uses CloudFront (apex requires Route 53 or
  Cloudflare DNS; estimates include requests/transfer). Azure publishes the
  route before issuing its managed certificate—warn of brief HTTPS interruption
  if moving a live hostname. Re-run `hv_plan` to track pending certificates; a
  pending certificate is not a completed deployment.
- **DNS defaults & limits:** Public DNS, required HTTPS, no wildcards; preserve
  existing DNSSEC and CAA policy. Managed Cloudflare web domains default to
  proxied where supported (check `hv_status` / `hv_plan` for proxy drift). Zone
  creation, DNSSEC/registrar edits, automatic CAA edits, private DNS, and
  wildcards are unavailable. SendGrid records wait for observed domain
  authorization; SendGrid email provisioning on GCP/AWS/Azure remains blocked
  (see `hv_inspect({})` for current capability evidence).
- **Moved-domain handoff & cleanup:** DNS ownership state currently requires the
  originating installation ([issue #953](https://github.com/davejohnson/hypervibe/issues/953)),
  except a moved address on GCP with `hosting.managementState: "project"` shares
  its record via project cloud storage (live-unverified). If local and shared
  records diverge, ask the user which to keep and pass `sharedRecord` on
  `hv_plan scope="domain-handoff"` (never choose for them). After direct GCP
  HTTPS is serving, `hv_plan scope="domain-handoff" retireForwarder=true`
  reviews deleting the unused Cloudflare forwarding Worker.

## Renaming environments, GitHub transfers, and teammates

- **Rename an environment:** Call `hv_spec` with
  `renameEnvironment: { from: "<old>", to: "<new>" }` and commit the updated
  spec. Internal keys for cloud resources, workflows, env files, and secrets
  stay intact; a name that still owns resources must be torn down before reuse.
- **After a GitHub rename or transfer:** Open the new origin with published spec
  and bindings (GCP projects with local state need the original computer).
  Preview with `hv_spec` + `project` + `githubTransfer: { from: "<old-owner/repo>" }`.
  Show the verified repository ID, old/new names, settings edit, Google
  projects, sign-in status, and local connections whose scope will move; obtain
  approval before repeating with `githubTransfer.confirm`. Commit and push for
  teammates (each computer verifies independently with shared state). For a
  shared Google CI identity, run `hv_launch stopAfter="ci-workflow"` on one
  branch environment per GCP project and approve each updated OIDC rule.
- **Moving to another computer / teammates:** Clone the repo and connect GitHub
  and the cloud with your own credentials; Hypervibe reads `.hypervibe/spec.json`
  and `.hypervibe/bindings.json`. For new GitHub-linked GCP/AWS/Azure projects,
  approve the state storage and KMS key in the first `hv_plan`, then commit
  bindings whenever a new state partition is recorded. To migrate an existing
  local-state app to shared state, set `hosting.managementState: "project"` via
  `hv_spec` on the machine holding local state, approve the setup and state
  transfer plans separately, and commit the updated bindings. Personal logins
  and the local Hypervibe database remain machine-local.
