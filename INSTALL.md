# Installing RichPad

RichPad is a small native app. There are two ways to get it running: run the
prebuilt Windows executable, or build it yourself from source (Windows or
Linux).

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
sudo pacman -S webkit2gtk-4.1 base-devel curl wget file libxdo \
  openssl appindicator-gtk3 librsvg
```

### 2. Install Rust

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

### 3. Build and run

```bash
cd src-tauri
cargo build --release
```

The executable is written to `src-tauri/target/release/richpad2`. Run it with:

```bash
./target/release/richpad2
```

To bundle a proper `.deb` / `.AppImage` / `.rpm` package instead, install the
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
