#!/usr/bin/env bash
#
# Regenerate the OS icon set from assets/crab-icon.svg.
#
# Two steps, because `tauri icon` wants a square PNG and will not rasterise an
# SVG itself: render the artwork at 1024, then let Tauri derive every size,
# the .ico and the .icns from it.
#
# The rasteriser is whatever is on the machine. rsvg-convert is preferred - it is
# a one-line install and needs no GUI - but Chrome is on every Mac that develops
# this app, and rendering an <img src="...svg"> in headless Chrome produces the
# same result. Neither is a dependency of the app; this script is run by hand
# when the artwork changes, not by the build.

set -euo pipefail

cd "$(dirname "$0")/.."

SRC="assets/crab-icon.svg"
WORK="$(mktemp -d)"
PNG="$WORK/icon-1024.png"
trap 'rm -rf "$WORK"' EXIT

if command -v rsvg-convert >/dev/null 2>&1; then
  echo "==> rendering $SRC with rsvg-convert"
  rsvg-convert -w 1024 -h 1024 "$SRC" -o "$PNG"
elif [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]; then
  echo "==> rendering $SRC with headless Chrome"
  cp "$SRC" "$WORK/icon.svg"
  # A transparent page holding nothing but the artwork at its final size, so the
  # screenshot is the artwork rather than a scaled screenshot of a web page.
  cat > "$WORK/page.html" <<'HTML'
<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}img{display:block}</style>
<img src="icon.svg" width="1024" height="1024">
HTML
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --headless --disable-gpu --force-device-scale-factor=1 \
    --default-background-color=00000000 --hide-scrollbars \
    --screenshot="$PNG" --window-size=1024,1024 \
    "file://$WORK/page.html" 2>/dev/null
else
  echo "No SVG rasteriser found. Install one:" >&2
  echo "  brew install librsvg      # provides rsvg-convert" >&2
  exit 1
fi

echo "==> generating the icon set"
npx tauri icon "$PNG" --output src-tauri/icons

# Desktop only. `tauri icon` always writes the mobile sets, and leaving a few
# hundred kilobytes of Android and iOS launcher icons in the tree would suggest
# this app targets platforms it has no code for.
rm -rf src-tauri/icons/android src-tauri/icons/ios

echo "==> done; review the diff in src-tauri/icons"
