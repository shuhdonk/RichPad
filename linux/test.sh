#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
sha256sum -c RichPad-linux-x86_64.sh.sha256
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
export HOME="$sandbox/test home" XDG_DATA_HOME="$sandbox/user data" XDG_CONFIG_HOME="$sandbox/config" XDG_CACHE_HOME="$sandbox/cache"
mkdir -p "$HOME" "$XDG_DATA_HOME/RichPad2"
echo keep > "$XDG_DATA_HOME/RichPad2/test-note"
for pass in 1 2; do bash RichPad-linux-x86_64.sh; done
desktop-file-validate "$XDG_DATA_HOME/applications/richpad.desktop"
grep -Fx keep "$XDG_DATA_HOME/RichPad2/test-note"
app="$HOME/.local/lib/richpad/richpad"
cmp "$app" src-tauri/target/release/richpad2
cmp "$XDG_DATA_HOME/icons/hicolor/128x128/apps/richpad.png" src-tauri/icons/128x128.png
head -n -10 RichPad-linux-x86_64.sh > "$sandbox/truncated.sh"
if bash "$sandbox/truncated.sh"; then exit 1; fi
cmp "$app" src-tauri/target/release/richpad2
export LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1
gio launch "$XDG_DATA_HOME/applications/richpad.desktop"
window=$(timeout 35 xdotool search --sync --onlyvisible --name RichPad | head -1)
xdotool getwindowname "$window"
xdotool windowclose "$window"
