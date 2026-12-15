#!/bin/bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MACOS_ROOT="$ROOT/apps/macos"
OUTPUT_DIR="${OUTPUT_DIR:-$ROOT/build/macos}"
REPOSITORY_NODE_VERSION="$(tr -d '[:space:]' < "$ROOT/.node-version")"
BUILD_NUMBER="${BUILD_NUMBER:-1}"
CODESIGN_IDENTITY="${CODESIGN_IDENTITY:--}"
NODE_ENTITLEMENTS="$MACOS_ROOT/Distribution/BundledNode.entitlements"
HOST_ARCH="$(uname -m)"
ARCH="${ARCH:-$HOST_ARCH}"

if [[ ! "$REPOSITORY_NODE_VERSION" =~ ^[1-9][0-9]*(\.[0-9]+){0,2}$ ]]; then
    echo "The repository .node-version must contain a concrete major, minor, or patch release; got '$REPOSITORY_NODE_VERSION'." >&2
    exit 2
fi

if [ "$ARCH" != "$HOST_ARCH" ]; then
    echo "Cross-architecture packaging is not supported yet. Build $ARCH on a $ARCH Mac." >&2
    exit 2
fi

case "$ARCH" in
    arm64)
        NODE_ARCH="arm64"
        ;;
    x86_64)
        NODE_ARCH="x64"
        ;;
    *)
        echo "Unsupported macOS architecture: $ARCH" >&2
        exit 2
        ;;
esac

download() {
    curl --fail --location --silent --show-error --proto '=https' --connect-timeout 15 --max-time 300 "$@"
}

# Resolve a major or minor once, then fetch both files from that exact release.
if [ -z "${NODE_VERSION:-}" ]; then
    NODE_VERSION="$REPOSITORY_NODE_VERSION"
    if [[ "$NODE_VERSION" != *.*.* ]]; then
        NODE_VERSION="$(download https://nodejs.org/dist/index.tab | awk -v prefix="v$REPOSITORY_NODE_VERSION." '
            !version && index($1, prefix) == 1 && $1 ~ /^v[0-9]+\.[0-9]+\.[0-9]+$/ { version = substr($1, 2) }
            END { print version }
        ')"
    fi
fi
if [[ ! "$NODE_VERSION" =~ ^[1-9][0-9]*\.[0-9]+\.[0-9]+$ ]] ||
    [[ "$NODE_VERSION" != "$REPOSITORY_NODE_VERSION" && "$NODE_VERSION" != "$REPOSITORY_NODE_VERSION".* ]]; then
    echo "Expected an exact Node.js release matching .node-version ($REPOSITORY_NODE_VERSION), got '$NODE_VERSION'." >&2
    exit 2
fi

