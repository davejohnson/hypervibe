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
its own sign-in and private entry pages. A missing link is a guidance gap.

| What the person needs | What the tool returns |
| --- | --- |
| Connect a provider | Use `connectionSetup.recommendedSetupUrl` for the provider form. The same setup accompanies a pending key page. Its separate `url` is where the person pastes the key. |
| Add app keys | `keySetup` pairs known keys with each issuer's `recommendedSetupUrl`. The private page can also offer existing file values. Unknown issuers get no invented link. |
| Let a workflow read a second repository | Check for existing access. Share the [owner review](github-infrastructure.md#let-a-workflow-read-a-second-private-repository) from `workflowAccess` when eligible. A missing secret alone never calls for creating a personal token. |
| Replace the GitHub key for Railway image pulls | A matching log diagnostic includes `connectionSetup` only when the project uses that key. Use its project-labelled form and private connection command. |

Declare the provider’s `setupMethod` in the shared connection guidance.
Use `prefilled` for a reviewed template and `manual` for a direct setup page.
For `sign-in`, `native`, `bootstrap` or `reference`, start with that access
method. A documentation link alone is no reason to ask for a key.
Keep new credential roles and issuer links in the shared catalog. Return
the setup data so the command result can give the agent the same instructions
across tools.

## Validation

The provider check covers registered providers, secret managers and their
credential roles. The architecture check flags common hardcoded token URLs
and requests outside shared guidance and private forms. Review new wording
and provider-specific URLs that the check might miss.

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
