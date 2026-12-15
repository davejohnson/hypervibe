# Credential form links

Reviewed 2026-10-24. This is a browser-form contract review, not evidence of
credential creation, successful provider access, or model instruction following.

The challenged assumption is that a static token template is complete whenever
it contains a name and permissions. Counterexample: connection setup knows the
scope or project, yet emits a link whose name or description does not identify it. The user requirement is for Hypervibe
to build every supported known non-secret field, leaving only necessary manual
input to the person. Agents should preserve the generated link.

## Reviewed provider matrix

| Existing template provider | Supported fields and source | Remaining human work |
| --- | --- | --- |
| GitHub package key (classic, `read:packages`; Railway image pulls only) | `description` and `scopes`. [VS Code's GitHub authentication implementation](https://github.com/microsoft/vscode/blob/main/extensions/github-authentication/src/flows.ts) independently constructs that exact path and those fields. This is primary integration source, not a published GitHub form schema. | Review expiry. The note does not restrict a classic key to one repository. |
| Cloudflare user/account token | [Cloudflare's template contract](https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/): `name` and `permissionGroupKeys`; user templates also take `accountId` and `zoneId`. Account templates use the documented `to` path and omit those scope parameters. [Token schema](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/create/) limits names to 120 characters. | Select actual account/zone resources and optional permissions. A DNS domain does not establish native account/zone IDs. Description and expiry query parameters are not documented. |

These are the existing form-template providers affected by the change. Other
provider guidance retains its existing direct URL or provider-owned bootstrap;
this change does not claim query-prefill support for those providers.

Labels identify Hypervibe, the credential role, and known scope; project context
is a fallback label when the provider scope is unavailable. Scope metadata is
not an authorization receipt. Existing permission profiles stay unchanged. Only documented template
fields are emitted. Supplied credential values never enter URL construction.
Cloudflare Registrar reconnect guidance can reuse the independently stored
non-secret account ID; a domain alone still cannot supply a zone ID. Account
token templates never receive the user-template-only account/zone parameters.
The classic description caps are conservative product bounds,
not additional claims about their browser-form schemas.

## Who handles the form

The agent shares the exact clickable link. The person reviews permissions,
creates the key and enters it privately. Never use browser automation to open,
inspect, fill or submit a credential or secret page. Hypervibe can still start
its own sign-in and private entry pages. A missing link for a `manual` or
`prefilled` provider form is a guidance gap.

| What the person needs | What the tool returns |
| --- | --- |
| Connect a provider | Follow `connectionSetup.setupMethod`. When a key is required, share `recommendedSetupUrl` for the provider form. A separate `url` is where the person enters the key privately. |
| Add app keys | `keySetup` pairs known keys with each issuer's `recommendedSetupUrl`. The private page can also offer existing file values. Unknown issuers get no invented link. |
| Let a workflow read a second repository | Check for existing access. Share the [owner review](github-infrastructure.md#let-a-workflow-read-a-second-private-repository) from `workflowAccess` when eligible. A missing secret alone never calls for creating a personal token. |
| Replace the GitHub key for Railway image pulls | A matching log diagnostic includes `connectionSetup` only when the project uses that key. Use its project-labelled form and private connection command. |

## Agent handoff contract

When changing a command, **return what Hypervibe knows and let the shared
result choose the next step**. A failed provider call, a help URL or
`MISSING_CONNECTION` alone cannot establish that a person needs a new key.

| Evidence | What the command returns | What the agent does |
| --- | --- | --- |
| A provider connection is missing | Use `connectionSetupOptions(provider, context)` for `error.details.connectionSetup`. For discovery, waiting pages and plan blockers use `connectionSetupDetails` in `data.connectionSetup` (one entry or a list). | Follow the method for each entry. Stop work that depends on missing access. |
| A saved connection needs verification | Use `requireVerifiedConnection` for standard scoped lookups or `connectionVerificationMessage` for a provider-specific selection. For adapter failures, use `connectionFailureOptions`. Only set `connectionMissing` on confirmed absence. | Verify that connection first. Never infer a replacement key from an adapter failure. |
| A hosted approval is pending | Return `status: pending` or `approval_required`, `verificationUrl` and `userCode` or `comparisonCode`. Put the exact next action after approval in `hint`. | Share the intact link and code. The owner checks the scope and approves. Never operate the page. |
| Access was rejected or expired | Return the scoped recovery action. For credential requests, `error.details.suggestedCall` uses `hv_cloud_requests` with `action="authorize"`. | Restore access only. Check status before resuming. Never replay a confirmed write, invitation or one-time import. |

Declare `setupMethod` in [connection guidance](../src/domain/services/connection-guidance.ts).
For `sign-in`, run the returned sign-in command and share any code and link.
For `native`, `bootstrap` and `reference`, use existing access, the supported
setup flow or a private reference respectively. Only `manual` and `prefilled`
select a credential form. They require a reviewed direct link. Keep each role,
issuer URL and private page wording together in the [shared catalog](../src/domain/services/connection-roles.ts).
Only management keys can be selected by default.
Pass known project, environment, scope and required keys into the builder.
Reuse its URL verbatim on the private page. Keep secret values out of all links.

For example, missing GitHub repository access selects `sign-in`. Only a
configured Railway image pull can require the separate `packageReadToken`
role. If both are missing, finish sign-in first. Never turn a checkout warning
into a request for that key.

Use [command results](../src/application/results.ts) for the redacted MCP
and CLI envelope. An explicit `agentInstruction` overrides the default.
Reserve it for a distinct decision or recovery step. Use `continue` for a
safe next call, `ask_user` for a human decision and `stop_and_report` when
an outcome is uncertain. Keep sign-in, billing, invitation, import and apply
approvals separate. A hint, client prompt or skill must agree with the result.

Check both structured data and the text shown by `formatCommandResult`.
Keep URLs, approval codes and the full redacted `suggestedCall` intact.
Waiting, partial and blocked results must never be labelled complete.

## Validation

The provider check covers registered providers, secret managers and their
credential roles. The architecture check flags common hardcoded token URLs
and requests outside shared guidance and private forms. Review new wording
and provider-specific URLs that the check might miss.

Before shipping a new path, check the returned fields and the rendered
instruction together. Extend an existing command test with the nearest case
where no form is needed. Local fixtures cannot establish live provider behavior.

`src/tools/__tests__/connection-form-links.test.ts` exercises the real MCP server
and serialized SDK transport for discovery, first setup, and reconnect guidance.
No provider transport is mocked because no provider API is called by these
missing-credential paths. URL fields are derived from the independent sources
above. These tests run in ordinary `npm test`; the committed acceptance workflow
and desired acceptance commands both include that suite. Live branch protection,
authenticated browser forms, and actual agent responses remain separate checks.

GitHub repository access no longer uses a form: it is the browser sign-in
(`hv_connections provider="github" action="connect"`), so the earlier
repository-key templates are gone. The package-key link carries the project and
role in its description. A Cloudflare user template can use the verified
account and zone IDs on permission errors when both are known.
