#!/usr/bin/env bash
# Полная сборка: иконки, exe/бинарник (bun), zip+crx расширения, deb
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
SRC="$ROOT/src/extension"
CLIENT="$ROOT/src/client"
BIN="$ROOT/bin"
BUILD="$HERE"
mkdir -p "$BIN"

echo "== 1/6 иконки =="
python3 "$BUILD/make_icons.py"

echo "== 2/6 клиент: Windows exe =="
(cd "$CLIENT" && bun build --compile --target=bun-windows-x64 ./main.ts --outfile "$BIN/webai-agent.exe")

echo "== 3/6 клиент: Linux бинарник =="
(cd "$CLIENT" && bun build --compile --target=bun-linux-x64 ./main.ts --outfile "$BIN/webai-agent")
chmod +x "$BIN/webai-agent"

echo "== 4/6 расширение: staging =="
STAGE="$BUILD/ext_stage"
rm -rf "$STAGE" && mkdir -p "$STAGE"
cp "$SRC/manifest.json" "$SRC/background.js" "$SRC/content.js" "$SRC/content.css" \
   "$SRC/popup.html" "$SRC/popup.js" "$SRC/popup.css" "$STAGE/"
cp -r "$SRC/icons" "$STAGE/icons"

echo "== 5/6 расширение: zip + crx =="
python3 "$BUILD/pack_crx.py" "$STAGE" "$BIN/webai-agent.crx" \
  --key "$BUILD/crx_key.pem" --zip "$BIN/webai-agent-extension-unpacked.zip"

echo "== 6/6 .deb =="
bash "$BUILD/build_deb.sh"

cp "$ROOT/README.md" "$BIN/README.md"

echo
ls -la "$BIN"
echo "ГОТОВО: все артефакты в $BIN"
