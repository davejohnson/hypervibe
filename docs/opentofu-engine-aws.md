# AWS engine implementation notes

The AWS backend for the [OpenTofu engine](opentofu-engine.md). It follows the
same lifecycle as GCP (`hv_spec` → `hv_plan` → approved `hv_apply`), with the
same local encrypted state, saved plans, approvals and receipts. This page
records AWS implementation decisions and dated evidence. Product scope and future
priorities belong to the [common user journey](development/user-journey.md). This
page does not establish a complete supported AWS journey.

## Recorded evidence

The earlier deployment and teardown results were recorded on 2026-11-12; the
guided launch was recorded on 2026-11-14. These results describe the named apps
and runs. They do not verify other profiles, workloads or subsequent revisions.

| Piece | State |
| --- | --- |
| Runtime logs and deployment health (`hv_logs`, `hv_health`) | Built; offline transport and command tests only, no live validation. See [diagnostics scope](engine-diagnostics.md). |
| Sign-in without the AWS CLI | Built; verified live |
| One-time setup (deploy role, boundary, GitHub OIDC, local key) | Built; verified live |
| OpenTofu runs as the deploy role | Built; read-only probe verified live |
| Registry, runtime role, storage, database, app login | Built; applied live (billforge `aws`) |
| Image builds and releases (`hv_deploy`) | Built; verified live (demo app) |
| Private package tokens in CodeBuild / BuildKit | Built; offline request, generated command and runtime-isolation regressions; not live verified |
| Web services as containers (Fargate, ECS Express Mode) with a database that has no public address | Built 2026-11-17; the generated configuration passes `tofu validate` against the pinned provider and offline request tests. **Verified live 2026-11-19 (us-east-1)** by one passing run of the `aws-engine` [live profile](provider-conformance.md) on a new environment: one apply creates the cluster, database, storage, web service, workers and scheduled job; the web service answers over HTTPS and uses the database, which has no public address and does not answer a connection from outside; a release, an update and a teardown. Three faults were found and fixed on the way: a zero build limit on a new account, the database login created after the services that read it, and a release reported unfinished while AWS still listed the old configuration. **Not yet run live**: rollback and the move of an existing Lambda environment are unverified |
| On-demand worker and cron (Fargate) | Built; verified live (demo app) while web ran on Lambda: generated secret, storage with the runtime role, worker woken by the next-due timer while Aurora was paused, no drift after releases. The waker's web-request check now reads load balancer metrics and is not yet run live |
| Environment teardown (`hv_plan scope="teardown"`) | Built; verified live (demo and billforge `aws`): a read-only sweep found nothing left |
| Removing Hypervibe's setup from the account (`hv_connections provider="aws" action="remove-project"`) | Built 2026-11-22; offline tests only against a stand-in account that answers in the shapes of AWS's API reference. **Never run against AWS.** See [removing the setup](#removing-hypervibes-setup-from-the-account) |
| `hv_launch` (one reviewed plan: registry and build project in their own state, the first image built inside the apply, then everything else) | Built; verified live (demo app, 2026-11-14): one round, no sign-in (account access reused), web health-checked, database, secret, storage and cron working, worker jobs done 87 s (cold start) and 0.7 s after due, empty plan after |
| Custom HTTPS hostnames on public web services | Per-host ACM, CloudFront and DNS plans implemented. The three-host configuration passed validation with the pinned AWS provider. Offline checks cover service selection, exact approvals and independent retirement. Live issuance and traffic remain unverified. |
| Runtime settings copy (`hv_migrate`) | Built; not yet run live |
| Dedicated Aurora Serverless database (`database.placement: "dedicated"`) | Implemented. Planning, binding and teardown checked offline. |
| CI releases | Implemented; offline verification, live unverified; see [branch releases](engine-ci-releases.md) |
| Data copy | Not built |
| Live worker state in `hv_status` | Not built; use `hv_health` and `hv_plan` |

The AWS planner supports Aurora Serverless for environments with any name.
Redis and queues remain outside the AWS engine's capabilities.

## Custom HTTPS

Each custom hostname can point to a public ECS Express web service in the environment. For example, set `domain` to `example.com` and `domainService` to `web`. Add `www.example.com` and `api.example.com` under `domains`, with `service` set to `web` and `api` respectively. Select the existing DNS zone for each hostname. Each service keeps its AWS address. Hypervibe requests a separate DNS-validated ACM certificate in `us-east-1` for each hostname. Once ACM issues the certificate, the next review covers the distribution and its request and delivery charges. The distribution forwards application requests, cookies and query strings over HTTPS to the exact AWS-assigned origin. CloudFront uses the origin hostname for routing. [ACM requirements for CloudFront](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html) · [AWS origin request policies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-origin-request-policies.html)

The account connection review covers the shared deploy role’s access. With custom HTTPS enabled, it can list distributions across the account and list ACM certificates and their tags in `us-east-1`. The distribution list exposes custom origin header values on other distributions, which may contain secrets. The narrower domain-conflict lookup requires a distribution or tenant that already has a certificate for the hostname. Hypervibe checks before that resource exists. [CloudFront list response](https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_ListDistributions.html) · [Domain conflict lookup requirements](https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_ListDomainConflicts.html)

The role can request a public, DNS-validated certificate there for the hostname in its request tag. AWS uses the same tag permission for creation and for tagging an existing resource. The role can set only `managed-by=hypervibe`, `hv-environment`, `hv-domain` and `hv-service`. Existing values for those keys must match. A distribution with missing or matching ownership tags can therefore be tagged, its traffic redirected, or the distribution deleted, even if another team created it. The role can likewise tag and delete an existing certificate with an AWS-managed key pair in `us-east-1` and delete any certificate there that already carries all four ownership tags. Hypervibe itself requires the saved resource ID and matching scope before managing an existing route or certificate. Accounts using the standard connection without custom HTTPS retain full ACM access in every region, including exporting the private keys of exportable certificates. [ACM certificate exports](https://docs.aws.amazon.com/acm/latest/APIReference/API_ExportCertificate.html) · [CloudFront authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_cloudfront.html) · [ACM authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_acm.html) · [ACM key pair origin](https://docs.aws.amazon.com/acm/latest/userguide/acm-conditions.html)

Each hostname gets its own CloudFront distribution. After CloudFront reports it deployed, Hypervibe reviews its traffic record in the selected public zone and checks HTTPS at the selected service’s health path. The validation CNAME remains in place for renewal. At the zone apex the supported targets are a Route 53 A alias and a flattened Cloudflare CNAME. A subdomain can use a CNAME. The alias review names existing traffic destinations. CloudFront can begin sending requests to a more specific alias before DNS changes. Hypervibe checks the original records again before applying the saved plan. [Pinned AWS provider distribution contract](https://github.com/hashicorp/terraform-provider-aws/blob/v6.70.0/website/docs/r/cloudfront_distribution.html.markdown)

## Access

- **Sign-in.** Hypervibe implements AWS Sign-In OAuth, the documented flow behind
  `aws login` (same-device client, PKCE, DPoP). The admin session stays in memory
  and is used once for setup. Nothing to install.
- **One sign-in, one click.** After signing in, the local page lists the exact
  setup changes and the person approves them there. To approve in chat, pass the
  preview’s account ID as `awsAccountId` together with its `setupPreviewId`.
- **Reconnect a revoked deployment key.** Setup checks the saved key with STS
  and reads the managed IAM user's access keys in the signed-in account. It
  reuses a working key saved on this computer, or asks to create a replacement
  after AWS confirms revocation. Incomplete reads leave the saved access in
  place. If both IAM key slots are occupied, setup asks the account
  administrator to review them. If the user itself was deleted, the same approval
  can create it again. If this computer cannot read its saved key, sign in to
  AWS. Setup checks the recorded accounts of apps sharing that connection and
  shows which local connection it will replace. With no deployed account on
  record, review the AWS account number shown before approving.
- **Expired-session 400.** AWS returns `400 Bad Request` with no redirect when
  the browser holds cookies from an expired AWS session
  ([aws/aws-cli#10186](https://github.com/aws/aws-cli/issues/10186)). The page
  explains this and links to sign out of AWS. A private window also works.
- **What setup creates** (all free):
  - `hypervibe-deploy` (role, one per account): what OpenTofu runs as for every
    project, from this computer and from GitHub Actions in each trusted owner's
    repositories (`repo:<owner>/*`, keyless OIDC). Earlier versions created one
    role per project; the next setup run moves their saved access to this role
    and removes them.
  - `hypervibe-deploy` (policy): workloads, database, storage, schedules,
    parameters under `/hypervibe/*`. IAM writes are limited to roles under
    `/hypervibe/app/` that carry the boundary.
  - `hypervibe-app-boundary` (policy): the most any app role can do. It has no
    IAM writes, and the deploy role is denied changing it or removing it from a role.
  - `hypervibe-local` (user): can only assume deploy roles. Its key is stored
    encrypted on the computer; the engine gets one-hour role credentials.
  - `hypervibe-web-infrastructure` (role): only Amazon ECS can use it, to manage
    the load balancer, certificate and scaling of web services (AWS's own policy).
  - GitHub sign-in for AWS (an IAM identity provider for
    `token.actions.githubusercontent.com`), only when the account has none.
- **Trust uses the account principal plus `aws:PrincipalArn`.** A user created
  seconds earlier is rejected as an "invalid principal"; the account never is.
- **One sign-in per account.** Access is saved per GitHub owner (`<owner>/*`), so
  a new repository of the same owner needs nothing. A project of another owner
  (or with no remote) reuses the account's access without signing in when exactly
  one account is connected and its access is current; otherwise setup signs in.
  A new owner's GitHub Actions need one setup run to be trusted.
- **Region** follows the app's other environments, otherwise `us-east-1`.
  Hypervibe states the choice; it does not ask.

## Runtime choices

Cost figures below are estimates recorded during the November 2026 design work,
not current quotes.

- **Web: containers on Fargate through ECS Express Mode (decided 2026-11-17).**
  One container is always running, so there are no cold starts, one container
  serves many requests on a shared database connection pool, and WebSockets and
  long requests work. AWS gives each public service an HTTPS address
  (`<service>.ecs.<region>.on.aws`), shares one load balancer between up to 25
  services in the account's network, replaces containers gradually on release
  and rolls a failed release back. A web service that is not public is an
  ordinary ECS service with no route to it. Each service scales from one to
  three containers on CPU. Lambda was the earlier path: it cost nothing while
  idle, but it sits outside the network, so it could reach the database only
  through a public database address or a NAT gateway (about $33/mo, estimated).
  Lambda as an opt-in for apps without a database is not built.
- **Why not a plain load balancer behind CloudFront.** A load balancer without
  a certificate needs CloudFront for HTTPS, and then reports every request to
  the app as plain HTTP (`X-Forwarded-Proto: http`), which breaks secure cookies
  and HTTPS redirects. Express Mode terminates HTTPS on the load balancer.
- **No App Runner.** It closed to new customers on 2026-04-30.
- **No Elastic Beanstalk for workers.** It runs always-on EC2 instances.
- **Worker: on demand.** A Fargate service at zero tasks, woken by an
  EventBridge Scheduler check, like the GCP worker pool and Workflows waker.
- **Cron:** EventBridge Scheduler running a Fargate task.
- **Aurora placement and capacity.** Each environment gets its own PostgreSQL
  database, owner login and worker login. New databases default to
  `database.placement: "app"` and run on the app's Aurora Serverless cluster. Its tenants share
  an AWS account, region and PostgreSQL major. Set cluster capacity and the
  idle pause delay in `databaseServers.aws`. Existing app clusters keep their
  resource names, state and database logins.
- With `database.placement: "dedicated"`, the environment gets its own Aurora
  cluster, writer and final snapshot, managed in a separate OpenTofu state.
  Its region, PostgreSQL major and `database.server` capacity are independent of
  other environments. Dedicated clusters default to 0.5–2 capacity units.
  Setting the minimum to zero enables idle pausing. A new tenant cannot join an
  existing dedicated cluster. Creating another cluster requires an explicit placement.
  Older dedicated clusters recorded in the original workload state retain
  their existing bindings. The current planner cannot reconfigure those clusters.
- **App-shared database verification.** The app and worker logins can connect
  only to their own database. Each tenant revokes the public connection grant.
  Verified live 2026-11-15 in us-west-2: the first launch created the cluster;
  a second testing environment launched in 3m12s with no cluster change. Its
  waker login was refused on the other environment's database
  (`permission denied for database`). Tearing it down dropped only its database,
  and tearing down the last environment removed the cluster.
- **Database network: no public address (decided 2026-11-17, replacing the
  2026-11-10 public endpoint).** The cluster is not publicly accessible and its
  security group admits port 5432 only from the account's default network
  range, so nothing on the internet can connect. Web services, workers and
  jobs run in that network's public subnets (a public address for outbound
  calls, no NAT gateway) and reach the database on its private address over
  TLS. Hypervibe's own SQL goes through the RDS Data API and needs no network
  path. Other workloads the account owner runs in the same default network
  can reach the port and still need the generated password.
- **Secrets: SSM Parameter Store `SecureString`**, which is free. Secrets Manager
  costs $0.40 per secret per month.
- **Secrets reach containers by reference.** ECS reads each declared secret
  from Parameter Store when a container starts; values never enter the service
  configuration or engine state, and only the runtime role can read them.
  A service can set `databaseEnvAliases: { APP_DB: DIRECT_URL }` to read its
  database login as `APP_DB`. Both `DATABASE_URL` and `DIRECT_URL` refer to
  the direct Aurora application login. Each ECS web service, worker or scheduled
  task receives only its declared aliases. The generated references have been
  checked offline. [ECS Parameter Store references](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-ssm-paramstore.html)
- **The database master password is managed by RDS**
  (`manage_master_user_password`, one Secrets Manager secret), so it never enters
  engine state. Hypervibe creates the app login through the RDS Data API, the
  way GCP uses the Cloud SQL Data API.
- **Aurora version: the newest minor of the spec's major**, read from AWS at plan
  time. Aurora PostgreSQL 18 is available (18.6 in us-west-2 on 2026-11-10), so
  apps on Postgres 18 elsewhere move without a downgrade.
- **Image builds: AWS CodeBuild**, like Cloud Build on GCP, so no local Docker.
  Hypervibe uploads the exact local commit (`git archive`) and adds the RDS
  certificate authorities to the repository's or the generated Dockerfile. Generated images pull their base from
  ECR Public, which avoids Docker Hub's pull limits on shared build hosts. Tags
  are immutable commit SHAs, and an already-built commit reuses its image.
- **Workload startup.** Web services with a declared `startCommand` use a
  separately tagged image with the Docker entrypoint cleared. ECS runs each
  service's command with `sh -c`. The ordinary image keeps the repository's
  startup behavior for other workloads, including worker and scheduled task
  commands that pass arguments to the image entrypoint. CodeBuild can publish
  both images in one job and reuses each existing immutable tag. The first
  infrastructure apply builds the images before creating workloads. Later
  releases update the web service and register task revisions for workers and
  jobs. Manual and CI worker releases wait for ECS to complete the rollout of
  the newly registered task revision. A paused worker remains at zero tasks.
  Scheduled jobs reference the family and run its latest revision.
  The web override path has offline Docker and AWS request coverage. Live
  qualification remains open. [#717](https://github.com/davejohnson/hypervibe/issues/717)

## Teardown

`hv_plan scope="teardown"` removes a whole AWS environment as one reviewed
plan; every action needs its own confirmation:

1. Hypervibe empties each storage bucket. Buckets are created without
   `force_destroy`, so deleting files is never a side effect of another change.
2. OpenTofu destroys everything it created (`tofu plan -destroy`).
3. Hypervibe checks the scheduled jobs, worker timers and worker workflows in the approved
   deletion with AWS. If a resource still exists or cannot be read, the environment stays in
   the spec. A new teardown rechecks the same resources. With project-owned state, the existing
   S3 state bucket records the approved resource IDs before deletion so a teammate can finish
   from a fresh checkout. The current records are cleared after verification. S3 request and
   retained-version storage charges apply. If the deletion started on an older version of Hypervibe,
   retry from the computer that holds its saved plan. Hypervibe also removes its
   Parameter Store settings, task revisions registered by releases and the CodeBuild log group.
4. The environment's bindings are cleared and it is removed from the spec, so the
   next plan does not recreate it. Hypervibe also deletes its release workflow (`.github/workflows/hypervibe-release-<environment>.yml`) from the local repository, when Hypervibe wrote it; commit and push that deletion, or the next push tries to release an environment that is gone.

While another environment uses the app cluster, teardown drops only the
selected environment's database and logins. Aurora backs up the whole cluster.
Teardown removes a dedicated cluster or an app cluster whose last tenant is
being removed. The cluster keeps a final snapshot
(`<cluster-identifier>-final`) unless the plan
uses `deleteFinalSnapshot=true`, which adds its deletion as its own confirmed
action; for an environment already torn down, it plans just that deletion.
Cleanup confirms the environment's roles are gone (`iam:ListRoles` on
`/hypervibe/app/`). Hypervibe's
account access (deploy role, boundary, local key) stays, for the project's other
environments. Remove it separately once every environment in the account is gone.

## Removing Hypervibe's setup from the account

`hv_connections provider="aws" action="remove-project"` with `project` and the
exact `awsAccountId` removes what one-time setup created. It signs in the way
setup does (the administrator session stays in memory; nothing new is stored).
It is a preview until it is called again with the preview's `previewId` and
`confirm=true`. A preview lasts ten minutes, is used once, and lists exactly what
confirming deletes. Every check is made again on confirm; if the list differs
from the preview, nothing is deleted.

Deleted, in this order, each only when it is what setup made:

1. `hypervibe-local` (user): its access keys, its one policy, then the user. It
   must be under `/hypervibe/`, carry the `managed-by=hypervibe` tag, and have no
   other permissions or groups.
2. `hypervibe-deploy` (role): under `/hypervibe/`, tagged, trusted only by this
   computer's user and by GitHub owners (`repo:<owner>/*`), with no policy other
   than `hypervibe-deploy`.
3. `hypervibe-web-infrastructure` (role): under `/hypervibe/`, tagged, trusted
   only by Amazon ECS, with no policy other than AWS's own.
4. `hypervibe-deploy` and `hypervibe-app-boundary` (policies): older versions,
   then the policy. Setup does not tag policies, so the evidence is the
   `/hypervibe/` path and Hypervibe's description, and that nothing else uses it.
5. The GitHub sign-in for AWS, only when it carries Hypervibe's tag (setup
   created it) and no remaining role signs in through it.

Then Hypervibe removes the AWS access saved on this computer for that account.

It refuses, and deletes nothing, when:

- Hypervibe records an environment in the account, in any Hypervibe project.
- AWS still shows a role under `/hypervibe/app/` (every environment has some,
  in any region and from any computer), a per-project deploy role from an
  earlier version, or a database named `hv-*` or tagged by Hypervibe.
- Any read failed, was cut short or did not have the expected shape. Only AWS's
  "no such entity" answer counts as absent.
- The sign-in is for a different account.

Left in place and reported with a link:

- Anything with an expected name that fails the checks above, and whatever it
  still uses. For example, a deploy role given another policy stays, and so do
  the deploy policy attached to it and the GitHub sign-in it trusts.
- Final database snapshots. They hold data and are never deleted here; delete
  them in the AWS console, or with `deleteFinalSnapshot=true` on a teardown plan
  before removing the setup.

If AWS does not confirm a delete, the removal stops there and reports what was
and was not removed. The saved access stays until a later run finishes;
preview again to continue.

Limits: databases and snapshots are looked for only in regions Hypervibe has a
local record of (saved access, and torn-down environments' snapshots); the
result names them. Other regional leftovers (Parameter Store settings, log
groups, images) are not looked for; teardown removes those. A `hypervibe-local`
user with a console password, MFA device, SSH key, signing certificate or
service credential, and a role in an instance profile, are left alone, because
AWS would refuse to delete them after their keys and policies were gone. GitHub
repositories that still deploy through the deploy role are not detected; the
preview warns that they lose access. The AWS console links are unverified.

## Waking on-demand workers

Aurora pauses only after ten minutes with no connections, and every pending-work
count is a connection. So the waker never counts just because the database is
awake. It counts when the app could have queued work: the worker is running,
the web service had requests in the last five minutes (the load balancer's
`RequestCountPerTarget` metric for the service's target group), a scheduled job just finished (an ECS event), or the next-due timer
fired. With nothing pending, it moves a one-time EventBridge Scheduler wake to
`onDemand.nextWorkAtQuery`'s time. Failures keep one worker running.

Hypervibe marks each on-demand worker's database login with `hv-worker-login=true`.
The scheduler's Secrets Manager rule requires that marker, `managed-by=hypervibe`,
and the selected environment's `hv-environment` tag. It also checks the account,
region, environment path and worker-login name ending. A shared runtime role or
a separate scheduler role uses the same rule. Anyone who can set the matching
tags on a secret with a matching name can give the scheduler access to it.

An approved upgrade marks existing logins in place before updating the role.
Removing a worker deletes its login on the approved apply. A surviving or
recreated secret with a matching name and tags still qualifies while any
on-demand worker remains. Removing the last worker removes the rule.

To revert the policy change in a release, preserve the markers while restoring
the previous read rule. The existing deploy role can apply that change. Running
the original generator also requests tag removal, which requires
`secretsmanager:UntagResource`. The standard deploy role lacks that permission.

A web container is always running. If the app keeps idle database connections
open in its pool, Aurora never pauses and bills its minimum capacity around the
clock; an app that closes idle connections lets it pause. This is unmeasured on
the container path. An uptime monitor that calls the app also keeps it awake.

## Provider pin

`hashicorp/aws` 6.70.0 (released 2026-10-22), with `h1:` lock hashes from
`tofu providers lock` for darwin and linux (amd64 and arm64) and windows amd64.


## Private package builds

Declared outside `NODE_AUTH_TOKEN` or `NPM_TOKEN` secrets are resolved by
CodeBuild from this environment's Parameter Store path and supplied as the
BuildKit secret `npm_token`. The build role can read only the selected token.
Neither token key is wired into web, worker or scheduled-job settings; ordinary
runtime secrets use an explicit name list and exact parameter permissions.
Optional absent tokens are omitted, and an unknown observation blocks the build.
Repository Dockerfiles can use `RUN --mount=type=secret,id=npm_token`.

## Moving an environment off Lambda

An environment created while web services ran on Lambda moves in one reviewed
plan: each web service shows as a replacement (the function, its URL and log
group are removed and the container service is created), the service gets a new
address, and the shared database loses its public address. The plan is blocked
until the account's Hypervibe access is updated once (`hv_connections
provider="aws" action="connect"`), because AWS needs a new role to manage web
service load balancers. This path has offline evidence only.
