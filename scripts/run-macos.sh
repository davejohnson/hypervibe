#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
if [[ "$(uname -s)" != Darwin ]]; then
    echo "Run this on your Mac." >&2
    exit 1
fi
if [[ "$(git symbolic-ref --quiet --short HEAD)" != main ]]; then
    echo "Run this from your main checkout to pull and build Hypervibe." >&2
    exit 1
fi

git pull --ff-only origin main
revision="$(git rev-parse --short HEAD)"
echo "Building Hypervibe $revision"
output="$PWD/build/macos/local"
arch="$(uname -m)"
OUTPUT_DIR="$output" ARCH="$arch" CODESIGN_IDENTITY=- ./scripts/build-macos-installer.sh --app-only

built="$output/work-$arch/Hypervibe.app"
installed="$HOME/Applications/Hypervibe.app"
if [[ ! -e "$installed" && -e /Applications/Hypervibe.app ]]; then
    installed=/Applications/Hypervibe.app
fi
parent="$(dirname "$installed")"
mkdir -p "$parent"
staged="$parent/.Hypervibe-update-$(uuidgen).app"
trap 'rm -rf "$staged"' EXIT
ditto "$built" "$staged"
codesign --verify --deep --strict "$staged"

# A development copy also holds this lock, even without a bundle identifier.
pid="$(cat apps/macos/Sources/HypervibeCompanionCore/CompanionInstanceLock.swift - <<'SWIFT' | swift - "$installed"
import AppKit
let lock = CompanionInstanceLock()
switch try lock.acquire() {
case .acquired:
    lock.release()
    // The updater can wait on this helper, which exits before it starts.
    print(ProcessInfo.processInfo.processIdentifier)
case .alreadyRunning(let owner):
    guard let owner, let app = NSRunningApplication(processIdentifier: owner),
          app.bundleIdentifier == "com.hypervibe.companion",
          app.bundleURL?.path == CommandLine.arguments[1], app.terminate() else {
        FileHandle.standardError.write(Data("Quit the running Hypervibe app and try again.\n".utf8))
        exit(1)
    }
    print(owner)
}
SWIFT
)"

if [[ ! -e "$installed" ]]; then
    mv "$staged" "$installed"
    open "$installed"
else
    version="$(plutil -extract CFBundleShortVersionString raw -o - "$staged/Contents/Info.plist")"
    "$built/Contents/MacOS/hypervibe-updater" "$pid" "$installed" "$staged" "$version" || {
        echo "Could not update $installed. Quit Hypervibe and check write access to $parent." >&2
        exit 1
    }
fi
echo "Opened $installed from $revision"
