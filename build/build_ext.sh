#!/usr/bin/env bash
# Сборка ТОЛЬКО расширения: staging → zip+crx. Без bun compile и deb.
# Быстро, не жрёт память, не трогает бинарники клиента.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
SRC="$ROOT/src/extension"
BIN="$ROOT/bin"
mkdir -p "$BIN"

STAGE="$HERE/ext_stage"
rm -rf "$STAGE" && mkdir -p "$STAGE"
cp "$SRC/manifest.json" "$SRC/background.js" "$SRC/content.js" "$SRC/content.css" \
   "$SRC/popup.html" "$SRC/popup.js" "$SRC/popup.css" "$STAGE/"
cp -r "$SRC/icons" "$STAGE/icons"

python3 "$HERE/pack_crx.py" "$STAGE" "$BIN/webai-agent.crx" \
  --key "$HERE/crx_key.pem" --zip "$BIN/webai-agent-extension-unpacked.zip"

echo "[ext] готово: $BIN/webai-agent.crx, $BIN/webai-agent-extension-unpacked.zip"
