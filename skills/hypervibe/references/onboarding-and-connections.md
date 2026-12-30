# Onboarding and connections

## Prepare the application

Infer the application's name, runtime, build, start command, and required
datastores from the repository and its existing configuration. Reuse explicit
desired state and verified connections only when their resource scope belongs
to this application. A connection to another application's cloud project does
not authorize reuse; a Hypervibe environment is not a cloud project.

For a new web application with no environment policy, prepare production and
isolated staging together. Use simple logical names such as `web` and
`documents`; let Hypervibe's naming policy produce required physical names.
Keep staging data, secrets, and resource identities separate from production.
Choose supported economical capacity and add only services the application
needs. Preserve existing names and durable bindings. Explain differences in
workloads, integrations, storage, and capacity before treating staging as
evidence about production.

Prefer HTTPS, private datastores, least-privilege workload identities, generated
application secrets, and managed CI releases where supported. Initial owner or
contact values may come from repository git identity when the application
declares those settings; persist reviewed non-secret intent without treating
git identity as ownership proof. Preserve an existing owner's choices.

Code safeguards may protect against accidental overwrites and run automated
checks. Mandatory approval by another person is opt-in: enable it only when
the user explicitly requests it and explain that it prevents merging without
another person's approval. Preserve existing owner-chosen review policies.

Report backup coverage for persistent databases, retained service mounts, and
object buckets separately from deployment readiness. Ordinary deployment does
not require backup setup or a new archive bucket. When backup setup is requested,
use the separate `hv_plan scope="backups"` workflow. A chosen destination or its
derived proposal requires the exact billable-action confirmation. Omitted backup
intent means unmanaged; it does not mean existing provider snapshots are disabled. Preserve
stronger existing protection and explicit exclusions; exclusion does not authorize
deleting provider protection. Report policy configuration, available recovery
points, and tested restores separately. Unsupported or unknown coverage remains
explicit.

Use `hv_spec` and `hv_plan` to discover current prerequisites. A missing
capability is a Hypervibe product gap, not an instruction to construct resources
manually in a dashboard. A prerequisite failure is not necessarily a missing
credential; follow the result's actual category.

## Connect only the required access

Call `hv_connections` with `project` and `view="requirements"` to see which
connections the spec needs. Add `environment` to check one environment. The CLI
equivalent is `hypervibe connections --project <project> --view requirements`.
The default view lists saved connections and the provider catalog. Use the
current plan's `connectionSetup` guidance. Existing unverified access needs verification;
failed or unknown access does not prove a resource is absent. Do not replace a
connection or restart setup merely because a credential expires locally.

When Hypervibe returns `connectionSetup.agentSetup`, execute only that exact
unconfirmed preview. It may prepare account/project creation or a deployment
identity. Present the concrete proposed resource scope, permission grants,
billing choice, and cost implications before obtaining the required approval.
Only the confirmed continuation may perform the corresponding changes.

Use the selected provider's declared bootstrap when available. Hypervibe owns
its generated project and credential creation. Preserve the preview's exact
project/account and repository scope. Do not assume a provider supports a
bootstrap or local setup action merely because another provider does.

New Google projects use the app name as their display name, adapted to Google's
naming rules. Existing projects keep their display name. To rename a project
created by bootstrap, use the computer with its saved setup state. Preview
`hv_connections` with `action="bootstrap"`, `provider="cloudrun"`,
`adminAuth="default"`, the Hypervibe project, its exact `gcpProjectId` and
`gcpProjectDisplayName`. Select the environment if it declares a dedicated
Google project. The CLI flag is `--gcp-project-display-name`. Review the
display name and approve its exact plan. The rename keeps the current payer,
Google project ID and connections.
For older projects without Hypervibe's creation labels, keep the original
setup state after a rename. Another computer uses the old name and setup
identities as its fallback evidence for removing those projects.

