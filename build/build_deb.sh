#!/usr/bin/env bash
# Сборка .deb для webai-agent (Linux amd64)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
BIN="$ROOT/bin"
VER="1.2.2"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/DEBIAN" "$STAGE/usr/bin" "$STAGE/usr/share/doc/webai-agent"

cat > "$STAGE/DEBIAN/control" <<EOF
Package: webai-agent
Version: $VER
Section: utils
Priority: optional
Architecture: amd64
Maintainer: WebAI Agent Bridge <local@localhost>
Depends: libc6 (>= 2.17)
Recommends: google-chrome-stable | chromium-browser | chromium
Description: Консольный агент для управления веб-ИИ через браузерное расширение
 WebAI Agent Bridge — WebSocket-сервер и консоль REPL. Передаёт промты
 в chat.deepseek.com (и другие веб-ИИ) через расширение Chrome,
 парсит ответы, выполняет действия: exec/read/write/edit/sleep/ask.
Installed-Size: $(du -sk "$BIN/webai-agent" | cut -f1)
EOF

install -m 755 "$BIN/webai-agent" "$STAGE/usr/bin/webai-agent"
install -m 644 "$ROOT/README.md" "$STAGE/usr/share/doc/webai-agent/README.md"
cat > "$STAGE/usr/share/doc/webai-agent/copyright" <<EOF
WebAI Agent Bridge $VER
MIT-style: используйте на свой риск. Команды ИИ выполняются на вашей машине.
EOF

dpkg-deb --build --root-owner-group "$STAGE" "$BIN/webai-agent_${VER}_amd64.deb"
echo "[deb] готово: $BIN/webai-agent_${VER}_amd64.deb"
dpkg-deb --info "$BIN/webai-agent_${VER}_amd64.deb" | head -20
