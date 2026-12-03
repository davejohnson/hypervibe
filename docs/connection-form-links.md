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

## Validation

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
role in its description; the Railway log-only diagnostic uses the plain link
because it knows no reviewed repository identity.
