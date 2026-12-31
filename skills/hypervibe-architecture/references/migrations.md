# Migrations, consolidation, and zero-downtime cutovers

Use this guide when changing an already-running app's topology, consolidating
environments, or moving traffic or data ownership between environments.

## 1. Identify what is actually serving

Start with the outcome the owner wants. Identify environments by what they
serve, the data they hold, and their provider identities—never by label alone.
A new environment with the desired name can still be the wrong one to keep.

- Compare the repository's desired state (`.hypervibe/spec.json`) with
  Hypervibe's read-only observations (`hv_status`, `hv_inspect`,
  `hypervibe diagram --env <name> --live`).
- Follow a real request from its public hostname to its origin. The DNS record,
  a forwarding service, and the underlying hosting attachment can have
  different owners.
- Locate current writes, background jobs, file uploads, inbound webhooks (such
  as SendGrid Inbound Parse), and any other callers of resources the change
  would affect.
- A successful health check confirms *a* response; use route evidence to
  confirm *which* app responded. A copy receipt establishes what matched at its
  recorded time.

## 2. Propose the move in the owner's terms

Show what stays, what moves, what goes away, and why:

- Prefer changing the serving app in place when its identity and data can be
  preserved. If a replacement is necessary, identify the concrete dependency it
  solves (for example, Cloud SQL `placement` cannot be switched in place).
- Distinguish a shared database server (`placement: "app"`, isolated per-env
  databases and credentials) from shared tables or credentials. Never share a
  production database server across separate projects or clients.
- Keep the owner's cost ceiling, retention choices, and acceptable downtime
  attached to the proposal. Check fixed charges and usage separately; omit an
  optional service that exceeds the ceiling.

## 3. Order prerequisites around what must keep working

For each proposed prerequisite, name what removing the resource now would break
and who still needs it. Use the owner's stated tolerance for loss or downtime;
an environment name alone cannot establish that tolerance. If a consequence
falls outside their decision, ask about that consequence once.

- Example: if an owner wants working signup tests on a new staging app and
  explicitly accepts losing the old test inbox immediately, proceed with
  approved cleanup and track a delivery test on the new app. If that receiver
  also handles customer mail, verify customer mail reaches its new destination
  before removing the old receiver. Continue independent work in parallel.
- Decide which copy can accept writes during a data move and how new writes
  would survive a rollback.
- Verify a replacement through its intended public path when the next step
  depends on continuity.

## 4. Plan HTTPS certificate continuity before moving DNS

For a live HTTPS hostname, establish when the destination can issue its
certificate before switching traffic:

- **Google Cloud:** If standard Cloud Run domain mapping requires moving DNS
  first and the owner needs zero-downtime continuity, consider a Google global
  external Application Load Balancer with DNS authorization. Google can issue
  its certificate while the old route continues serving traffic. Test the new
  address using the public hostname, then switch DNS. For several app projects,
  check whether they belong to the same Google Cloud organization before
  proposing a shared load balancer; a dedicated frontend can start in the
  serving app's project. See
  [Certificate authorization](https://docs.cloud.google.com/certificate-manager/docs/domain-authorization)
  and [cross-project routing](https://docs.cloud.google.com/load-balancing/docs/https).
- **AWS:** CloudFront + ACM validates via DNS before cutover; zone apex
  requires Route 53 or Cloudflare DNS.
- **Azure:** Container Apps publishes the route before issuing its free managed
  certificate. Warn the owner about possible brief HTTPS interruption when
  moving an already-live hostname.

## 5. Execute and retire cleanly through Hypervibe

- Use Hypervibe's operating skill (`skills/hypervibe`) and reviewed
  `hv_spec` → `hv_plan` → `hv_apply` (or `hv_migrate` for supported cloud moves)
  workflow.
- Put app-specific consequences alongside the relevant actions in the review
  using the facilities available in that version. Identify any material
  consequence the saved review cannot represent before presenting it for
  approval.
- A different operation or similarly named resource is not a substitute for a
  missing capability. Report the specific gap and continue independent work.
- Retire old resources in their exact provider scope only after verifying
  continuity, and keep or discard historical copies according to the owner's
  explicit decision.