If Google created the project but billing setup failed, preview bootstrap again
with the same project, region and selected billing account. When Hypervibe
returns `projectRecovery`, explain which existing project the local repair
will retain. After approval, use its exact `retryCall` to repair the local
record and obtain a fresh plan. Review the plan and its billing changes
separately. When the preview includes `waitForApproval`, share its review
link and call `hv_review_wait` with those fields. Follow its instruction to
continue or stop waiting. On approval, repeat the original bootstrap call with its
`gcpSetupPlanId`, omitting `confirm` and `recoverProjectState`. Otherwise
follow the preview’s own instructions for the exact saved setup plan.

If the current tool schema and result explicitly offer a local authentication
recipe, follow its bounded continuation. Reuse valid login, verify the shell
shares the credential reader's machine and user context, and preserve existing
profiles. Use the vendor's documented installation and browser login methods;
the user handles consent, MFA and account/payment choices. Guidance is not a
receipt that installation or login happened. Never export temporary sessions
into CI/runtime or replay an earlier infrastructure confirmation after login.
Unknown credential-chain errors do not establish missing authentication.

### Provider connection recipes

- **GitHub:** `hv_connections provider="github" action="connect"` signs in through
  the browser with a short code so the person chooses repositories (no personal
  token needed); call it again to wait for approval. Only when `connectionSetup`
  requests a separate `read:packages` key for Railway to pull a private image,
  share the prefilled link and run
  `hv_connections provider="github" action="connect" role="packageReadToken"`.
- **SendGrid, Railway, Cloudflare:** `hv_connections` with
  `action="connect"` (once `@hypervibe/plugin-sendgrid` is installed for
  SendGrid, and with `scope="<domain>"` once `@hypervibe/plugin-cloudflare` is
  installed for Cloudflare) opens a local page
  that links to the provider's key page, validates the pasted credentials, and
  stores them encrypted. Share the link and call again once saved; do not ask
  the user to paste keys into `.env` (existing private files still work via
  `credentialsRef`).
- **Optional plugins:** Extra non-core integrations (such as
  `@hypervibe/plugin-cloudflare` for Cloudflare DNS/Registrar/Turnstile/Workers,
  `@hypervibe/plugin-sendgrid` for SendGrid transactional email and Email Logs,
  `@hypervibe/plugin-stripe` for Stripe catalog/webhook reconciliation and
  Stripe Projects secret references,
  `@hypervibe/plugin-appstoreconnect` for iOS/App Store Connect,
  `@hypervibe/plugin-gcp-gpu` for Cloud Run GPUs, and
  `@hypervibe/plugin-testmail` for temporary test inboxes) are installed via
  `hypervibe plugin add <package-or-path>` and automatically register their own
  providers, secret managers, transports, commands, `hv_logs` sources, and
  guidance when loaded.
  Core GCP (including Cloud DNS), AWS (including Route 53), and Azure (including
  Azure DNS) deployments need zero plugins.
- **AWS:** `hv_connections provider="aws" action="connect"` opens an AWS sign-in
  where the person approves the listed changes (Hypervibe selects account and
  region; do not ask). If AWS shows `400 Bad Request`, the browser has an expired
  AWS session—tell the person to click "Sign out of AWS" and sign in again. When
  setup asks for approval in chat, show the account, proposed access, and cost,
  then pass the returned `setupPreviewId` and `awsAccountId`.
- **Azure:** `hv_connections provider="azure" action="connect"` opens a Microsoft
  sign-in (labeled "Microsoft Azure CLI"; nothing to install). Ask which
  subscription pays only when multiple exist (`needs_subscription` ->
  `azureSubscriptionId`). When setup asks for approval in chat, pass the
  returned `setupPreviewId`, `azureSubscriptionId`, and `azureApproved=true`.
- **AWS/Azure launch qualification:** `hv_launch` runs end to end on AWS and
  Azure (including CI workflows via `hv_ci_status`), but new AWS/Azure paths
  still need live qualification; do not claim a live deployment succeeded until
  the run and `hv_health` confirm that environment.

## Two Google accounts on one computer

