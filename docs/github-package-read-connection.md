# The one pasted GitHub key: package read for Railway

GitHub access comes from the browser sign-in
(`hv_connections provider="github" action="connect"`). The sign-in cannot read
GitHub Packages, so a Railway deployment that pulls its image from GitHub needs a classic key with
`read:packages`: Railway uses it to pull the app's private image. Google Cloud,
AWS and Azure never need it, and Hypervibe does not ask for it there.

```text
hv_connections provider="github" action="connect" role="packageReadToken"
```

Run this in the app checkout or include its Hypervibe project name. This opens a page on this computer that links to GitHub's key form. The person
pastes the key there; Hypervibe checks it with GitHub and stores it encrypted.
The key never goes through chat or into the app's `.env`. A key already kept in
a private file still works:

```text
hv_connections provider="github" credentialsKey="packageReadToken" credentialsRef="dotenv:/absolute/path/.env#HYPERVIBE_GITHUB_PACKAGES_TOKEN"
```

Either way the key is added to the saved GitHub connection and leaves its access
unchanged. With no `scope` that is the sign-in; when a key saved earlier covers
the repository, the returned command names that connection's `scope` instead. Both commands are the same
in MCP and CLI.

The key on the sign-in is shared by every Railway app on this computer. Replacing
it changes what all of them use the next time each is applied. A key saved for
one repository is still used ahead of it for that repository.

For a Railway app, `hv_spec` and `hv_connections view="requirements"` return the
GitHub connection action for the repository. Pass its arguments to
`hv_connections`; the answer carries the pre-filled creation link and the exact
command. With no GitHub connection, sign in first. A connection that already has
the key needs no setup. For a saved unverified connection, run the returned
verification action and read the requirements again.

The key is saved only onto an existing verified connection at the exact scope
named (none for the sign-in). It is never copied to another scope. GitHub verifies both tokens through read-only `GET /user`,
requires matching positive safe native user IDs, and verifies the new token's
`read:packages` or `write:packages` scope. Usernames may change; they do not
establish identity. The latest verified package username is retained for pulls.

Only after those probes succeed does one local transaction compare the original
encrypted connection, replace the package role, retain verified status and write
its field-specific acquisition audit. Concurrent primary rotation blocks the
write. Rejection, malformed/unknown observations and audit failure preserve the
old usable connection. Primary-token provenance stays with its original source;
the new source (the local page, or a dotenv reference) applies only to `packageReadToken`. Credential values
and credential-derived fingerprints are absent from results and audits.

## Evidence and limits

The challenged assumption was that adding one secondary role requires
resupplying every credential. The counterexample is a valid stored API token
whose value is unavailable in the owner's new package-token file. The actual
MCP/reference/encryption/provider-transport regression failed before the update
capability and passed afterward. Independent review also reproduced unstable
username matching and over-redaction of public identity metadata; the native-ID
and exact-source regressions were observed failing before their fixes.

The expected provider responses are reconstructed from official
[authenticated-user documentation](https://docs.github.com/en/rest/users/users),
[scope-header documentation](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps),
[username-change behavior](https://docs.github.com/en/account-and-profile/concepts/username-changes)
and [Container registry authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
They are not captured successful live updates. These checks prove authentication,
native-account agreement and a declared package scope, not SSO authorization,
access to any particular image, a successful download or a deployed application.

The existing accepted CI-role lifecycle was considered first. It can supply
already-created GitHub environment destinations, but refuses an absent target
environment. Initial managed CI synchronization creates that environment only
after its required image credentials are available. This feature avoids that
initial cycle without creating a GitHub environment, mutating a provider,
copying an API-management token into runtime, or changing deployment strategy.

## Provider review

| Registered deployment provider | Secondary-only credential update |
| --- | --- |
| GitHub | Implemented only for `packageReadToken` on an existing verified connection at the named scope (the sign-in when none). |
| Railway | Unsupported by this capability; complete credential input remains required. |
| Cloud Run | Unsupported by this capability; existing explicit/native authentication behavior is unchanged. |
| Azure Container Apps | Unsupported by this capability; complete credential input remains required. |

The roster and opt-in check run in ordinary `npm test`, alongside the actual
tool/reference/serialized GitHub regressions and role-provenance tests. The
committed acceptance workflow and desired required check run that suite and
type checking; repository files alone do not prove live branch protection.