if [[ "$OUTPUT_DIR" != /* ]]; then OUTPUT_DIR="$PWD/$OUTPUT_DIR"; fi
WORK_DIR="$OUTPUT_DIR/work-$ARCH"
APP="$WORK_DIR/Hypervibe.app"
CONTENTS="$APP/Contents"
RESOURCES="$CONTENTS/Resources"
SERVER_STAGE="$WORK_DIR/server"
NODE_ARCHIVE_NAME="node-v$NODE_VERSION-darwin-$NODE_ARCH.tar.gz"
NODE_ARCHIVE="$WORK_DIR/$NODE_ARCHIVE_NAME"
NODE_SHASUMS="$WORK_DIR/node-v$NODE_VERSION-SHASUMS256.txt"
NODE_DIR="$WORK_DIR/node-v$NODE_VERSION-darwin-$NODE_ARCH"

rm -rf "$WORK_DIR"
mkdir -p \
    "$CONTENTS/MacOS" \
    "$RESOURCES/runtime" \
    "$RESOURCES/licenses" \
    "$RESOURCES/server" \
    "$SERVER_STAGE"
export CLANG_MODULE_CACHE_PATH="$WORK_DIR/module-cache"
export SWIFTPM_MODULECACHE_OVERRIDE="$WORK_DIR/module-cache"
mkdir -p "$CLANG_MODULE_CACHE_PATH"

echo "Downloading Node.js v$NODE_VERSION for $NODE_ARCH"
download "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" \
    --output "$NODE_SHASUMS"
NODE_SHA256="$(awk -v archive="$NODE_ARCHIVE_NAME" '$2 == archive { print $1 }' "$NODE_SHASUMS")"
if [[ ! "$NODE_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Node.js v$NODE_VERSION did not publish one SHA-256 digest for $NODE_ARCHIVE_NAME." >&2
    exit 2
fi
download "https://nodejs.org/dist/v$NODE_VERSION/$NODE_ARCHIVE_NAME" \
    --output "$NODE_ARCHIVE"
printf '%s  %s\n' "$NODE_SHA256" "$NODE_ARCHIVE" | shasum -a 256 --check
tar -xzf "$NODE_ARCHIVE" -C "$WORK_DIR"

if [ ! -x "$NODE_DIR/bin/node" ] || [ ! -x "$NODE_DIR/bin/npm" ]; then
    echo "The Node.js archive must contain both node and npm." >&2
    exit 2
fi
export PATH="$NODE_DIR/bin:$PATH"
ACTIVE_NODE_VERSION="$(node -p 'process.versions.node')"
if [ "$ACTIVE_NODE_VERSION" != "$NODE_VERSION" ]; then
    echo "Expected Node.js $NODE_VERSION from the archive, got $ACTIVE_NODE_VERSION." >&2
    exit 2
fi

MCP_VERSION="$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")"
COMPANION_VERSION="${COMPANION_VERSION:-$MCP_VERSION}"
DMG="$OUTPUT_DIR/Hypervibe-$COMPANION_VERSION-$ARCH.dmg"

echo "Building Hypervibe MCP $MCP_VERSION"
# npm ci replaces node_modules. Keep both installs and the build off the user's checkout.
cp "$ROOT/package.json" "$ROOT/package-lock.json" "$ROOT/tsconfig.json" "$ROOT/tsconfig.build.json" "$SERVER_STAGE/"
cp -R "$ROOT/src" "$ROOT/scripts" "$ROOT/skills" "$ROOT/templates" "$SERVER_STAGE/"
npm ci --include=dev --ignore-scripts --prefix "$SERVER_STAGE"
npm run build --prefix "$SERVER_STAGE"

echo "Building macOS Companion $COMPANION_VERSION ($BUILD_NUMBER)"
swift build --package-path "$MACOS_ROOT" -c release --product HypervibeCompanion
swift build --package-path "$MACOS_ROOT" -c release --product HypervibeMCPLauncher
swift build --package-path "$MACOS_ROOT" -c release --product HypervibeCompanionUpdater
SWIFT_BIN_DIR="$(swift build --package-path "$MACOS_ROOT" -c release --show-bin-path)"

echo "Installing production server dependencies with bundled Node.js"
npm ci \
    --omit=dev \
    --ignore-scripts=false \
    --prefix "$SERVER_STAGE"

cp "$SWIFT_BIN_DIR/HypervibeCompanion" "$CONTENTS/MacOS/HypervibeCompanion"
cp "$SWIFT_BIN_DIR/HypervibeMCPLauncher" "$CONTENTS/MacOS/hypervibe-mcp"
cp "$SWIFT_BIN_DIR/HypervibeCompanionUpdater" "$CONTENTS/MacOS/hypervibe-updater"
cp "$NODE_DIR/bin/node" "$RESOURCES/runtime/node"
cp "$NODE_DIR/LICENSE" "$RESOURCES/runtime/LICENSE"
node "$ROOT/scripts/copy-macos-runtime.mjs" \
    "$SERVER_STAGE/dist" "$SERVER_STAGE/node_modules" "$RESOURCES/server" "darwin-$NODE_ARCH"
cp -R "$SERVER_STAGE/skills" "$RESOURCES/server/skills"
cp -R "$SERVER_STAGE/templates" "$RESOURCES/server/templates"
cp "$SERVER_STAGE/package.json" "$SERVER_STAGE/package-lock.json" "$RESOURCES/server/"
cp "$ROOT/LICENSE" "$RESOURCES/licenses/Hypervibe-LICENSE"
cp "$MACOS_ROOT/Distribution/Info.plist" "$CONTENTS/Info.plist"

plutil -replace CFBundleShortVersionString -string "$COMPANION_VERSION" "$CONTENTS/Info.plist"
plutil -replace CFBundleVersion -string "$BUILD_NUMBER" "$CONTENTS/Info.plist"

ICONSET="$WORK_DIR/AppIcon.iconset"
swift "$MACOS_ROOT/Distribution/GenerateAppIcon.swift" "$ICONSET"
iconutil --convert icns --output "$RESOURCES/AppIcon.icns" "$ICONSET"

# Sign nested native dependencies before the executables and app bundle.
while IFS= read -r -d '' candidate; do
    if file "$candidate" | grep -q "Mach-O"; then
        if [ "$CODESIGN_IDENTITY" = "-" ]; then
            if [ "$candidate" = "$RESOURCES/runtime/node" ]; then
                codesign --force --sign - --timestamp=none \
                    --entitlements "$NODE_ENTITLEMENTS" "$candidate"
            else
                codesign --force --sign - --timestamp=none "$candidate"
            fi
        else
            if [ "$candidate" = "$RESOURCES/runtime/node" ]; then
                codesign --force --options runtime --timestamp \
                    --entitlements "$NODE_ENTITLEMENTS" \
                    --sign "$CODESIGN_IDENTITY" "$candidate"
            else
                codesign --force --options runtime --timestamp \
                    --sign "$CODESIGN_IDENTITY" "$candidate"
            fi
        fi
    fi
done < <(find "$RESOURCES" -type f -print0)

if [ "$CODESIGN_IDENTITY" = "-" ]; then
    codesign --force --sign - --timestamp=none "$CONTENTS/MacOS/hypervibe-mcp"
    codesign --force --sign - --timestamp=none "$CONTENTS/MacOS/hypervibe-updater"
    codesign --force --sign - --timestamp=none "$CONTENTS/MacOS/HypervibeCompanion"
    codesign --force --sign - --timestamp=none "$APP"
else
    codesign --force --options runtime --timestamp \
        --sign "$CODESIGN_IDENTITY" "$CONTENTS/MacOS/hypervibe-mcp"
    codesign --force --options runtime --timestamp \
        --sign "$CODESIGN_IDENTITY" "$CONTENTS/MacOS/hypervibe-updater"
    codesign --force --options runtime --timestamp \
        --sign "$CODESIGN_IDENTITY" "$CONTENTS/MacOS/HypervibeCompanion"
    codesign --force --options runtime --timestamp \
        --sign "$CODESIGN_IDENTITY" "$APP"
fi

node "$SERVER_STAGE/scripts/smoke-macos-mcp.mjs" \
    "$CONTENTS/MacOS/hypervibe-mcp" \
    "$ROOT" \
    "$WORK_DIR/smoke-data" \
    "$MCP_VERSION"

codesign --verify --deep --strict --verbose=2 "$APP"

if [ "${1:-}" = "--app-only" ]; then
    echo "Built $APP"
    exit 0
fi

"$ROOT/scripts/build-macos-dmg.sh" "$APP" "$DMG" "$WORK_DIR"

if [ "$CODESIGN_IDENTITY" != "-" ]; then
    codesign --force --timestamp --sign "$CODESIGN_IDENTITY" "$DMG"
fi

if [ -n "${NOTARY_PROFILE:-}" ]; then
    if [ "$CODESIGN_IDENTITY" = "-" ]; then
        echo "NOTARY_PROFILE requires a Developer ID CODESIGN_IDENTITY." >&2
        exit 2
    fi
    NOTARY_KEYCHAIN_ARGS=()
    if [ -n "${NOTARY_KEYCHAIN:-}" ]; then
        NOTARY_KEYCHAIN_ARGS=(--keychain "$NOTARY_KEYCHAIN")
    fi
    xcrun notarytool submit "$DMG" \
        --keychain-profile "$NOTARY_PROFILE" \
        "${NOTARY_KEYCHAIN_ARGS[@]}" \
        --wait
    xcrun stapler staple "$DMG"
    xcrun stapler validate "$DMG"
    spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG"
fi

echo "Created $DMG"