When the person wants to use a different account for an app, run
`hv_connections action="login" project="shop" provider="cloudrun"` for that
app. Share the returned sign-in link in chat—it opens Hypervibe's project
context page first so the person can confirm the project and choose their
Google account, then call the command again once they finish. The other app
can keep using its usual account.
For AWS use `provider="aws"`. For Microsoft use `provider="azure"`.

Each teammate makes their own choice on their computer. Sign-in grants
no access to infrastructure. Check the target and deployment identity in
the preview. The machine account list shows system defaults. A plan shows
the project's personal login when available.

For a Google Cloud handoff, have the incoming administrator check each
environment on their own computer before removing anyone's access. Run
`hv_connections view="google-project-access" project="shop" environment="production"`.
Confirm the returned account and Google project are the intended ones.
Only `can_manage_access` confirms both permissions to read and change the
project access policy. Keep existing access if the check is incomplete or
permissions are missing. This check grants nothing and leaves billing alone.

Hypervibe remembers the choice locally. When work needs the person and the
session has expired or renewal was refused, it returns a sign-in link naming
the project and expected account in chat (never stealing focus from another
chat). A different login is refused. To switch, repeat the login action and
get a new preview. Never retry an earlier confirmation after switching accounts.
Do not run login as a routine preflight.

If an older client lacks this action, leave the existing account alone.
Use a client with project sign-in or keep using the operator's existing
separate credential files. When an explicit Google credential file does
not identify its user, use the login action for the intended project.
Keep credentials and local paths out of chat and the repository.

## Private Google Cloud browser access

For an existing private Cloud Run web service in a Google organization, use
[Identity-Aware Proxy](https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run)
when the user wants to open its existing address in a browser. Use the original
Hypervibe project setup and the selected Google login for this app. The login
must belong to the organization. This workflow manages one direct user grant
per service. Other Google permissions can still apply.

Keep the same project, environment and service on each call. Check that the
service is already private, has a named Google project and has no load balancer.
Check for callers using service tokens first. Google sign-in can interrupt them.

1. Preview `hv_connections` with `provider="cloudrun"`, `action="prepare"` and
   `iapAccess="prepare"`. This enables the IAP API and its Google service
   identity. It gives nobody browser access. Use the returned review link and
   continue with its approved `gcpSetupPlanId`. Omit `confirm`.
2. Keep `public: false` and set `gcpIap: true` on that web service through
   `hv_spec`. Review and apply the environment plan. Google can now forward
   authenticated requests to that service. The app's login stays in place.
3. Repeat step 1 with `iapAccess="grant"`. Confirm the account and service on
   the new review. Open the original address in a browser and have the person
   sign in. Check app access and logged-out denial separately. A health check
   alone cannot verify browser access.
4. To undo the grant, repeat step 1 with `iapAccess="revoke"` using the same
   account. Verify removal before removing `gcpIap` and applying the private
   service plan, or before teardown. The shared API stays enabled.

If Google cannot verify the service identity or account, stop and recheck the
original project and login. Never make the service public to work around a
failed sign-in. Provider configuration has been validated locally. Live access
still needs verification.

### Desktop sign-in and worker checks on the same private site

Use this only when the app already checks its own users or device pairing.
Start with a dedicated Google Desktop OAuth client in the site's project.
Only its public ID belongs in Hypervibe. Keep the downloaded file on the
tester’s workstation. Confirm the project and client type with its owner.

1. On the private web service, set `gcpIapClients` with `clientId` and the
   logical `worker` service name. Check `healthCheckPath` serves only a health
   response. Every workload sharing the worker's runtime account will gain
   access to that path. Google still checks the user's permission to enter.
2. Use the same project, environment, service and command as the browser
   review with `iapAccess="grant-clients"`. Check the client, account and path
   together. Use only that review's approved `gcpSetupPlanId`. This step
   does not deploy the app or start the worker.
