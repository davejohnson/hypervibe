# Hypervibe for Windows

This unsigned x64 preview checks one project from the Windows notification area. It includes the Go tray app and the same Hypervibe CLI used by the rest of the project. You do not need to install Node or Go to use the ZIP.

## Try it

Each GitHub release carries `Hypervibe-<version>-windows-x64-preview.zip` with a SHA-256 checksum beside it. It is unsigned, so Windows SmartScreen asks before the first run.

1. On a Windows x64 machine with Git available, extract the entire ZIP to your own folder. Keep the files together.
2. Open **Hypervibe.exe**. Choose the root of a trusted Git checkout containing `.hypervibe/spec.json`. On first use the folder picker appears before the tray icon.
3. Click the rocket in the notification area, including the hidden icons menu if necessary. **Project** changes folders. **Environment** temporarily changes the environment. The folder is remembered in `%APPDATA%\Hypervibe\project.txt`. Reopening the app restores the default environment.
4. Choose **Refresh** for a new check. **Quit Hypervibe** stops the check and exits.

The tray follows the Mac companion's [environment rules](../../docs/macos-companion-design.md#refresh-and-action-boundaries). With no primary it opens on production, then the first environment by name. A check can wake a sleeping public service. It runs at startup, on selection and on manual refresh. There is no background polling.

- **Web responding** reports the public HTTP check at the displayed local time. A missing check is unavailable. A worker-only project has no public web check.
- **Verified** describes the selected environment's saved hosting connection. It does not verify the current Windows cloud login. The tray uses the CLI's existing local state and makes no deployment requests. It signs in or out only when you choose that row.
- **Signed in as …** names the account this project chose on this computer, with **Sign out of <cloud>** under it. When that account is signed out the menu offers **Sign in to <cloud>…** instead, which opens the cloud's sign-in page in the browser. Being signed out is not a warning: checks keep running with the deployment's own access. A project with no chosen account shows neither row.
- The deploy line uses recent runs for the selected environment. Recent GitHub activity can add a newer deployment and the latest repository merge. Partial history means a source could not be read.

This preview has no installer or automatic updater. Windows launch, folder picking, menu behavior and an actual cloud-connected project need native validation before release. To remove the preview, quit and delete the extracted folder and the saved project path. Leave your Hypervibe project and CLI data in place.

## Build from source

Use Go 1.25 or newer, Git, Node matching [the repository version](../../.node-version) and npm. Windows builds use the system tar utility. Linux and macOS cross-builds use zip and unzip. From the repository root run

```sh
npm ci --ignore-scripts
node apps/windows/build.mjs
```

The build writes `build/windows/Hypervibe-windows-x64.zip`. It checks the official Node archive against its published SHA-256, uses the locked production dependencies and verifies the extracted server starts. Cross-build smoke checks use the host Node and native libraries in a disposable copy.

To exercise the companion contract and an isolated local repository with the actual CLI, run

```sh
node node_modules/typescript/bin/tsc -p tsconfig.build.json
cd apps/windows
go test ./...
go vet ./...
```

On a supported development host with a C compiler, also run `go test -race ./...`. For a native check, try a folder with spaces, cancel the picker, change environment while checking, verify the selected target and time, then quit during a refresh. Check that there is no console window and no leftover Hypervibe child process.
