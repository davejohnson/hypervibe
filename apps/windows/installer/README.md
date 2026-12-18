# Windows signing and updates

**Microsoft Store** handles signing and updates for approved packages. Follow the [Store submission guide](STORE.md) to prepare an upload without a signing subscription. The preview checks use disposable identities and never publish test packages.

**Direct downloads** of the ZIP remain unsigned. The optional GitHub App Installer route below uses a verified Microsoft Artifact Signing Public Trust profile. Setting one up can cost money and requires the owner's approval.

## Enable public signing

1. Confirm the owner has approved signing and the target publisher. Have the account owner complete [Microsoft's Public Trust identity verification](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart) and create a certificate profile. Record its full certificate subject exactly, including punctuation and ordering. Keep the publisher and package name stable for future updates.
2. In GitHub, create the **windows-signing** environment. Use selected deployment branches and tags, allow only release tags matching `v*`, and restrict tag creation to trusted release maintainers. Do this before granting the signing identity access.
3. Create or select a dedicated Microsoft Entra application and its service principal. Give that principal [Artifact Signing Certificate Profile Signer](https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles) on that one profile. Configure its [GitHub OIDC trust](https://github.com/Azure/artifact-signing-action/blob/v2.0.0/docs/OIDC.md) with issuer `https://token.actions.githubusercontent.com`, audience `api://AzureADTokenExchange` and subject `repo:davejohnson/hypervibe:environment:windows-signing`. This subject uses the repository's current default, non-immutable claim format. Recheck the subject if GitHub's OIDC settings change.
4. Create the **repository Actions variable** `WINDOWS_SIGNING` with the following JSON, replacing all example values with the registered details. Use the account's actual regional endpoint. No password, token or private key belongs in this variable.

```json
{
  "tenantId": "<Microsoft Entra tenant ID>",
  "clientId": "<signing application client ID>",
  "subscriptionId": "<Azure subscription ID>",
  "endpoint": "https://eus.codesigning.azure.net/",
  "account": "<Artifact Signing account name>",
  "profile": "<Public Trust certificate profile name>",
  "publisher": "<full certificate subject beginning with CN=>"
}
```

## Release and verify

Use the [full release command](../../../scripts/release.mjs) only with approval. It signs Hypervibe.exe, builds and signs its MSIX, verifies both signatures and publishes checksums. Identify the verified publisher in the release notes before sharing the link. A partial configuration, a signing failure or the loss of signing configuration after the first installer release blocks full publication. The npm-only route leaves GitHub downloads unchanged.

Share **Hypervibe.appinstaller** from the latest GitHub release. It points to a versioned x64 package. Windows checks the stable address at launch and in the background using [App Installer update settings](https://learn.microsoft.com/en-us/windows/msix/app-installer/update-settings). Windows package version `1.MAJOR.MINOR.PATCH` keeps numeric ordering for 0.x releases. To revert a broken release, ship the corrected code with a higher version.

Before handing out the link, install from the published file on a clean Windows x64 PC. Check the displayed publisher, Start menu, optional startup switch and Claude installation. Verify the stable file and package are downloadable without a GitHub login, including after redirects. After the next release, check that an existing installation advances through App Installer, retains the selected project and respects a disabled startup choice. Check that uninstall removes the startup task. Test Claude's separate extension update from the rocket menu. The disposable Windows signing check does not establish a live update or public trust.
