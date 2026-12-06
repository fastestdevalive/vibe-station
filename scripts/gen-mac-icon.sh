#!/usr/bin/env bash
# Regenerate the desktop (Tauri) app icons from the vector glyph.
#
# Source: web-ui/assets-src/icon-source-flat.svg (64x64 viewBox, white glyph).
# Output: desktop/src-tauri/icons/{icon.icns,icon.png,128x128.png,128x128@2x.png,32x32.png}
#
# Follows Apple's macOS icon grid: 1024 canvas, transparent margin, 824x824
# continuous-corner plate (superellipse, ~185px corners) centred, soft drop
# shadow below, the glyph re-drawn from the vector at every size (no bitmap
# upscaling). Every PNG is rendered straight from the SVG at its own size.
#
# Needs: rsvg-convert (brew install librsvg), awk, iconutil (macOS).
# tray-icon.png and icon.ico are NOT touched.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/web-ui/assets-src/icon-source-flat.svg"
OUT="$ROOT/desktop/src-tauri/icons"
command -v rsvg-convert >/dev/null || { echo "rsvg-convert not found (brew install librsvg)" >&2; exit 1; }
command -v iconutil >/dev/null || { echo "iconutil not found (macOS only)" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Continuous-corner plate: superellipse |x/a|^n + |y/a|^n = 1, n=5, a=412,
# centred at 512,512 (Apple's 824px icon body on the 1024 grid).
PLATE="$(awk 'BEGIN {
  n = 5; a = 412; c = 512; N = 720; pi = atan2(0, -1)
  for (i = 0; i < N; i++) {
    t = 2 * pi * i / N; ct = cos(t); st = sin(t)
    x = c + a * (ct < 0 ? -1 : 1) * (ct < 0 ? -ct : ct) ^ (2 / n)
    y = c + a * (st < 0 ? -1 : 1) * (st < 0 ? -st : st) ^ (2 / n)
    printf "%s%.2f,%.2f ", (i ? "L" : "M"), x, y
  }
  printf "Z"
}')"

# Glyph = everything inside the source <svg> element. Its bbox in the 64-unit
# viewBox is x 8..59.5, y 14.5..49.5 (centre 33.75,32); scale 10 makes it
# ~515px wide (~62% of the plate), centred on the plate.
GLYPH="$(awk '/<\/svg>/ { inside = 0 } inside { print } /<svg[ >]/ { inside = 1 }' "$SRC")"
[ -n "$GLYPH" ] || { echo "no glyph content found in $SRC" >&2; exit 1; }

cat >"$WORK/master.svg" <<EOF
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="plate" x1="0" y1="100" x2="0" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#262626"/>
      <stop offset="1" stop-color="#0c0c0c"/>
    </linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="12"/>
      <feOffset dy="10"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.28"/></feComponentTransfer>
    </filter>
    <clipPath id="clip"><path d="$PLATE"/></clipPath>
  </defs>
  <path d="$PLATE" fill="#000" filter="url(#shadow)"/>
  <path d="$PLATE" fill="url(#plate)"/>
  <!-- hairline inner edge so the dark plate reads on dark Docks -->
  <path d="$PLATE" fill="none" stroke="#ffffff" stroke-opacity="0.10" stroke-width="4" clip-path="url(#clip)"/>
  <g transform="translate(174.5 192) scale(10)" fill="none">
$GLYPH
  </g>
</svg>
EOF

render() { rsvg-convert -w "$1" -h "$1" -o "$2" "$WORK/master.svg"; }

ICONSET="$WORK/icon.iconset"
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  render "$s" "$ICONSET/icon_${s}x${s}.png"
  render $((s * 2)) "$ICONSET/icon_${s}x${s}@2x.png"
done
iconutil -c icns -o "$OUT/icon.icns" "$ICONSET"

render 512 "$OUT/icon.png"
render 256 "$OUT/128x128@2x.png"
render 128 "$OUT/128x128.png"
render 32 "$OUT/32x32.png"

[ -n "${KEEP_MASTER:-}" ] && { cp "$WORK/master.svg" "$KEEP_MASTER.svg"; render 1024 "$KEEP_MASTER.png"; }
echo "Wrote icons to $OUT"
