#!/bin/sh
set -eu

root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$root"

app="$root/dist/Run, Hot-Dog!.app"
contents="$app/Contents"
resources="$contents/Resources"

if [ ! -f node_modules/ws/package.json ]; then
    printf '%s\n' 'Установите зависимости проекта командой npm ci.' >&2
    exit 1
fi

launcher="$(mktemp "${TMPDIR:-/tmp}/run-hot-dog.XXXXXXXX")"
trap 'rm -f "$launcher"' EXIT
trap 'exit 1' HUP INT TERM

xcrun clang -fobjc-arc -mmacosx-version-min=13.3 -arch arm64 -arch x86_64 \
    -framework Cocoa -framework WebKit macos/RunHotDog.m -o "$launcher"

mkdir -p "$resources/client" "$resources/server" "$resources/node_modules/ws"
cp run-hot-dog.html "$resources/"
cp client/*.js client/*.css "$resources/client/"
cp server/*.js server/*.json "$resources/server/"
ditto assets "$resources/assets"
ditto node_modules/ws "$resources/node_modules/ws"
install -m 755 "$launcher" "$contents/MacOS/RunHotDog"
plutil -replace NSLocalNetworkUsageDescription -string \
    'Run, Hot-Dog! uses your local network to connect players in multiplayer rooms.' "$contents/Info.plist"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