3. Verify Google access and denial, app pairing and the health probe separately.
   If only one change succeeds, inspect Google's current state and preview the
   remaining change. Stop on different client settings or a changed worker.
4. To undo, keep the original configuration and use `iapAccess="revoke-clients"`
   before changing the worker, client or path. Verify both removals. Human
   browser access is managed separately.

## Externally issued credentials

Use the exact credential kind, role, scope, required permissions, setup links,
and credential reference returned by Hypervibe. Distinguish repository-management
credentials from package-pull credentials and control-plane access from runtime
secrets. Request optional capabilities only for the corresponding task.

### Checking a key form

When a new key is necessary, read `setupDocsUrl` from `connectionSetup` or
the matching `keySetup` entry once per key type in this task. If a field or
link fails, check again. If the guide moved or is missing, look up official
docs using only the provider and key type. Never send a project name, scope,
personalized link or secret to a search or fetch tool. Read only public docs.

Give the person one clickable form and the choices left to make. Keep
`recommendedSetupUrl` intact unless the provider documents an updated HTTPS
form or better prefill for this exact credential. Encode known non-secret
values and preserve the requested role, permissions and resource scope. No
other link changes, including sign-in, approval, review and private entry.
If offline, use the suggestion and be clear about unverified fields. Never
resend a broken form. Give verified manual steps or say what is missing.

The user handles all credential forms privately. Never operate them with
browser tools, even if you intend to stop before a key appears. A private
Hypervibe page may give the user a place to paste the key. Share that link
separately from the provider's creation link.

When the returned `credentialExample` uses `action="connect"`, run it: Hypervibe
starts a local page where the person signs in or pastes the key and stores it
encrypted. Nothing is saved in the app's `.env` and nothing goes through chat.
Share the returned link in chat and call again when they finish. This covers GitHub,
AWS, Azure, Cloudflare, SendGrid, Railway and the GitHub package key.

Otherwise explain where the user should save the credential privately and use the returned
`credentialExample` with its real local path. Prefer `credentialsRef` or the
declared mapping to local environment variables, a private dotenv/JSON file, or
a verified secret manager. Never ask for a token pasted into chat. Once the
reference is available, call `hv_connections` yourself. Presence of a value
does not establish credential validity or authorization.

If the current user does not control the missing access, offer a value-free
handoff naming the provider, application/environment scope, and blocked task.
Do not assume they should be invited to the provider or granted wider access.

## Keyless OpenAI, Anthropic, and Gemini (Vertex AI) access

- **OpenAI & Anthropic (GitHub Actions, Cloud Run, AWS ECS, Azure Container Apps):**
  offer **keyless Workload Identity Federation (OIDC)** before asking for a static
  API key (Railway has no workload identity and still uses static secrets).
- **Gemini on Google Cloud Run (Vertex AI):** no external OIDC setup is needed.
  Declare `secrets.GEMINI_API_KEY` with `ownership: "federated"`,
  `provider: "gemini"`, and `federation: { location: "global" }` (or a region
  like `"us-central1"`). Hypervibe enables `aiplatform.googleapis.com` and grants
  `roles/aiplatform.user` to the Cloud Run runtime identity during `hv_launch`
  (or `hv_connections provider="cloudrun" action="prepare" vertexAiAccess="user"`),
  injects `GOOGLE_GENAI_USE_VERTEXAI=true`, `GOOGLE_CLOUD_PROJECT`, and
  `GOOGLE_CLOUD_LOCATION`, and blocks conflicting static `GEMINI_API_KEY` or
  `GOOGLE_API_KEY` secrets. (AWS, Azure, Railway, and GitHub Actions use static
  delegated keys for Gemini.)

For OpenAI and Anthropic OIDC:

