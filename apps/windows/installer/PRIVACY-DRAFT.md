# Hypervibe for Windows privacy notice

**Publisher draft.** Confirm the data practices below, add the publisher's legal name, effective date and private contact address, and review the [Store's privacy requirements](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies#105-personal-information) before publication. Do not use this draft URL as the Store privacy policy.

## What Hypervibe uses

Hypervibe remembers the project folder you select in your Windows profile. For a project check it reads local configuration and Git information, including repository names, project and environment names, addresses and saved connections. It can show your selected cloud account, website status, deployments and GitHub activity. A check runs when you open a saved project, switch environments or refresh. It can contact your website and wake a sleeping service.

## Where information goes

- The desktop app and the local Claude extension use shared Hypervibe data on this computer. This can include connection settings, account identifiers, access tokens, deployment history and approvals. Hypervibe encrypts stored connection credentials using local key material. Protect your Windows account, project files, backups and the Hypervibe data folder. Files such as project settings and environment files can contain readable information.
- If you connect Claude Desktop, it installs a separate copy of the extension. Claude can request tools and receive their results, including project details, service addresses, account information and logs. Those results may be processed by Anthropic under your Claude account settings and terms. Check the project before granting access. Keep private keys and passwords out of chat.
- When you use a connected service, Hypervibe exchanges requests with the relevant cloud provider, GitHub or other services you select. These can include account and repository identifiers, authentication information and operational data. Deployments can send source files, builds, settings and service secrets to the chosen destination. Providers control their own retention and access policies.

## Your choices

Review the current project and account in the rocket menu. Quit Hypervibe to stop tray checks and turn off startup in Windows Settings. Manage the extension and its folder separately in Claude Desktop. You can disable or remove it there. Sign out of connected accounts and revoke access at the provider when you no longer want to grant it.

Uninstalling the Windows app leaves your own projects and shared Hypervibe data on disk. Shared data normally lives in `%USERPROFILE%\.hypervibe`. Other Hypervibe clients may rely on it. Back up recovery information and check active deployments before removing local data. Removing local files does not remove deployed resources, stop provider charges or erase provider records. Use each provider's controls for data it holds.

For access, correction or deletion requests, contact **[publisher privacy contact]**. Never include credentials in a request or post private information in a public issue.
