# RichPad

A fast, lightweight, local-first tabbed text editor for Windows and Linux.

Notepad in Windows 11 was great for me, super lightweight, tabs, saved tabs
on restart, even unsaved tabs. But it is just plain text and I could not 
find one out there that could do rich text/html etc, so here it is.

RichPad opens plain-text files (`.txt`, `.md`, `.log`, `.csv`, …) and web
content (`.html`, `.htm`) in tabs, preserves formatting when you paste from the
web, and keeps your session (open tabs + unsaved edits) across restarts. It is
built with [Tauri](https://tauri.app) and [Rust](https://www.rust-lang.org),
so it starts in well under a second and uses very little memory.

![RichPad](screenshot/richpad_main.jpg)

## Features

- **Tabbed editing** — open many files at once; each tab shows a `•` when it
  has unsaved changes.
- **Plain text stays plain** — Save writes to the existing file without a
  Save As dialog. Use Save As with an `.html` extension to keep formatting.
  UTF-8 BOM and line endings are preserved. Unsupported encodings are rejected.
- **Selection restoration** — each tab remembers its selection and scroll
  position across restarts, including repeated words and formatted documents.
- **Open from Explorer** — files open in the running window. Reopening an
  unsaved file selects its tab without replacing your edits.
- **Safer saves** — checks for external changes and stages writes before
  replacing the original. Session backups are spaced at least five minutes apart.
- **Web content** — external HTML opens as a sanitized copy. Unsupported
  formatting may be removed; your original stays untouched unless replaced.
  Pasted content is sanitized: `<script>`, `on*` event handlers and
  `javascript:` URLs are stripped before anything is shown.
- **Rich text formatting** — bold, italic, underline, strikethrough, headings,
  paragraphs, bulleted / numbered lists, and horizontal rules.
- **Colors** — a text-color and a highlight-color swatch sit in the toolbar;
  each shows its current color, opens a panel of common swatches plus a custom
  color wheel, and your choice is remembered per tab and across restarts.
- **Font scaling** — `A+` / `A-` buttons resize the editor text.
- **Session persistence** — open tabs and unsaved edits are saved automatically
  and restored when you reopen the app. Five rotating backups are kept, and a
  **Restore backup** button lets you roll back.
- **Native file dialogs** — Open / Save As use the operating system's own file
  picker. Closing a tab with unsaved changes asks for confirmation.

## Download & install

- **Windows:** [RichPad.exe](https://github.com/shuhdonk/RichPad/releases/latest/download/RichPad.exe) or the [`dist/`](dist) folder.
- **Linux (x86-64):** [Download the installer](https://github.com/shuhdonk/RichPad/releases/download/v1.3.0/RichPad-linux-x86_64.sh), then run this in your Downloads folder:

  ```bash
  bash RichPad-linux-x86_64.sh
  ```

Search for **RichPad** in your application menu. No Rust, Git or compilation
needed. See [Linux setup and runtime libraries](INSTALL.md#linux-quick-install)
or [Windows instructions](INSTALL.md#installing-richpad).

## Building from source

Requirements:

- [Rust](https://rustup.rs) (stable)
- The Tauri CLI: `cargo install tauri-cli`
- Node.js 18+ (only if you want the optional dev tooling; the app itself is
  plain HTML/CSS/JS and needs no bundler)
- Linux: the Tauri system dependencies
  (`libwebkit2gtk-4.1-dev`, `build-essential`, `curl`, `wget`, `file`,
  `libxdo-dev`, `libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`)

```bash
# Clone the repo
git clone https://github.com/shuhdonk/RichPad.git
cd RichPad

# Run in development mode (hot reload)
cd src-tauri
cargo tauri dev

# Build a release binary
cargo tauri build
```

The finished executable / installer lands in `src-tauri/target/release/`.

## Testing

Run `cargo test --locked` from `src-tauri`. For the browser checks install
Python Playwright and Chromium (`python -m pip install playwright`, then
`python -m playwright install chromium`). Run each `tests/test_*.py` script
with Python. For the Windows smoke test, close RichPad, build with
`cargo build --locked` in `src-tauri`, then run `python tests/native_smoke.py`
from the repository root. It uses temporary session data and the debug build.

## Project layout

```
RichPad/
├── src/                  # Frontend (plain HTML/CSS/JS, no framework)
│   ├── index.html        # App shell + toolbar
│   ├── editor.js         # Editing, selections, viewport and undo history
│   ├── main.js           # Tabs, formatting, file and session commands
│   └── styles.css        # Dark theme + layout
├── src-tauri/            # Rust backend (Tauri)
│   ├── src/main.rs       # Entry point, window setup
│   ├── src/lib.rs        # File I/O, session persistence, sanitize, dialogs
│   ├── capabilities/     # Tauri v2 permission grants
│   ├── icons/            # App icons
│   ├── Cargo.toml
│   └── tauri.conf.json
├── screenshot/           # README screenshot
├── INSTALL.md            # Install guide (Windows + Linux)
└── LICENSE
```

## How it stores your data

Your session (open tabs + unsaved edits) and backups live in the OS's standard
local-data folder:

- **Windows:** `%LOCALAPPDATA%\RichPad2\`
- **Linux:** `~/.local/share/RichPad2/` (or the XDG data dir)

The app never uploads anything — it is fully offline.

## License

MIT — see [LICENSE](LICENSE).
