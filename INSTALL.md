# Installing RichPad

Download a prebuilt app for Windows or [Linux x86-64](#linux-quick-install),
or build from source.

---

## Windows — prebuilt executable (easiest)

1. Download [RichPad.exe](https://github.com/shuhdonk/RichPad/releases/latest/download/RichPad.exe).
   To upgrade, close RichPad and replace your old executable in the same location.
   Windows needs the Microsoft Edge WebView2 Runtime.
2. Put it wherever you like (e.g. `C:\Program Files\RichPad\`) and double-click
   it to run. **No installation is required** — it is a single portable
   executable.
3. (Optional) Right-click the exe → **Send to → Desktop (create shortcut)** for
   quick access.

### "Windows protected your PC" (SmartScreen)

Because the executable is not code-signed, Windows SmartScreen may show a blue
warning the first time you run it. Click **More info**, then **Run anyway**.
This only happens once.

### Where your data is stored

Your open tabs, unsaved edits, and session backups are saved to:

```
%LOCALAPPDATA%\RichPad2\
```

That is usually `C:\Users\<you>\AppData\Local\RichPad2\`. You can back this
folder up, or delete it to reset the app.

---

## Linux quick install

1. Close RichPad and [download RichPad-linux-x86_64.sh](https://github.com/shuhdonk/RichPad/releases/download/v1.3.0/RichPad-linux-x86_64.sh).
2. In your file manager, open a terminal in the download folder and run:

   ```bash
   bash RichPad-linux-x86_64.sh
   ```

   Alternatively, if your desktop supports running scripts, mark the download
   executable in **Properties → Permissions** and choose **Run in Terminal**.
3. Search your application menu for **RichPad**. On KDE, right-click it to
   add it to Favorites. Default file associations are up to you.

The script contains the compiled editor and icon. It installs for your account
only, without sudo, Rust or a source checkout. Run it again to reinstall.
A previous `/usr/local/bin/richpad` stays in place; use the menu to launch
this copy. To check the download, get the matching `.sha256` file from
[Releases](https://github.com/shuhdonk/RichPad/releases/tag/v1.3.0) and run
`sha256sum -c RichPad-linux-x86_64.sh.sha256` in the same folder before installing.

### System libraries

Built on Ubuntu 24.04 for x86-64 Linux, not ARM. The app uses your system's
WebKitGTK 4.1 and GTK 3. If the installer lists missing libraries, install the
runtime packages and try again:

```bash
# CachyOS / Arch
sudo pacman -S --needed webkit2gtk-4.1 gtk3 librsvg

# Ubuntu 24.04
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0t64 librsvg2-2
```

Other distributions or older systems may have incompatible library versions.
If you see a GLIBC version error, build from source below instead of replacing
system libraries.

### Uninstall the user installation

Close RichPad, then run these commands in Bash. Your tabs and backups are kept.

```bash
data="${XDG_DATA_HOME:-$HOME/.local/share}"
launcher="$data/applications/richpad.desktop"
rm -f -- "$HOME/.local/lib/richpad/richpad" "$HOME/.local/lib/richpad/.installed"
rm -f -- "$launcher" "$data/icons/hicolor/128x128/apps/richpad.png"
if [ -f "$launcher.before-richpad" ]; then mv "$launcher.before-richpad" "$launcher"; fi
```

## Linux — build from source

RichPad uses the system WebKitGTK for rendering, so on Linux you need the
Tauri system dependencies plus the Rust toolchain.

### 1. Install the dependencies

**Debian / Ubuntu:**

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

**Fedora:**

```bash
sudo dnf install webkit2gtk4.1-devel gcc-c++ curl wget file libxdo-devel \
  openssl-devel libayatana-appindicator-gtk3-devel librsvg2-devel
```

**Arch:**

```bash
sudo pacman -S webkit2gtk-4.1 base-devel curl wget file xdotool \
  openssl libayatana-appindicator librsvg
```

### 2. Install Rust

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

### 3. Build and run

```bash
cd src-tauri
cargo build --release --locked
```

The executable is written to `src-tauri/target/release/richpad2`. Run it with:

```bash
./target/release/richpad2
```

To install your local build in the application menu, run `bash ../linux/install.sh`
from `src-tauri`.

To bundle a `.deb` / `.AppImage` / `.rpm` package instead, install the
Tauri CLI (`cargo install tauri-cli`) and run `cargo tauri build` from the
`src-tauri` folder; the packages land in `src-tauri/target/release/bundle/`.

### Where your data is stored (Linux)

```
~/.local/share/RichPad2/
```

(or the directory named by your XDG data dir).

---

## Notes

- **Offline only.** RichPad never uploads your files or session anywhere.
- **Plain text safety.** Save writes text files as UTF-8 plain text even after
  formatting. To retain rich formatting on disk, use Save As and select an
  `.html` filename. If the file has changed externally, save a separate copy.
