#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
file=RichPad-linux-x86_64.sh
bin=src-tauri/target/release/richpad2
[[ $(uname -sm) == 'Linux x86_64' && -x $bin ]]
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cp "$bin" "$tmp/richpad"
cp src-tauri/icons/128x128.png "$tmp/richpad.png"
tar -C "$tmp" -czf "$tmp/payload" richpad richpad.png
hash=$(sha256sum "$tmp/payload" | cut -d' ' -f1)
sed "s/^payload_sha=.*/payload_sha=$hash/" linux/install.sh > "$file"
base64 "$tmp/payload" >> "$file"
chmod +x "$file"
sha256sum "$file" > "$file.sha256"
