# Connections, credentials, and secret boundaries

Read before changing credential setup, local authentication, identity grants, runtime wiring, secret persistence, or result redaction.

For changes to a tool, provider, error or agent instruction, follow the
[agent handoff contract](../connection-form-links.md#agent-handoff-contract).

These are normative maintainer rules, complementary to `ARCHITECTURE.md`,
which remains the infrastructure model's source of truth. Load only the sections
relevant to the task. Paths in code spans are relative to the repository root.

Related contracts: [Connections And Secrets](../../ARCHITECTURE.md#connections-and-secrets), [Runtime Secrets](../../ARCHITECTURE.md#runtime-secrets), and [storage runtime identity](../storage-runtime-identity.md).

Rule IDs remain stable for references. These files are for developing Hypervibe;
the distributed user workflow lives in
[`skills/hypervibe`](../../skills/hypervibe/SKILL.md).

## DG-030

Redact command results before they reach any interface. MCP `structuredContent` and CLI `--json` must expose the same safe envelope; prompts, human output, stderr, and validation errors must follow the same secret boundary.

## DG-031

Credential handoffs must bind the approved origin and exact destinations, reject cross-origin redirects and request paths, bound response streaming through the body deadline, and render only validated value-free outcomes; an upstream error or receipt may echo the uploaded credential.

## DG-032

Cached credential expiry does not prove continuing authorization. Reconnect must recover from remote revocation and consumed one-time exchanges; clear only the rejected grant on definite terminal responses, preserve it on uncertain transport failures, and validate revocation receipts before claiming success.

When a cloud rejects the saved deployment key during use, mark that exact connection failed and tell the owner to reconnect. Bind the update to the saved row and encrypted credential used for that request, so a late response cannot invalidate a replacement. Permission errors, service outages, and rejected temporary tokens leave the saved connection status alone. This uses the normal request to the provider and adds no scheduled checks. Stripe reports an expired API key with its own error code. Its saved connection uses the same conditional update and the message identifies the affected payment mode.

## DG-033

Request externally owned credentials from the current plan's eligible input requirements, not every declared secret. Unknown live state is not proof of absence. Keep invitation approval, private one-time import, and apply approval separate. Persist reviewed intent before sending; reconcile uncertain outcomes against exact historical evidence even after expiry or source changes, never against a pre-existing lookalike. A lost consuming response requires local encrypted recovery or a separately confirmed new invitation, never a second retrieval.

## DG-034

The `hypervibe` CLI is safe to use because it shares Hypervibe state and reconciliation. Direct provider CLIs remain prohibited for infrastructure operations, and MCP agents should use available `hv_*` tools instead of spawning the CLI.

Narrow exception: an explicitly authorized operator may use Railway CLI private SSH in their own terminal for a scoped diagnostic database connection. Follow the [installed recovery guidance](../../skills/hypervibe/references/deployment-and-recovery.md#diagnose-inspect-and-adopt). This permits neither public access creation nor infrastructure, key-registration, credential or data changes. Keep CLI authentication separate from recorded Hypervibe connections and never capture credential-bearing output.

## DG-052

Preserve a live workload's provider-observed runtime identity on updates. When a provider distinguishes control-plane and workload identities, a deploy/admin connection must never seed or become the runtime principal, even for a new resource; use a deterministic least-privilege runtime identity and fail closed when it is unavailable.

## DG-053

Treat provider-generated, non-retrievable credentials as a write-only transaction: validate the exact creation identity, verify all consumers before storing, persist the complete connection set atomically, and best-effort delete the exact new credential on every intervening failure. If the provider client fails before returning the credential to orchestration, that client owns the cleanup.

## DG-054

Generate passwords, tokens, and other secret material only with a cryptographically secure random source; `Math.random()` is never an acceptable secret generator.

## DG-055

Select deployment credentials with the exact repository scope. Repository and organization wildcards may intentionally match, and a verified global connection may intentionally fall back, but a connection scoped to another repository must never be used. The shared environment-task runner passes the project's repository URL through `EnvironmentTaskOptions`; provider adapters interpret it without guessing from an image name or working directory. Without a known repository, only a global credential may match. `seed-registry-scope.api-contract.test.ts` enforces this handoff through the seed and Railway transport boundaries in normal acceptance.

## DG-060

Reusing a control-plane connection never establishes authority to copy its credential into application runtime. Carry connection provenance and the intended hosting principal/scope through shared storage wiring, verify the real workload identity when present, and distinguish confirmed first creation from unknown or missing bound resources. Keep IAM grants explicit and describe their actual scope.

## DG-061

Keep environment-owned CI credentials and database URLs in the CI provider's exact environment scope. Test both apply orders and legacy binding migration with stateful observations across multiple hosting providers; repository-wide secret names cannot prove environment isolation.

## DG-072

Cloud storage must accept the provider-native local credential path (AWS default profile/SSO chain, Google Application Default Credentials, and the Azure default credential chain) as well as explicit automation credentials. A temporary local session may manage or migrate data but must never be copied into a deployed workload as durable authentication; use workload identity or fail with targeted guidance.

## DG-083

Secrets never cross output boundaries. Accept them through `credentialsRef`, encrypted plans, or verified connections; do not print them in tool output, warnings, logs, receipts, specs, or snapshots.

## DG-085

For one-time external handoffs, persist intent before consuming, retain received values encrypted until the local destination is committed, and reconcile a completed write whose receipt failed. Exercise ambiguous responses and post-write persistence failure; never make recovery fetch another copy automatically.

## DG-087

Provider errors can echo request inputs. Scrub exact secret and environment-variable values before persistence or output; pattern-based redaction alone is not sufficient.

## DG-088

Provider delivery diagnostics must keep connection-selection context separate from message provenance. Shared-account credentials do not prove environment attribution. Bound reads before parsing, exclude email contents and recipient addresses from results, apply secret-pattern checks to diagnostic IDs, and reject evidence contradicting the requested filters. Preserve bounded value-free validation stages and field paths so malformed evidence can be diagnosed without exposing rejected values. A missing or expired log record does not prove that no send was attempted.

## DG-089

Redacting a failed provider observation must preserve a closed, locally classified failure category and observation stage through orchestration receipts and their final alert consumer. Never forward raw provider errors or infer mutation outcomes from a failed read. Worker diagnostics are failure detail, never authority for task completion, cleanup or mutation counts. Exercise the producer and emitted consumer together, including ambiguous writes and cleanup failures, through the real serialized transport where applicable.

## DG-093

Generated dotenv placeholders must be commented, idempotent, value-free, and receipt-bearing: never overwrite an existing value, never write before proving each exact private env path is untracked and repository-ignored, never make an ignored template trackable until every assignment is proven empty, reject symlinks and special files, remove group/world access without adding owner permissions, treat blanks as missing, and never copy provider credentials into runtime or environment-specific deploy files. A plan reads existing private, Git-ignored default files and combines eligible base and environment-specific values in memory. After editing an input file, run `hv_plan` and review the new plan before applying. Setup writes protect those files. If an existing default file allows group or other access, explain how to restrict it before loading it. Explicitly selected arbitrary files remain owner-controlled. Refresh Hypervibe-owned guidance when its source contract changes, while leaving owner comments and values intact. Write these fill-in slots only for environments that read their values from local files (Railway). Google Cloud, AWS and Azure environments collect outside keys on the local page and keep them in the cloud's secret store, so they get no slots and no empty `.env.<environment>` file; a value already saved in such a file stays and is still offered on the page. When a key leaves the setup, remove its empty slot and the Hypervibe comment above it from the private files and the template; a line that holds a value, a slot under the owner's own comment and a connection key's slot stay. Keys for Hypervibe's own connections that a local page takes (the SendGrid management key, the Railway token, the GitHub package key and the Cloudflare API token) get no slot: `hv_connections action="connect"` opens the page, checks the key with the provider and stores it encrypted, so it never sits in the app's files. A slot is still written for such a key only when the same connection also needs a value the page cannot take (a Cloudflare account ID or registrar token), because one file reference then reads them together. When Hypervibe next prepares `.env`, remove the empty slot an earlier version wrote for these keys, under either Hypervibe comment form; never touch a line that holds a value or sits under the owner's own comment. A key already kept in a private file keeps working through its `credentialsRef`. Test the composed scaffold-then-load path so a generated empty slot cannot mask a selected base value.

When an environment leaves the spec, including after cloud teardown, remove its private file only if it is empty or contains only empty slots and their generated guidance. Keep local values, owner notes and unfamiliar lines. Tell the owner which file needs attention if it was kept or cleanup could not be verified. Never include comment contents or values in that report.

## DG-094

Provider-declared local credential inputs must have one opinionated env slot per credential role, and every such slot must be classified as control-plane-only by the deploy-env boundary. Keep compatibility aliases out of generated placeholder lists. A role Hypervibe takes on its local page keeps its declared name, so a value already in a file stays control-plane-only, but gets no generated slot (DG-093).

## DG-101

Provider setup connections are never implicit application runtime secrets. Model runtime credentials under their own secret owner, and preserve existing values when transferring historical ownership. Enabling an integration is not proof that its management credential identifies the application's account; require private runtime input or matching observed hashes for that claim. Cover planning, apply, retirement, and readiness together.

## DG-115

Do not require users to install provider CLIs, OpenTofu, Terraform or Docker for
cloud deployment. Hypervibe may provision its own pinned, integrity-verified,
private OpenTofu runtime and provider plugins; these execute inside the shared
spec/plan/apply, state, approval and audit boundaries. They are not an arbitrary
`PATH` executable or a bypass of a blocked plan. Retain supported SDK/browser
authentication, bootstrap and operational clients with verified scoped connections.
The current npm installation still requires Node.js/npm; keep unproven packaged
installation claims explicit.

The DG-034 operator-managed Railway private SSH exception is not a runtime dependency or automatic fallback. Private-only database automation remains unsupported without a verified connection; it must not create a public TCP proxy to proceed. Preserve exact-identity cleanup of access recorded by earlier operations.

## Managed runtime secrets

Generated application secrets keep a stable value for their accepted generator
and generation, with project, environment and key separation. Freeze the value
in the encrypted plan and send it only to declared consumers; never scaffold it
into dotenv files. A changed root key must block and require recovery of the
original key, not silently rotate accepted values. Replacements require exact
confirmation, and acceptance is durable only after the required consumer checks.

An immutable secret cannot be replaced by confirmation alone. Its first write
requires the target and every declared conflicting key to be confirmed absent;
a partial write may be repaired only with the same accepted value. Changed
policy, conflicting values or unknown observations block. Retirement of a legacy
encryption key requires an explicit rewrap workflow, not ordinary env deletion.

Delegated secrets remain separate from ordinary env values and provider
connections. Resolve explicit private references into the reviewed encrypted
plan; preserve accepted values and report drift until new input is supplied.
Missing required input blocks apply before provider effects. Store acceptance
hashes and provenance locally, never in repository exports; a fresh installation
cannot treat a repository hash as authority to accept or replace a secret.
Declarative `principal` attribution does not grant provider roles or establish an
authenticated ACL. Repository review and actual provider authorization remain
separate boundaries.

A secret declaration may name the `services` that receive it; without the list
every service of each targeted environment does. Honor the list exactly or
refuse the spec: a hosting path that cannot limit a secret must reject it in
validation and planning, never accept it and inject the secret everywhere. The
release command holds only what the service it borrows from holds. The list is
an access boundary, not only an injection rule: a service it does not name must
not be able to read the secret from the cloud's secret store with its runtime
identity, directly or through a permission that identity holds (starting
another task, passing a role, a project-wide grant). A shape whose boundary
cannot be enforced is refused, and a boundary that is declared but not yet in
force blocks further plans and is reported as not enforced. Google Cloud, AWS
and Azure implement it
([engine notes](../opentofu-engine.md#limiting-a-secret-to-named-services));
Railway refuses it. Deployment and CI identities and account administrators
remain able to read every secret.

One exception to DG-083 is deliberate: the owner may copy a secret Hypervibe
generated for their own app, for example to give another app access to it.
`hv_secrets action="reveal"` opens a page on this computer (127.0.0.1) and the
value reaches the browser only after a click on that page. It is never in the
page's HTML, the command result, a log or chat, and an agent that asked for the
page cannot read it. Only secrets declared with `ownership: "hypervibe"` for
that environment qualify; a key an outside service issued is read from that
service. Do not widen this to other secrets, to command output or to injecting
values into commands an agent runs.

To reuse one outside key across Google Cloud environments of the same app,
use `hv_secrets action="copy" project="<app>" fromEnv="<source>" env="<destination>" key="<name>"`.
The owner reviews both locations, the source version and destination services
on the private local page. Hypervibe reads the value only after confirmation
and sends it directly to the destination secret store. A new environment
must already have an empty container with its service access enforced.
Both environments must declare the same delegated key. Generated keys,
database logins, missing ownership evidence and replacements are excluded.
The copy is independent. Sharing a provider key allows both environments
to use the same outside account until the owner rotates or revokes it.
Run a fresh infrastructure review to attach the saved version.

[Scoped secret updates](../scoped-secret-updates.md) define the existing
secret-only review and rollout contract. [Owner requests](../cloud-credential-requests.md)
and [one-time import](../cloud-secret-import.md) have separate invitation, import
and apply authority.

## Local credential sources

Project context selects the command's repository; it does not widen a connection's
durable scope. Keep control-plane inputs out of runtime dotenv projection and
preserve the [reserved runtime namespace](../reserved-runtime-env.md).

A Stripe key scoped to the selected payment connection identifies its own live
or sandbox mode. If the connection is shared or supplies both keys, read
`payments.stripe.mode` or the mode recorded with the environment's existing
catalog and webhook bindings. A conflicting selection stops planning and apply.
Old shared connections without a recorded mode need that setting before the
next payment change. Treat a declared hosted environment named `local` like
other environments when checking secret and ordinary variable coverage.

The existing Stripe Projects credential source is read-only. It may inspect the
active environment's redacted metadata and select declared keys from an existing,
owner-only regular file inside the linked repository. Ambiguous configurations,
symlinks, wrong environments and unknown output block. It must not pull, refresh,
switch environments, mutate services or rotate credentials; the operator performs
those actions explicitly and then renews the verified Hypervibe connection.


## Personal cloud accounts

Use [project sign-in](../../skills/hypervibe/references/onboarding-and-connections.md#two-google-accounts-on-one-computer)
to choose an operator for Google Cloud, AWS or Azure. Store only the encrypted
provider identity and account label for that project on this computer. Keep it out of the
spec, repository bindings, plans and CI. Two teammates can choose different
logins for the same infrastructure. This is account selection for trusted
users, not isolation between processes that can read each other's files.

For a Google Cloud handoff, `hv_connections view="google-project-access"`
requires the project and environment. It uses the selected person's sign-in,
verifies their Google ID and the active project, then asks Google for the
[effective permissions](https://docs.cloud.google.com/resource-manager/reference/rest/v3/projects/testIamPermissions)
to read and change that project's IAM policy. A permission report describes
that account at the time of the check. It cannot authorize a later change,
prove a billing role, or establish that anyone else has access. The existing
`sign-ins` view stays local.

For a DNS move, `hv_connections view="google-dns-zone"` accepts only project,
environment and the exact zone domain in `scope`. It uses the selected Google
operator and the environment's Google project to check Cloud DNS before
delegation. Only a complete, empty Google response means `absent` in that
project. A disabled API, private zone, multiple matches or uncertain access
blocks selection. Public nameservers are compared without credentials.
This view grants no authority to manage records and saves no connection.

If Google confirms the API is disabled on a project Hypervibe created,
`hv_connections provider="gcp-dns" action="prepare"` with project and
environment reviews only Cloud DNS enablement. The existing project setup
engine requires browser approval on the saved plan and the same operator,
environment and Google project. An already enabled API needs no change.
Recheck the zone after Google confirms enablement. This creates no zones,
manages no records and grants no permissions.

For an existing public zone created by Hypervibe, add its exact declared
`googleDnsZone` as `scope` to that prepare request to review record access
separately. The original deployment account can read that zone and manage
its records after browser approval. The custom role is bound only on the zone.
The saved project, numeric zone ID, operator and environment must still match
at apply. Use the returned continuation, then check the DNS plan again.

Every cloud sign-in (Google Cloud, AWS and Azure) lands on Hypervibe's own local
project context page first—showing the requesting agent, project, repository and
expected account—before redirecting to the cloud's sign-in screen. Coding agents
over MCP receive the clickable link immediately in chat instead of auto-opening a
browser tab (so parallel chats never steal focus or leave mystery login screens);
the desktop companion app and interactive local CLI sessions still open the browser
directly. Over SSH or headless shells, Hypervibe never attempts to launch a remote
browser and includes a port-forwarding hint beside loopback links.

Only an explicit login action can replace a choice. A cancelled sign-in or
a late callback from a superseded choice must leave the newer choice alone.
Separate pending pages and live sessions by project. Verify the returning
identity before using it or presenting a setup review.

A sign-in for a project's chosen account is saved once per cloud account in
the local encrypted database (`cloud_sign_ins`), shared by every Hypervibe
process on the computer, for Google Cloud, AWS and Azure
([open gaps](https://github.com/davejohnson/hypervibe/issues/1348)). AWS
renews only for the length of its console session, 12 hours unless the
account's administrator changed it, then asks for a new sign-in. Any
other sign-in stays in memory. A saved record is `active` or `needs_person`;
`hv_connections action="logout"` deletes it, and every process drops its
in-memory copy at its next use. Choosing an account deletes saved sign-ins
that no project points at any more. Renew quietly, including from a
read-only command. One renewal reaches the cloud at a time, because a renewal
credential may work only once (AWS): a caller claims the record for at most
30 seconds and others wait for its answer. Write the answer only if the
record is unchanged since the claim, so a sign-out or a newer browser
sign-in stands. Only the
cloud refusing renewal moves a record to `needs_person`; an unreachable cloud
changes nothing. Saved sign-ins never enter the spec, plans, results, logs,
backups of app data or the credentials shared with hosted Hypervibe. Coding
agents over MCP return a sign-in link in chat when a command needs personal
access; the desktop companion app and interactive local CLI may open a browser.
Reading the account list, decorating a result or checking a transfer must
never open or request one. Sign-in grants no permission, creates no deployment key and
cannot replay an approval. Start a fresh preview after changing accounts.

A project choice takes precedence for personal access. Existing saved
deployment connections, including explicitly configured SDK credential
chains, keep their own sources. Keep checking the target, ownership and
authority using the actual deployment identity. Without a choice, existing
credentials still work. If an explicit Google user file expires, only renew
in the browser when the file names the account and Google verifies that
email. Otherwise offer explicit login. Never replace the file or fall back
to a different account. Keep both spellings of `GOOGLE_APPLICATION_CREDENTIALS`
and `CLOUDSDK_CONFIG` out of app environment imports.

Google browser login uses the desktop registration when available. On a
build without one, project sign-in can use an already installed Google Cloud
CLI for [browser authentication](https://docs.cloud.google.com/sdk/gcloud/reference/auth/application-default/login)
in a fresh private [configuration directory](https://docs.cloud.google.com/sdk/docs/configurations).
In a local coding-agent chat, return the usual project link first. Only a
same-origin form submission on that page may start the installed CLI's
browser login. Over SSH this path is unavailable without the desktop registration.
Non-interactive agent shells must use the chat link. A teammate on another
computer needs their own link from Hypervibe running there.
Signing out in the same process cancels both renewal and account selection
for the project on Google Cloud, AWS and Azure.
Delete the temporary credentials file on completion or failure. When the
sign-in is for a project's chosen account, its renewal credential is kept
only as the encrypted saved sign-in described above. Never change
the user's Google defaults, use the CLI for cloud operations or return
its output to the agent.

## Release configuration for Google browser sign-in

The release owner registers a **Desktop app** in Hypervibe’s Google Auth Platform project. Configure its consent audience for the intended users and complete any verification Google requires for the cloud-platform, openid and email scopes. Download the desktop client JSON and save it as the repository Actions secret `HYPERVIBE_GOOGLE_DESKTOP_REGISTRATION`. [Google Auth Platform clients](https://console.cloud.google.com/auth/clients) · [Repository Actions secrets](https://github.com/davejohnson/hypervibe/settings/secrets/actions)

The next configured npm package and macOS installer include the public desktop client ID and its installed-app client secret when present. Google treats installed desktop clients as public. Each administrator still signs in and consents in their own browser. An unset release secret leaves browser sign-in unconfigured and keeps existing Google credentials usable. For local development the existing `HYPERVIBE_GOOGLE_OAUTH_CLIENT_ID` and optional `HYPERVIBE_GOOGLE_OAUTH_CLIENT_SECRET` override the packaged client. [Google’s desktop OAuth guide](https://developers.google.com/identity/protocols/oauth2/native-app)

## GitHub browser sign-in

`hv_connections provider="github" action="connect"` signs in through Hypervibe's GitHub App
([hypervibe-auth](https://github.com/apps/hypervibe-auth)) with GitHub's device flow. The person enters a short code
on github.com and chooses which repositories the app may use; nothing is created or pasted. Hypervibe holds no app
secret.

- A code waiting for approval is kept encrypted in the data directory (`github-sign-in.pending`), so a second CLI
  run continues the same sign-in at GitHub's pace. It is removed on approval, decline or expiry.
- One sign-in per computer, saved as the unscoped GitHub connection, so every project uses it. A pasted key saved
  for one repository still takes precedence for that repository until it is removed.
- GitHub's access lasts eight hours. Hypervibe renews it before a command when under an hour is left. Each renewal
  token works once, so only the holder of the renewal lock (`github-renewal.lock` in the data directory) calls
  GitHub. Its answer is always saved onto the sign-in it renewed, keeping anything another write added to that row
  meanwhile (a package key); a different sign-in or pasted key that replaced it is left alone.
- A renewal GitHub rejects marks the connection failed, and the next `connect` starts a new sign-in. An unreachable
  GitHub leaves the saved access unchanged. A process that dies between GitHub's answer and the save loses the
  renewal token; the person signs in again.
- A repository the person has not included answers as absent. `connect` reports that as "choose repositories" with
  the app's install link, and keeps "could not check" separate.
- The sign-in cannot read GitHub Packages; GitHub accepts only classic keys there. One pasted `read:packages` key
  (`packageReadToken`) therefore remains, and only for a host that pulls the app's private image from GitHub
  (`requiresGitHubPackagePull`, today Railway). It is saved on the verified GitHub connection Hypervibe uses for the
  repository: the sign-in (no scope), or a key saved earlier for that repository or its owner. The key on the sign-in
  is shared by every Railway app on this computer; replacing it changes what all of them use on their next apply.
  Renewals keep it. A new sign-in keeps it only for the same account, judged by GitHub's number for the account
  (a name can be renamed and claimed by someone else); a sign-in saved before that number was recorded does not
  carry it over.
- Setup guidance for GitHub is the sign-in. It contains no key-creation link, and asks for the package key only when
  the selected project has a matching image deployment. The Mac app's **Sign in with GitHub** button shows the
  device code and checks access to the selected checkout after GitHub approves it. Keys pasted before the sign-in existed keep working; nothing tells a person
  to create another.
- Saved GitHub access never leaves Hypervibe. A deploy passes the repository address and revision only, never the
  access itself, which GitHub cancels at each renewal.

When GitHub rejects a saved access token with HTTP 401 and `Bad credentials`
during an ordinary API request, the matching connection shows failed verification.
Replace the failed token in Connections. Hypervibe checks that the same credential
is still saved before recording the failure. Browser sign-ins use the renewal flow
above. [GitHub REST authentication](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api#failed-login-limit)

Verified live on 2026-12-02 with `hypervibe-auth`: sign-in, renewal without a secret, an included repository,
reading workflows, secret names and the billing usage report, and that GitHub rejects the previous access straight
after a renewal. Not yet verified: writes, organization-owned repositories, and adding the package key to a
signed-in connection against live GitHub (covered by local tests only).
Tracking: [#991](https://github.com/davejohnson/hypervibe/issues/991).

## Credential roles during setup

GitHub repository access comes from the [browser sign-in](#github-browser-sign-in). The package key above is the only GitHub value a person supplies. They paste it on the local page that `hv_connections provider="github" action="connect" role="packageReadToken"` opens; `HYPERVIBE_GITHUB_PACKAGES_TOKEN` is the name Hypervibe suggests for the key on GitHub and for an existing file reference. GitHub itself issues the per-job `GITHUB_TOKEN`.

For SendGrid, paste the management key on the local page that `hv_connections provider="sendgrid" action="connect"` opens (Railway's token works the same way with `provider="railway"`), and use a separate `SENDGRID_API_KEY` runtime secret with `mail.send`. `HYPERVIBE_SENDGRID_API_KEY` remains the name for a management key already kept in a private file. Environments and repository secrets with the same destination name are separate consumers. Record the scope when reviewing their inventory. [GitHub package authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) and [SendGrid key permissions](https://www.twilio.com/docs/sendgrid/ui/account-and-settings/api-keys).

## Package tokens in managed builds

Outside `NODE_AUTH_TOKEN` and `NPM_TOKEN` secrets are build credentials, excluded
from web, worker, cron and release-task runtime settings. AWS and Azure choose the first declared
populated key; absent optional keys do not block public builds, while unknown
observations and required missing keys stop them. GCP uses Secret Manager build
references, AWS uses CodeBuild Parameter Store references, and Azure uses a managed
ACR task identity with an exact Key Vault secret reference and file mount. All
expose the BuildKit secret id `npm_token`; the running app does not receive it.
New build identities and grants remain part of reviewed engine plans. Offline provider and generated-program checks are not
live private-package build evidence.
