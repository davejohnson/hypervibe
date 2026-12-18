# Prepare Hypervibe for Microsoft Store

Use a **free, direct-link-only** listing for a pilot. Anyone with the link can install it. For a confidential pilot, stop and choose a private audience instead. No Microsoft signing subscription, signing secrets or submission API access are needed.

## One-time setup for the publisher

1. The owner registers at [Microsoft Store Developer](https://storedeveloper.microsoft.com/) with the correct individual or company identity. Complete verification and review the agreements. Stop if a fee appears.
2. In [Partner Center](https://partner.microsoft.com/dashboard), reserve **Hypervibe** as an **MSIX** app. Use the exact reserved name. Open [Product management → Product identity](https://learn.microsoft.com/en-us/windows/apps/publish/view-app-identity-details). Save these public values as one [repository Actions variable](https://github.com/davejohnson/hypervibe/settings/variables/actions) called `WINDOWS_STORE_IDENTITY`. Replace every label inside angle brackets.

```json
{
  "name": "<Package/Identity/Name>",
  "publisher": "<Package/Identity/Publisher including CN=>",
  "publisherDisplayName": "<Package/Properties/PublisherDisplayName>",
  "displayName": "<reserved app name>"
}
```

Keep the identity stable across updates. No credentials belong in this variable. The GitHub App Installer has its own identity and update channel. It cannot upgrade an existing install to the Store.

## Prepare an upload

1. Use a full release tag containing this workflow and the Windows ZIP. In [Prepare Microsoft Store package](https://github.com/davejohnson/hypervibe/actions/workflows/windows-store.yml), choose **Run workflow** and select that **tag**. The workflow verifies the ZIP checksum and version, then builds the x64 package. It never submits an app or attaches the upload to a release.
2. Download and extract the **Partner-Center-upload-only** artifact within seven days. Upload only its **.msix** to Partner Center after approval. This unsigned file is for Store ingestion. Never send it to customers. Microsoft signs accepted packages and delivers updates. Each update requires a new submission with a higher [package version](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/app-package-requirements?pivots=store-installer-msix). For example, 0.1.53 maps to 1.1.53.0 and 1.0.0 to 2.0.0.0. The Store owns the last number.
3. Check the [Store readiness checklist](https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist) on a clean Windows x64 test machine. Test a development-signed copy of the exact upload with the Windows App Certification Kit. Exercise [the Windows setup and recovery checks](../README.md#build-from-source). Capture a real [desktop screenshot](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/screenshots-and-images) of setup and one of the rocket menu with a sample project. Use PNG at 1366 × 768 or larger. Keep names, accounts, notifications and private projects out of the images.
4. Have the publisher review and publish the [draft privacy notice](PRIVACY-DRAFT.md) at a stable public URL, confirm a support contact and complete the age rating and data declarations. Choose **Developer tools**, **Free**, Windows desktop x64 and [Make this product available but not discoverable → Direct link only](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/visibility-options). Under [submission options](https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/manage-submission-options), choose **Don't publish this submission until I select Publish now**. Get approval before submission and before making the listing live.

## Draft Store listing

**Hypervibe** · Check your app from the taskbar and connect Claude Desktop.

Claude Desktop with a signed-in account and permission to install local extensions is required for chat. Project features require Git for Windows and a local Git project. Hosting providers and Claude may charge for their services.

Open Hypervibe and choose Connect. Review the extension in Claude and choose Install. You can try the connection before choosing an app. No terminal, npm, Claude Code or configuration edits are needed.

Choose an existing Hypervibe project from the rocket near the clock to check whether your website responds, see recent deployments and switch environments. Checking a sleeping service can wake it.

Choose the app folder separately in Claude's extension settings. Changing projects in the rocket menu leaves Claude on its own project. Before approving a deployment, check the app, environment and cost in Claude.

The Store updates the Windows app. To refresh the extension in Claude, open the rocket menu and choose Claude Desktop settings → Connect or update.

## Certification notes

**Why full trust is needed.** Hypervibe is a Win32 notification-area app. It starts its bundled Node.js runtime to read a user-selected Git project, check service status and open provider sign-in when requested. It hands its bundled local extension to Claude Desktop for the user to approve. It runs as the signed-in user. Start at sign-in is off by default and controlled in Windows Settings.

**Test without a cloud account.** On first launch choose Later. Find the rocket in the notification area and open Claude Desktop settings → How to check the connection. Choose Connect or update to return to setup. With Claude Desktop signed in, install the extension, leave App folder empty and open a new chat. Check + → Connectors for Hypervibe. Ask “Use Hypervibe to list supported hosting providers. Do not make changes.” No deployment or paid cloud access is needed. Quit from the rocket menu. Remove the extension in Claude separately.

After certification and publication, test the actual Store link on a clean PC before sharing it. Verify a second approved version updates through the Store, preserves the selected project and respects the startup setting. Test extension refresh separately. For a bad release, submit a corrected build with a higher version.
