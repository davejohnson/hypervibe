# Hypervibe for Windows

Hypervibe connects Claude Desktop and shows project status from the rocket near the Windows clock. You don't need npm, Node.js, Claude Code, a terminal or any configuration edits.

## Install on Windows x64

Install [Claude Desktop for Windows](https://claude.com/download) and sign in first. Use the Store link if your teammate sent one, or look for the files below in the [latest release](https://github.com/davejohnson/hypervibe/releases/latest). Choose one installation. Never install a test certificate to run a preview.

- **Microsoft Store, when available.** Quit any running copy. Switching from the direct installer? Turn off its **Start with Windows** setting and uninstall that copy first so only one rocket can start. Open the link, check the publisher against the name your teammate sent and choose **Get** or **Install**. Open **Hypervibe** from Start and [connect Claude Desktop](#connect-claude-desktop). The Store handles app updates according to your Store settings.
- **Signed installer, when available.** Requires Windows 10 build 19041 or later and [Windows App Installer](https://learn.microsoft.com/en-us/windows/msix/app-installer/install-update-app-installer). Download **Hypervibe.appinstaller**. Quit any portable copy first. Open the downloaded file and confirm the publisher matches the release notes. If it differs or is missing, stop. Choose **Install**, then open **Hypervibe** from Start. Your saved tray project carries over. Opening the MSIX directly skips the update subscription.
- **Portable preview.** Extract the entire ZIP ending in **windows-x64-preview.zip** (or the ZIP you received) to a folder you trust. Open **Hypervibe.exe** inside the Hypervibe folder. The preview is unsigned. If Windows blocks it, check with the sender. To update, quit the rocket, extract the new ZIP to a fresh folder and open the new copy.

With the direct App Installer download, Windows checks at launch and periodically in the background. Quit and reopen Hypervibe to let a pending update finish. Check its version in Windows Settings under Apps. **Claude needs a separate update** from **Claude Desktop settings → Connect or update…** in the rocket menu for every edition.

**Start at sign-in is off by default.** Each launch checks the saved project's default environment, which can be production, and can wake a sleeping service. To change this setting for the installed app, click the rocket → **Start with Windows…** and turn **Hypervibe** on or off in Windows Settings. If the rocket is hidden, check the up arrow next to the clock.

## Connect Claude Desktop

1. Open Claude Desktop. If you chose **Get Claude** in Hypervibe, finish installing Claude and return to the rocket menu.
2. Choose **Connect** when Hypervibe opens. If you chose **Later** or already use the tray app, click the rocket near the clock, then **Claude Desktop settings → Connect or update…**.
3. In Claude, review the Hypervibe extension and choose **Install**. Leave **App folder** blank to connect now. Project work requires [Git for Windows](https://git-scm.com/install/windows) and the top folder of a Git project you trust. A new project doesn't need Hypervibe settings yet. Installing the extension does not sign you in to a cloud account or deploy anything.
4. In a new Claude chat, click **+ → Connectors** and look for **Hypervibe**. Try asking “Use Hypervibe to list the hosting providers it supports. Don’t change anything.” You can find these steps again under **Claude Desktop settings → How to check the connection…**.

If Windows doesn't open Claude, choose **Claude Desktop settings → Install from file…** and **Show folder**. In Claude, open **Settings → Desktop app → Manage** next to **Extensions** (older versions use **Settings → Extensions**). Under **Advanced settings → Extension Developer**, choose **Install Extension…** and open **Hypervibe.mcpb** in the folder Hypervibe showed you. Finish steps 3 and 4. If your organization blocks custom extensions, ask its administrator. See [Claude's guide to desktop extensions](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop).

If the extension is missing from **Connectors**, enable Hypervibe in Claude's extension settings, clear an invalid app folder and restart Claude. You can change the folder, disable the extension or uninstall it there too. Check for an existing Hypervibe connection before adding another. **Claude keeps its own copy.** After a tray update, use **Connect or update…** to offer Claude the new extension.

## Check a project from the rocket menu

With Git available, click **Choose project…** (or **Project** with the current name) and select a trusted checkout containing `.hypervibe/spec.json`. This starts a status check. Claude keeps its own folder choice. Check the app and environment in Claude before approving changes. **Environment** temporarily changes the tray environment. Windows remembers the folder in your profile. Reopening the app restores the default environment. **Refresh** runs a new check. **Quit Hypervibe** stops the check and exits.

The tray follows the Mac companion's [environment rules](../../docs/macos-companion-design.md#refresh-and-action-boundaries). With no primary it opens on production, then the first environment by name. A check can wake a sleeping public service. It runs at startup, on selection and on manual refresh. There is no background polling.

- **Web responding** reports the public HTTP check at the displayed local time. A missing check is unavailable. A worker-only project has no public web check.
- **Verified** describes the selected environment's saved hosting connection. It does not verify the current Windows cloud login. The tray uses the CLI's existing local state and makes no deployment requests. It signs in or out only when you choose that row.
- **Signed in as …** names the account this project chose on this computer, with **Sign out of <cloud>** under it. When that account is signed out the menu offers **Sign in to <cloud>…** instead, which opens the cloud's sign-in page in the browser. Being signed out is not a warning: checks keep running with the deployment's own access. A project with no chosen account shows neither row.
- The deploy line uses recent runs for the selected environment. Recent GitHub activity can add a newer deployment and the latest repository merge. Partial history means a source could not be read.

To remove Hypervibe, quit the tray and use **Windows Settings → Apps → Installed apps → Hypervibe → Uninstall** or delete the portable folder. Remove the extension separately in Claude. Uninstalling the app leaves your projects, shared Hypervibe account data and cloud resources in place.

Maintainers can prepare a [Microsoft Store submission](installer/STORE.md) or a [signed direct download](installer/README.md).

## Build from source

Use Go 1.25 or newer, Git, Node matching [the repository version](../../.node-version) and npm. Windows builds use the system tar utility. Linux and macOS cross-builds use zip and unzip. From the repository root run

```sh
npm ci --ignore-scripts
node apps/windows/build.mjs
```

The build writes `build/windows/Hypervibe-windows-x64.zip`. It checks the official Node archive against its published SHA-256 and uses the locked production dependencies. It extracts both the app and the extension and checks the CLI, tool discovery and project selection. Cross-build smoke checks use the host Node and native libraries in disposable copies.

To exercise the companion contract and an isolated local repository with the actual CLI, run

```sh
node node_modules/typescript/bin/tsc -p tsconfig.build.json
cd apps/windows
go test ./...
go vet ./...
```

On a supported development host with a C compiler, also run `go test -race ./...`. Before release, check on Windows x64 with Claude Desktop and no developer tools. Try **Later**, reopen the app, use **Connect or update…**, cancel in Claude and retry. Verify the chat check above, then disable the extension and confirm the tools disappear. Test **Install from file…** without a file association. With an existing project, try a folder with spaces, cancel the picker, change environment while checking, verify the target and time, then quit during a refresh. Check that there is no console window and no leftover tray child process.
