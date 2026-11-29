#!/bin/sh
set -eu

root="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
app="$root/dist/Run, Hot-Dog!.app"
"$app/Contents/MacOS/RunHotDog" --unlock-pass
exec /usr/bin/open -a "$app"
