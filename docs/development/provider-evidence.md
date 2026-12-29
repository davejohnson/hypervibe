# Provider evidence and testing

Read before adding or changing provider-facing behavior and its regression evidence.

These are normative maintainer rules, complementary to `ARCHITECTURE.md`,
which remains the infrastructure model's source of truth. Load only the sections
relevant to the task. Paths in code spans are relative to the repository root.

Related contracts: [Pinned provider contracts](../../test/provider-contracts/README.md) and [provider conformance](../provider-conformance.md).

## Existing-zone DNS evidence

The shared DNS engine implements scoped A, AAAA, CNAME, TXT, CAA and MX records
with exact imports and encrypted state for these provider pins:

| Provider | Pin | Ordinary CI evidence | Installed live lifecycle |
| --- | --- | --- | --- |
| Cloudflare | 5.19.1 | Actual provider init/validate; individual-record identity and imports | Unverified |
| Google Cloud DNS | 8.9.0 | Actual provider init/validate; authoritative RRset imports and preserved sibling values | Unverified |
| Amazon Route 53 | 6.40.0 | Actual provider init/validate; scoped RRset imports without overwrite permission | Unverified |
| Azure DNS | 4.65.0 | Actual provider init/validate; ARM-scoped RRsets and imports without automatic provider registration | Unverified |

Checksums were obtained with real OpenTofu provider locking for Darwin/Linux,
AMD64/ARM64. The [backend evidence](../../src/adapters/dns/tofu/README.md) links
the pinned primary schemas. Read-only observer transport fixtures, shared
plan/apply boundary regressions, and email consumer ordering run in normal
CI. They establish local behavior and provider configuration compatibility, not
cloud authentication, successful import/apply, propagation, certificates or native
absence after a live teardown. Installed live profile requirements are described
in [provider conformance](../provider-conformance.md); no live pass is asserted here.

Record plans require existing explicitly selected zones. Separate Google
project setup can create one empty public zone. Google provider 8.9.0 validated
and planned one creation offline for a synthetic domain. Browser approval,
replay and numeric identity checks use fixtures. Live creation is unverified.
DNSSEC signing, registrar DS/delegation changes and automatic CAA
security policy mutations are unavailable. Security requirements are observed
and blocked when unsatisfied or unknown. DNS provider selection does not promote
the corresponding hosting provider's capability status.

These rules are for developing Hypervibe; the distributed user workflow lives in
[`skills/hypervibe`](../../skills/hypervibe/SKILL.md).

## DG-017

Start with the smallest complete user journey on one target cloud, then extend
it. Define the shared boundary from application intent, authorization and required
outcomes; use official provider evidence for native identity, completion and
failure semantics. Keep unsupported or unverified paths explicit rather than
making the first provider's API shape the universal contract.

For the OpenTofu path, verify the generated configuration, pinned provider versions,
real engine plan/apply behavior and resulting app together. Use the real pinned
binary for configuration and engine-boundary checks where meaningful; mocks or
source-string assertions cannot prove generated configuration is executable.
Do not rebuild provider schemas or custom resource CRUD for all clouds, or require
all clouds to be live before delivering one proven path. Extend shared regression
coverage as each capability becomes reachable.

Review affected implementations when a shared boundary changes. For an
adapter-local fix that preserves the shared contract, reuse verified evidence and
investigate only the affected assumptions; do not restart a full provider review.

