#!/bin/sh
set -eu

root="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
app="$root/dist/Pryg-Skok.app"
"$app/Contents/MacOS/Pryg-Skok" --unlock-pass
exec /usr/bin/open -a "$app"
