#!/usr/bin/env bash
# MRK-174: vydá verzi Jarvise pro PC (GitHub Release desktop-v<verze>) a posune kanál `desktop-latest`,
# ze kterého si aplikace stahuje latest.json. Pořadí: nejdřív verze, pak latest.json – manifest nikdy
# neukazuje na soubor, který ještě neexistuje. Spouští jen workflow Desktop agent na push do main.
# Použití: publish-release.sh <verze> <složka s výstupem release-manifest.mjs>; potřebuje GH_TOKEN a REPO.
set -euo pipefail

version="$1"
dir="$2"
exe="$dir/Jarvis-pro-PC_${version}_x64-setup.exe"
target="${GITHUB_SHA:?}"

gh release create "desktop-v$version" "$exe" "$exe.sig" \
  --repo "$REPO" --target "$target" --latest=false \
  --title "Jarvis pro PC $version" \
  --notes "Automatické vydání z main (${target:0:7}). Aplikace se aktualizuje sama; ruční instalace: soubor .exe níže."

if ! gh release view desktop-latest --repo "$REPO" >/dev/null 2>&1; then
  gh release create desktop-latest --repo "$REPO" --target "$target" --prerelease --latest=false \
    --title "Jarvis pro PC – nejnovější verze" \
    --notes "Aktualizační kanál aplikace Jarvis pro PC (latest.json) a stálý odkaz na nejnovější instalátor Jarvis-pro-PC-setup.exe."
fi

cp "$exe" "$dir/Jarvis-pro-PC-setup.exe"
gh release upload desktop-latest "$dir/latest.json" "$dir/Jarvis-pro-PC-setup.exe" --repo "$REPO" --clobber
echo "Vydáno: Jarvis pro PC $version"
