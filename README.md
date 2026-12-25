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
- **Faithful plain text** — `.txt`/`.md`/`.log` files open in a layout that
  preserves leading spaces, tabs and indentation exactly, and saving writes your
  current edits back as plain text. (A tab only becomes rich text — and would
  save HTML — if you paste web content or use the formatting toolbar on it.)
- **Web content** — `.html` files and pasted web pages render as rich text.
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

A prebuilt Windows executable is in the [`dist/`](dist) folder — see
[INSTALL.md](INSTALL.md) for step-by-step instructions for Windows and Linux.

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

## Project layout

```
RichPad/
├── src/                  # Frontend (plain HTML/CSS/JS, no framework)
│   ├── index.html        # App shell + toolbar
│   ├── main.js           # All editor / tab / color / session logic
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