When reviewing a provider's credential setup or investigating a broken link,
check its [form and public guide](../connection-form-links.md#maintaining-form-links)
together. Confirm the credential type, permissions and supported fields.

Every implemented infrastructure provider needs a disposable live lifecycle
profile through the installed Hypervibe workflow: create, verify the fixture app
and resources, update, verify a noop, tear down, and independently confirm exact
native resource absence. Capture identities before teardown and after partial
applies. An empty plan, missing local binding, or successful delete request is
not deletion evidence. Preserve recovery state and fail the run if cleanup is
failed or unknown. Reusable test account/project prerequisites are separate from
the environment resources created by each run.

Keep profile coverage and the lifecycle harness's failure/cleanup checks in
ordinary acceptance. Live runs require configured dedicated test access and
exact infrastructure approval; missing access or an unimplemented provider must
be reported explicitly, never counted as a live pass. Record the tested source
revision with the complete lifecycle evidence before claiming support.

## DG-018

Treat existing code, comments, mocks, and previous agent conclusions as hypotheses, not independent proof of provider behavior. Before fixing a provider bug, state the assumption being challenged, cite independent evidence, and identify a concrete counterexample that would falsify it. If evidence is unavailable, label the gap; do not present a guess as a verified fix.

## DG-019

Follow `test/provider-contracts/README.md`. Reproduce the counterexample in a failing test through the real client and serialized transport before changing runtime code. Derive expected responses from pinned official contracts/source or redacted real responses, never solely from our types, implementation, or submitted request. Mock only the transport in API contract tests; label recorded, reconstructed, and synthetic evidence honestly.

## DG-020

Check what the pinned schema actually constrains; opaque fields do not establish nested semantics. Source expectations independently and test affected variants, documented omitted/null/defaulted fields and malformed responses. Cover all variants when changing a shared decoder or claiming full endpoint coverage, not for an unrelated adapter fix. Use the specific endpoint's contract, not a related API's vocabulary. Update pins in reviewed changes; never fetch upstream schemas during tests.

## DG-021

For protobuf JSON responses, distinguish implicit scalar defaults from missing resource identity. Normalize documented false/empty defaults at the provider boundary across reads and convergence checks; retain exact identity and explicit-success requirements before writes. Exercise omitted defaults through the real client instead of fixtures that always spell out every field.

## DG-022

Compare every affected interpretation across plan, apply, observation/status, and retry/recovery. Test relevant second-environment isolation, pagination, delayed visibility, unknown reads, and ambiguous writes through the real adapter and shared lifecycle. Reuse existing interpretation logic when semantics are the same; do not patch one predicate while leaving contradictory rules elsewhere.

## DG-023

Execute generated operational scripts in contract tests, including rejected and uncertain writes, operation/target correlation, terminal absence and secret-safe diagnostics. A request attempt does not establish cleanup ownership; require verified creation or independently observed ownership before compensation. Source-string assertions cannot prove these boundaries.

## DG-024

Complete the PR template's assumption/evidence/counterexample/test record, including observed failure before the fix and the passing result afterward. Distinguish a reproduced bug from the proven cause of a customer incident, and state remaining coverage gaps. Offline contracts and passing test counts do not establish live support.

## DG-025

Keep regressions in ordinary `npm test`, not only an opt-in or scheduled suite. Follow [DG-134](workflow.md#dg-134) for CI wiring and reuse of verified evidence.

## DG-069

Keep lifecycle boundary regressions in ordinary required CI: noop mutation
freedom, exact action authority, stale plan rejection, present/absent/unknown
observations, scoped identity, secret-safe results, billable/data-bearing
confirmation, concurrency and confirmed deletion. Cover partial execution and
uncertain retries across Hypervibe actions and the engine boundary.

Run meaningful generated-configuration and real pinned-binary checks for the
implemented engine path. Test affected retained Railway/integration clients through
their actual transport boundary. Explicit adoption needs round-trip coverage only
where that capability is supported and being changed; the unused GCP prototype
does not require an import project. Do not impose an obsolete all-provider matrix
or rewrite provider CRUD as a prerequisite for one complete cloud journey.

## DG-079

Treat support as an evidence ladder for each exact capability and version.
A schema, registry entry, generated file, adapter or mocked test does not prove
an integrated engine path or a live deployment. Record the checks completed and
the gaps before declaring a path ready for live validation; only successful,
recent live evidence can establish supported behavior. Keep public documentation,
capability metadata and evidence status aligned. When they disagree, report the
lower proven status. Engine adoption does not carry old provider support claims
forward automatically.


## Google reCAPTCHA website keys

The Google provider's
[pinned implementation](https://github.com/opentofu/terraform-provider-google/blob/v8.9.0/google/services/recaptchaenterprise/resource_recaptcha_enterprise_key.go)
defines the import formats, generated public key ID, mutable settings and
deletion policy. OpenTofu uses the Google project slug for its import address.
Google may return a canonical key name under the numeric project number. Read
the active project and verify the number before accepting either spelling.

The [Google key resource](https://docs.cloud.google.com/recaptcha/docs/reference/rest/v1/projects.keys)
defines SCORE integration, domain enforcement and subdomain inheritance.
[Legacy secret retrieval](https://docs.cloud.google.com/recaptcha/docs/reference/rest/v1/projects.keys/retrieveLegacySecretKey)
is an independent private read for legacy third-party integrations. It does not
issue a new key.

For [native assessments](https://docs.cloud.google.com/recaptcha/docs/create-assessment-website),
Google documents the [Enterprise Agent role](https://docs.cloud.google.com/recaptcha/docs/access-control)
for creating and annotating assessments. The separate Cloud Run access review
targets the saved app identity in the key's project. It leaves API enablement
with the existing key setup and makes no assessment request.

Required CI exercises the pinned provider against a local Google API fixture
and the shared command workflow with synthetic credentials. It proves the
review and state transitions against those contracts. It does not establish
live access, successful assessment traffic, user charges or application rollout.

## Cloudflare Turnstile widgets

The schema of `cloudflare_turnstile_widget` was read from the pinned Cloudflare
provider (5.19.1) with `tofu providers schema`. `account_id`, `name`, `domains`
and `mode` are set by configuration. `sitekey` and the sensitive `secret` are
computed, and the import address is `ACCOUNT_ID/SITEKEY`. On an update the
provider plans every unset optional setting as unknown, so the configuration
sends `bot_fight_mode`, `clearance_level` and `region` back from the live
widget, and the two enterprise-only settings only when they are already on.

Cloudflare's [widget API](https://developers.cloudflare.com/api/resources/turnstile/subresources/widgets/)
returns the secret from a single-widget read and omits it from the list.
Reviews use the list. Only the separately approved private read fetches one
widget.

The pinned provider sends a create again after a server error. This was
observed against the local fixture: one approved create produced two requests.
Cloudflare does not deduplicate them, so a lost first answer can leave a second
widget with the same name. Hypervibe keeps the one the provider recorded, and
its receipt names how many others to delete. When no answer carries a site key
it never creates again and asks for the widget by site key. Only a 401 or 403
on the create request itself counts as nothing created.

The list is read page by page until a page is shorter than the size Cloudflare
reports, and a total that disagrees with the rows read is refused. A widget
Hypervibe cannot manage, one with an IP hostname for example, still counts for
collision checks but cannot be selected.

Required CI exercises the pinned provider against a local Cloudflare API
fixture and the shared command workflow with synthetic credentials. It proves
create, a refused create, a repeated create, a create with no usable answer,
adoption, an update that keeps other settings and private delivery to Google
Cloud, AWS and Azure runtime slots against those contracts. Railway
environments are refused before any Cloudflare request.
Not yet observed against Cloudflare itself: token permission errors, whether
Cloudflare reorders hostnames or resets settings omitted from an update, and
whether it accepts an explicit `clearance_level` on every plan. A widget
existing does not protect a form; the app must render it and verify each
response on its server.

## Cloudflare Email Routing

The schemas and Go implementations of `cloudflare_email_routing_dns`,
`cloudflare_email_routing_address`, `cloudflare_email_routing_rule` and
`cloudflare_email_routing_catch_all` were read from the pinned Cloudflare
provider (5.19.1) via `tofu providers schema` and the pinned v5.19.1 resource
source. `cloudflare_email_routing_dns` omits optional `name` (marked
`no_refresh` in v5.19.1) so import and refresh do not drift, and carries
`prevent_destroy = true`. Account-wide destination addresses also carry
`prevent_destroy = true` and are retained once managed so shared destinations
are never implicitly deleted.

When DNS is not yet enabled or a required destination address has not been
verified by Cloudflare's confirmation email, `hv_plan scope="email-routing"`
plans DNS and destination setup first and waits for verified destinations before
planning forwarding rules and catch-all. Previously bound Railway forwarding
resources are imported into OpenTofu state with zero live mutations before any
retired alias rule is removed.

Required CI exercises the pinned Cloudflare 5.19.1 provider against a local
Cloudflare API fixture through `hv_plan scope="email-routing"` and `hv_apply`.
It proves DNS activation, destination creation and verification pause, alias
rule creation/update/destruction, catch-all adoption/update, shared destination
preservation, converged noop, and zero-write upgrade adoption from legacy
bindings. Not yet observed against live Cloudflare: real token permission errors
and live MX/SPF propagation latency.
