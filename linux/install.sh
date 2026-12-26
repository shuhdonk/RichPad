#!/usr/bin/env bash
# RichPad user installer. package.sh appends the app and icon below.
set -euo pipefail
payload_sha=unpacked
fail() { printf 'RichPad: %s\n' "$*" >&2; exit 1; }
[[ $(uname -sm) == 'Linux x86_64' ]] || fail 'This download requires x86-64 Linux.'
(( EUID != 0 )) || fail 'Run as your own user, without sudo.'
base="$HOME/.local/lib/richpad"
data="${XDG_DATA_HOME:-$HOME/.local/share}"
apps="$data/applications"
icons="$data/icons/hicolor/128x128/apps"
launcher="$apps/richpad.desktop"
# Avoid desktop-entry escape sequences and field expansions in the executable path.
[[ "$HOME" == /* && "$data" == /* && "$HOME" != *[!a-zA-Z0-9_./\ -]* ]] || fail 'Use an absolute home path with letters, digits, spaces, dot, hyphen or underscore.'
if [[ -e "$launcher" ]] && ! grep -Eq '^Exec="?(/usr/local/bin/richpad|[^ ]*/richpad|.*[.]local/lib/richpad/richpad)"? %F$' "$launcher"; then
  fail "Existing launcher is not managed by this installer: $launcher"
fi
if [[ -e "$base/richpad" && ! -f "$base/.installed" ]]; then fail "Existing unmanaged file: $base/richpad"; fi
mkdir -p "$base" "$apps" "$icons"
tmp=$(mktemp -d "$base/.stage.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
if [[ $payload_sha == unpacked ]]; then
  src="$(cd "$(dirname "$0")/../src-tauri" && pwd)"
  [[ -f "$src/target/release/richpad2" ]] || fail 'Build RichPad first or download the packaged installer from Releases.'
  cp "$src/target/release/richpad2" "$tmp/richpad"
  cp "$src/icons/128x128.png" "$tmp/richpad.png"
else
  sed '1,/^# PAYLOAD$/d' "$0" | base64 -d > "$tmp/payload"
  (cd "$tmp" && echo "$payload_sha  payload" | sha256sum -c -) || fail 'Corrupt download. Download it again.'
  tar -xzf "$tmp/payload" -C "$tmp" -- richpad richpad.png
fi
chmod 755 "$tmp/richpad"
if ! ldd "$tmp/richpad" > "$tmp/libs" 2>&1 || grep -q 'not found' "$tmp/libs"; then
  cat "$tmp/libs" >&2
  fail 'Missing runtime libraries. See https://github.com/shuhdonk/RichPad/blob/main/INSTALL.md#linux-quick-install'
fi
cat > "$tmp/richpad.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=RichPad
GenericName=Text Editor
Comment=Edit text and HTML in tabs
Exec="$base/richpad" %F
Icon=richpad
Terminal=false
Categories=Utility;TextEditor;
MimeType=text/plain;text/markdown;text/html;
Keywords=text;editor;notes;notepad;markdown;
EOF
if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$tmp/richpad.desktop"; fi
if [[ -f "$launcher" && ! -f "$launcher.before-richpad" ]] && ! grep -Fq "$base/richpad" "$launcher"; then
  cp -n "$launcher" "$launcher.before-richpad"
fi
install -m644 "$tmp/richpad.png" "$icons/richpad.png"
touch "$base/.installed"
mv -fT "$tmp/richpad" "$base/richpad"
install -m644 "$tmp/richpad.desktop" "$launcher"
if command -v update-desktop-database >/dev/null; then update-desktop-database "$apps" || true; fi
if command -v kbuildsycoca6 >/dev/null; then kbuildsycoca6 --noincremental || true; fi
echo 'RichPad installed. Search your application menu for RichPad.'
echo 'KDE: right-click RichPad and choose Add to Favorites.'
exit 0
# PAYLOAD
