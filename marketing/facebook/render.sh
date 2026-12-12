#!/bin/bash
# Render the Facebook art (PT-BR) from fb.html with headless Chrome.
#   bash marketing/facebook/render.sh            # all
#   bash marketing/facebook/render.sh hero pets  # some
# Output: out/<id>.png — posts 1080x1350, cover 1640x924.
# Captures come from mobile/store/app-store-v4/shots/pt; fonts from mobile/node_modules.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
v4="$root/mobile/store/app-store-v4"
gf="$root/mobile/node_modules/@expo-google-fonts"
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
ARTS=("$@"); [ ${#ARTS[@]} -gt 0 ] || ARTS=(hero lists calendar money pets care roof casa games utilities cover)
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cp "$here/fb.html" "$tmp/"
mkdir -p "$tmp/fonts" "$tmp/assets" "$here/out"
cp -R "$v4/shots/pt" "$tmp/shots"
cp "$v4/assets/icon.png" "$tmp/assets/"
cp "$gf/nunito/800ExtraBold/Nunito_800ExtraBold.ttf" "$tmp/fonts/nunito-800.ttf"
cp "$gf/hanken-grotesk/400Regular/HankenGrotesk_400Regular.ttf" "$tmp/fonts/hanken-400.ttf"
cp "$gf/hanken-grotesk/600SemiBold/HankenGrotesk_600SemiBold.ttf" "$tmp/fonts/hanken-600.ttf"
for id in "${ARTS[@]}"; do
  if [ "$id" = cover ]; then size=820,462; elif [ "$id" = story ]; then size=540,960; else size=540,675; fi
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
    --allow-file-access-from-files --virtual-time-budget=3000 --window-size=$size \
    --screenshot="$here/out/$id.png" "file://$tmp/fb.html?art=$id" >/dev/null 2>&1
  echo "out/$id.png"
done