0. **One-click automatic setup (GitHub Actions and Google Cloud Run):**
   - Start with `hv_connections action="describe"` for the provider and project. For Cloud Run, include the environment. When several services share the app, choose one with its own deployed Google service account and pass `service="<name>"` on both describe and connect. Keep the same project, environment, service and optional provider scope on follow-up calls.
   - A named service needs the verified Google setup described under [API key and webhook services](#api-key-and-webhook-services). If the environment still grants each secret to a shared runtime account, review the removal of those grants separately before limiting a credential. Verify continued access to required secrets before removing anything.
   - Confirm the Google email and numeric subject on the private page. The provider change does not deploy the app. Review the returned `services` list, any existing trust rules and static credentials before planning the switch. A previous email-only rule remains effective until the owner removes it.
   - Run `hv_connections provider="openai" action="connect" project="<name>"`
     (pass `environment="<env>"` for a bootstrapped Cloud Run environment) to
     open a one-time local `127.0.0.1` page that takes a temporary OpenAI
     Organization Admin key in memory (never saved to disk), creates the OIDC
     provider, keyless project service account (immediately deleting its initial
     static API key), and federation rule, and returns the exact non-secret
     `specPatch` ready for `hv_spec`.
   - Run `hv_connections provider="anthropic" action="connect" project="<name>"`
     for the same automatic setup on Anthropic using a short-lived `org:admin`
     OAuth token (`ant auth login --profile admin --admin && ant auth print-credentials --profile admin --access-token`; Anthropic rejects Admin API keys on federation endpoints), or fall back to the Console wizard below.

1. Or, for manual setup (including AWS and Azure), give the user the direct vendor setup page and the exact issuer, audience,
   and identity claims returned by the plan:
   - OpenAI: `https://platform.openai.com/settings/organization/security/workload-identity-provider`
   - Anthropic: `https://platform.claude.com/keys/workload-identity`
   - **GitHub Actions:** issuer `https://token.actions.githubusercontent.com`,
     trust `repository` (and branch or environment).
   - **Google Cloud (Cloud Run):** issuer `https://accounts.google.com`, trust
     the runtime service account `email` and numeric `sub` (`uniqueId`).
   - **AWS (ECS):** enable account-level IAM Outbound web identity federation
     (`https://<uuid>.tokens.sts.global.api.aws`) and trust the ECS task role
     ARN in `sub`. Hypervibe automatically grants `sts:GetWebIdentityToken` on
     the task role for the declared audience.
   - **Azure (Container Apps):** issuer
     `https://login.microsoftonline.com/<tenant-id>/v2.0`, register one Entra
     app registration + service principal for the audience (`api://<app-id>` for
     OpenAI or `<app-id>` for Anthropic), and trust the managed identity's
     `oid`/`sub` and `tid`. Container Apps uses `IDENTITY_ENDPOINT` +
     `IDENTITY_HEADER`, and Hypervibe sets `AZURE_CLIENT_ID` automatically.
2. Collect back only the **non-secret** identifiers the vendor returns (never an
   `sk-...` API key):
   - OpenAI: `identityProviderId`, `serviceAccountId`, and `audience`.
   - Anthropic: `federationRuleId` (`fdrl_...`), `organizationId`, optional
     `serviceAccountId` (`svac_...`), optional `workspaceId` (`wrkspc_...`,
     required when the rule covers multiple workspaces), and `audience`
     (required on Azure; defaults to `https://api.anthropic.com` on GitHub Actions, GCP, and AWS).
3. Record them in `hv_spec` under `secrets.OPENAI_API_KEY` or
   `secrets.ANTHROPIC_API_KEY` with `ownership: "federated"`, `provider: "openai"`
   or `"anthropic"`, and `githubActions` and/or cloud `environments` (with
   optional `services` scoping). Hypervibe injects them as non-secret runtime
   environment variables or GitHub Actions variables, adds `id-token: write` to
   generated workflows, and blocks or schedules confirmed removal of any
   conflicting static secret (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
   `ANTHROPIC_AUTH_TOKEN`) because static Anthropic keys override federation.
4. For a cloud workload, confirm the app can use the identity. Keep the same
   credential name and review one infrastructure plan covering the switch and
   removal of the matching managed key. Verify the environment, other services
   using that key, restart risk and deletion before applying. If ownership is
   unclear or another key conflicts, identify it before proceeding. A fresh
   migration skips conflicting static credentials. Removing the cloud copy
   does not revoke the original key at the AI provider.
5. Confirm GitHub Actions federation by running the generated
   `Hypervibe: Verify AI OIDC federation` manual workflow (`workflow_dispatch`).
   For Anthropic, remove the wizard's default `event_name == "push"` match
   condition if present so `workflow_dispatch` runs match, and check the
   Anthropic History tab (`?tab=history`) if an HTTP 401 occurs.

## Google reCAPTCHA for a website

For an existing website key moving to the assessments API on Cloud Run,
verify the key and API in the hosting project first. Preview
`hv_connections action="prepare" provider="cloudrun" project="<app>" environment="<environment>" recaptchaAccess="assessments"`.
All services sharing the app identity can create and annotate checks in that
Google project. Usage may cost money. Continue only with the saved browser
approval. This grants access alone. Keep the site key and any secret needed
by the current release until the app has switched and passed a real form check.

Use this flow for website SCORE keys. Google owns the key even if another cloud
hosts the app. Keep its control-plane identity out of runtime. Ask which Google
project and environment should own the key if the repository does not identify
them. An existing verified Cloud Run connection for this repository and the
same Google project can also supply access.

1. For native assessments, declare just the website key under project `secrets`
   with `ownership: "delegated"`, its principal and the selected environment.
   Choose names dedicated to reCAPTCHA. Database, cache and Azure worker login
   names stay reserved even after the corresponding resource leaves the spec.
   Set that environment’s `recaptcha` declaration, for example:

   ```json
   {
     "googleProjectId": "my-app-staging",
     "allowedDomains": ["staging.example.com"],
     "siteKeySlot": "RECAPTCHA_SITE_KEY"
   }
   ```

   If the app still uses legacy verification, also declare its delegated
   server secret and set `legacySecretSlot` to that setting’s name. Existing
   declarations with both settings keep the same behavior. When moving to
   native assessments, first check current and rollback releases for uses
   of the old secret. In an `hv_spec` patch, set `legacySecretSlot` to
   `null` to remove it. Omitting it from a patch preserves it. Remove the
   old secret requirement only for environments that no longer need it.
   Review any proposed secret retirement in the infrastructure plan
   separately. Website key installation leaves existing secrets untouched.

   If the app already uses a Google key, include its exact public resource name
   as `existingKey` in the form `projects/PROJECT_ID/keys/SITE_KEY`. The numeric
   project number from Google’s canonical resource name also works. Use a
   separate key per app environment. Google allows all subdomains of each named
   hostname. A hostname change replaces the complete allowlist.
2. To connect Google for key management, run
   `hv_connections action="add" provider="google-recaptcha" project="<app>" environment="<environment>"`.
   It uses the Google account chosen for this app. If that sign-in has expired,
   sign in again for the app. When no account is selected, Hypervibe uses
   Google Application Default Credentials (ADC) on this computer.
   To select an existing service account from the declared Google
   project, include `credentialsRef="file:/absolute/private/service-account.json"`.
   Hypervibe binds this connection to the repository and declared Google
   project. Verification reads the active project and lists its keys. Give the
   operator `resourcemanager.projects.get` and `recaptchaenterprise.keys.list`
   for verification, then the key permissions for the requested operations
   (get, create, update, or retrieve the legacy secret). Personal access also
   requires `serviceusage.services.use` on the selected quota project. The app
   can run on any supported host. [Google key permissions](https://docs.cloud.google.com/recaptcha/docs/access-control)
3. Run `hv_plan scope="recaptcha"` for the selected environment. Review the
   Google project and action. Apply only after approval. Adoption first records
   the existing key in private state. Plan again to review its ownership label
   and domain changes. Continue until the plan verifies the key with no changes.
4. Run `hv_plan scope="recaptcha-install"`. For native assessments, review
   only the website key. A matching key needs no change. Railway can still
   ask you to accept a matching key for its declared owner. When
   `legacySecretSlot` is declared, approve the private read separately. Its
   receipt confirms matching values or identifies the installation plan.
   Use `hv_apply` only for approved changes to the selected destination.
   Activate the values through the app’s normal release workflow.
5. The private installation path uses environment-wide delegated runtime
   slots. Railway requires an existing managed-CI environment. Google Cloud,
   AWS and Azure require a verifiable native runtime secret store. Missing
   access or uncertain writes block. Re-plan the private installation after
   resolving access to check which slots still differ. Keep the original
   private Hypervibe state for subsequent key updates. Removing the declaration
   retains the Google key. Deletion and rotation are outside this workflow.

If the Google project needs the reCAPTCHA Enterprise API, preview it with
`hv_connections action="prepare" provider="google-recaptcha" project="<app>" environment="<environment>"`.
An exact `scope="owner/repository#gcp:project-id"` also works. This setup
uses your Google sign-in. Review the selected project and approve its saved plan
in the browser, then verify the reCAPTCHA connection again.
Its connected identity needs project read, key read, and permission for each
requested operation: key listing/creation for a new key, update for domain and
owner-label changes, and `recaptchaenterprise.keys.retrievelegacysecretkey` for
legacy secret retrieval only. This workflow does not grant IAM roles or enable billing.
Google can charge for assessment usage. [Google website keys](https://docs.cloud.google.com/recaptcha/docs/create-key-website)
and [legacy secret retrieval](https://docs.cloud.google.com/recaptcha/docs/reference/rest/v1/projects.keys/retrieveLegacySecretKey).


## Cloudflare Turnstile for a website

Use this flow when the app's public forms need a bot check and the environment
runs on Google Cloud, AWS or Azure. Railway environments are not supported; use
ordinary delegated secrets there. Cloudflare owns the widget whichever cloud
hosts the app. Ask which Cloudflare account and
environment should own it if the repository does not identify them.

1. In `hv_spec`, declare both runtime slots under project `secrets` with
   `ownership: "delegated"`, their principal and the selected environment.
   Set that environment's `turnstile` declaration, for example:

   ```json
   {
     "cloudflareAccountId": "0123456789abcdef0123456789abcdef",
     "allowedDomains": ["staging.example.com"],
     "siteKeySlot": "TURNSTILE_SITE_KEY",
     "secretKeySlot": "TURNSTILE_SECRET_KEY"
   }
   ```

   `mode` defaults to `managed`; `non-interactive` and `invisible` are also
   accepted. To use a widget that already exists, include its site key as
   `existingWidget`. Use a separate widget per app environment. Cloudflare
   allows all subdomains of each named hostname, up to ten hostnames.
2. Hypervibe uses the verified Cloudflare connection saved for one of the
   widget's hostnames. If there is none, run
   `hv_connections provider="cloudflare" action="connect" scope="<hostname>"`.
   The token needs Account > Turnstile > Edit as well as its DNS permissions;
   an older DNS-only token must be replaced.
3. Run `hv_plan scope="turnstile"` for the environment and approve the exact
   action with `hv_apply`. A new widget takes one step. An existing widget is
   imported unchanged first; plan again to review its new name, mode and
   hostnames. Its other settings are kept.
4. Run `hv_plan scope="turnstile-install"`. Approval permits the private read
   of the site key and secret and returns a destination plan. Review that plan
   and approve it separately to store both values in the declared runtime
   slots. Values never appear in chat, plans or reports.
5. Release the app through its normal workflow so it picks up the values.

Setup alone is not protection. Confirm the app shows the widget on each
protected form and verifies every response on its server before saying the
forms are protected. Hypervibe does not delete a widget; remove one in
Cloudflare after the app no longer uses it.

## API key and webhook services

Most third-party services (for example Twilio, Slack, OpenAI, Anthropic,
or an auth vendor) need no Hypervibe connection. Use this template:

1. Declare each key the app reads under project `secrets` as a delegated secret
   with the environments that need it, and `githubActions` only when a workflow
   reads it. The user creates the key in that service's dashboard and supplies
   it as a `secretRef` when planning.
   When only some services should hold a sensitive key, add
   `"services": ["<service>", ...]` to that secret (delegated or
   Hypervibe-generated). Only those services receive it in each listed
   environment, and only they can read it from the cloud's secret store;
   omit it to give the key to every service. Google Cloud, AWS and Azure;
   Railway refuses it. On Google Cloud `hv_plan` stops and names one extra
   step that needs a Google Cloud administrator sign-in
   (`hv_connections ... action="prepare" secretScopeAccess="lifecycle"`,
   preview then confirm). Read that step's result: a secret listed under
   `notYetEnforced` is still readable by the other services. That is always
   the case when the secret already exists in the environment; then run
   `hv_plan` and `hv_apply`, and run the same step once more. Do not store
   the real value until a setup result no longer lists the secret as not
   enforced; plan, apply and status output say `NOT YET ENFORCED` until then. Say plainly that deployment and CI access, account
   administrators and whoever writes the code can still read the value, and
   that a key other services already held should be rotated.
2. For each callback the service sends, declare an environment `webhooks` entry:
   `{ "vendor": "<service>", "service": "<public web service>", "path": "/webhooks/<service>/<event>" }`,
   plus `signingSecretEnvVar` when the service signs requests (for example
   `TWILIO_AUTH_TOKEN` or `SLACK_SIGNING_SECRET`), declared under `secrets` too.
3. After apply, read webhook readiness from `hv_status` or `hv_plan`. Give the
   user the exact reported `url` to paste into the service's dashboard. Hypervibe
   never calls that service; report readiness as configuration only, not proof
   that the app verifies signatures.

When the app needs a database, declare `database: {}` or omit `database.provider`
from its database settings to use the hosting platform's own database (Railway
Postgres, Cloud SQL, RDS or Azure PostgreSQL). Preserve an explicit provider choice.
Leave the database block absent when the app does not need a database.

New Google Cloud environments use the app's Google project by default. AWS
environments reuse the app's AWS account connection, and Azure environments
reuse its subscription and resource group. Keep existing resource bindings.
An environment gets its own database and login. On Google Cloud, choose
`database.placement: "app"` for environments that should share a Cloud SQL
server in the same project and region. Keep the settings and access for any
existing database where they are until a separate migration is reviewed.

## Application configuration

To save a delegated runtime key to a Google Cloud, AWS or Azure environment,
run `hv_secrets action="collect" project="..." env="..."`. The private page
offers each missing key (and lets you use a matching value from your local
`.env` files or paste a new one). To replace an existing key, include its name
with `key="API_KEY"`. Review and deploy the change to the services that use it.

Declare application-owned opaque secrets with Hypervibe's supported versioned
generator; users should not invent session keys or copy generated values.
Externally owned secrets use eligible input requirements from the current plan.
Unknown live state is not absence, and replacing accepted secrets can require
specific confirmation because of session, encryption, or data consequences.

Document managed runtime keys without values. Do not copy provider setup
credentials into application configuration or local deployment files. Keep
environment-owned CI credentials and database URLs in their exact environment
scope. Shared storage connections may reuse compatible cloud authority through
Hypervibe, but control-plane access never authorizes copying that credential
into a workload. Let the lifecycle establish supported workload identities and
explicit grants.

## Repository maintenance for new GitHub projects

When `hv_spec` enables repository maintenance, run `hv_plan scope="repository"` for the project. Read the proposed changes, apply the approved plan and follow the returned repository pull request. Its default-branch merge starts the generated schedules. This step uses the GitHub connection and applies independently of the AWS, Azure or Google Cloud infrastructure plan. The project’s GitHub settings select eligible security protections, patch updates, branch cleanup and the daily backlog review. General PR reviews are opt-in.
