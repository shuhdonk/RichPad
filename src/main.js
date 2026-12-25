// RichPad 2 — frontend.
//
// Owns the tabs and the contenteditable WYSIWYG editor. Talks to the Rust
// core through Tauri `invoke` for everything that touches disk (session
// load/save, file open/save, paste sanitizing). The editor itself is plain
// browser tech: contenteditable + document.execCommand for formatting, so
// rich text is genuinely editable — the thing egui could never do.

// The scaffold has no bundler, so use the global Tauri API object that the
// scaffold injects (window.__TAURI__.core), not an npm module import.
const { invoke } = window.__TAURI__.core;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// A tab is: { name, path, content, dirty, is_rich, plain }
//   content  — what the editor shows (HTML). Plain tabs are a <pre> block.
//   plain    — for plain tabs, the CURRENT plain text (kept in sync on every
//              edit) so saving round-trips the user's edits, not stale text.
//   is_rich  — true only when the content is real rich HTML (from a rich
//              paste or the formatting toolbar). This is an EXPLICIT flag set
//              at those moments, never inferred from the markup: inferring it
//              from tags made the renderer's own <br>/<pre> flip plain tabs to
//              "rich" and corrupt .txt files on save.
let tabs = [];
let active = 0;
let fontScale = 1.0;
let saveTimer = null;

const editor = document.getElementById("editor");
const tabsEl = document.getElementById("tabs");
const statusMsg = document.getElementById("status-msg");
const statusFile = document.getElementById("status-file");

// ---------------------------------------------------------------------------
// Session (with autosave + rolling backups handled in Rust)
// ---------------------------------------------------------------------------

async function loadSession() {
  try {
    const s = await invoke("load_session");
    tabs = s.tabs && s.tabs.length ? s.tabs.map(migrateTab) : [newTabObj(1)];
    active = Math.min(s.active || 0, tabs.length - 1);
    fontScale = s.font_scale || 1.0;
  } catch (e) {
    tabs = [newTabObj(1)];
    active = 0;
  }
  renderTabs();
  showActive();
}

// Migrate tabs saved by older versions: plain tabs must render as a <pre>
// block (spacing preserved) and carry their current plain text.
function migrateTab(t) {
  if (!t.is_rich) {
    // Older plain tabs stored t.plain as the file's ORIGINAL text while
    // t.content held the user's newer edits. The editor content is therefore
    // the fresher source: derive the plain text from it, falling back to
    // t.plain only when content is empty.
    let plainText = htmlToPlainText(t.content || "");
    if (!plainText && typeof t.plain === "string") plainText = t.plain;
    t.plain = plainText;
    t.content = plainToPre(plainText);
  }
  // Old session files predate the color fields; default them so showActive
  // and captureEditor never see undefined.
  if (typeof t.fore_color !== "string") t.fore_color = "";
  if (typeof t.back_color !== "string") t.back_color = "";
  if (typeof t.selection !== "string") t.selection = "";
  // Older sessions stored t.selection as "start:end" offset strings (e.g.
  // "12:30"). The current version stores the selected TEXT instead. Clear any
  // value that looks like an old offset pair so it isn't searched for as
  // literal text (which could match an unrelated "12:30" in the document).
  if (/^\d+:\d+$/.test(t.selection)) t.selection = "";
  return t;
}

function newTabObj(n) {
  return {
    name: n === 1 ? "Untitled" : "Untitled " + n,
    path: null,
    content: "",
    dirty: false,
    is_rich: false,
    plain: "",
    fore_color: "",
    back_color: "",
    selection: "",
  };
}

function sessionObj() {
  return { tabs, active, font_scale: fontScale };
}

function scheduleSave() {
  // Debounce so we don't hit disk on every keystroke. Capture the editor
  // FIRST so the snapshot we save reflects the latest edits (without this,
  // autosave serialized stale content and rich pastes were lost on restart).
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    captureEditor();
    invoke("save_session", { session: sessionObj() }).catch((e) => {
      statusMsg.textContent = "Autosave failed: " + e;
    });
  }, 400);
}

// Flush any pending autosave immediately (used on unload / before close).
function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  captureEditor();
  invoke("save_session", { session: sessionObj() }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

function renderTabs() {
  tabsEl.innerHTML = "";
  tabs.forEach((t, i) => {
    const el = document.createElement("div");
    el.className = "tab" + (i === active ? " active" : "");
    const name = document.createElement("span");
    name.className = "tab-name";
    name.textContent = t.name + (t.dirty ? " •" : "");
    const close = document.createElement("button");
    close.className = "tab-close";
    close.textContent = "\u00d7";
    close.title = "Close tab";
    close.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeTab(i);
    });
    el.appendChild(name);
    el.appendChild(close);
    el.addEventListener("click", () => switchTab(i));
    tabsEl.appendChild(el);
  });
  // Mini "+" tab right after the last tab (matches the egui version).
  const plus = document.createElement("div");
  plus.className = "tab tab-plus";
  plus.title = "New tab (Ctrl+T)";
  plus.textContent = "+";
  plus.addEventListener("click", addTab);
  tabsEl.appendChild(plus);
}

function switchTab(i) {
  if (i === active) return;
  captureEditor();
  active = i;
  showActive();
  renderTabs();
  scheduleSave();
}

// Native confirm (WebView2 swallows window.confirm(), so prompts go through
// the Rust confirm_dialog command). Returns true for Yes.
async function confirmYes(title, message) {
  try {
    return await invoke("confirm_dialog", { title, message });
  } catch (e) {
    return false; // if the dialog fails, default to NOT destructive
  }
}

function closeTab(i) {
  // Capture BEFORE inspecting/closing so the dirty check and the stored
  // content reflect the live editor (closing another tab must not clobber
  // the active tab's unsaved edits).
  captureEditor();
  const t = tabs[i];
  if (t && t.dirty) {
    // Async native dialog; bail out unless the user confirms.
    confirmYes(
      "Unsaved changes",
      "Close \"" + t.name + "\" without saving?\n\nYes = close anyway, No = keep it open."
    ).then((ok) => {
      if (!ok) return;
      // Re-resolve the index NOW: other tabs may have closed while this
      // dialog was open, so the index captured at click time can be stale.
      // Object identity is stable across splices.
      const idx = tabs.indexOf(t);
      if (idx >= 0) doCloseTab(idx);
    });
    return;
  }
  doCloseTab(i);
}

function doCloseTab(i) {
  // Capture the CURRENTLY DISPLAYED tab before switching away, so any edits
  // (including the per-tab swatch colors) made while a close-confirmation
  // dialog was pending aren't lost when showActive() restores the next tab.
  captureEditor();
  tabs.splice(i, 1);
  if (tabs.length === 0) tabs.push(newTabObj(1));
  if (active >= tabs.length) active = tabs.length - 1;
  else if (i < active) active -= 1;
  showActive();
  renderTabs();
  scheduleSave();
}

function addTab() {
  captureEditor();
  const n = tabs.length + 1;
  tabs.push(newTabObj(n));
  active = tabs.length - 1;
  showActive();
  renderTabs();
  scheduleSave();
  editor.focus();
}

// ---------------------------------------------------------------------------
// Editor <-> tab sync
// ---------------------------------------------------------------------------

function captureEditor() {
  const t = tabs[active];
  if (!t) return;
  t.content = editor.innerHTML;
  // Keep the plain text in sync so saving a plain tab writes the USER'S
  // current edits, not the file's original contents.
  if (!t.is_rich) {
    t.plain = htmlToPlainText(editor.innerHTML);
  }
  // Persist the current swatch colors on the tab so they survive a tab
  // switch and a restart (empty string = default).
  t.fore_color = currentFore === "#e8e8e8" ? "" : currentFore;
  t.back_color = currentBack === "transparent" ? "" : currentBack;
  // Persist the current selection's TEXT so it can be re-highlighted when the
  // tab reopens or the app restarts. We store the actual selected text (not
  // fragile offsets) and find it again on restore — robust against the DOM
  // being rewritten (e.g. line breaks changing representation on reload).
  //
  // Only overwrite from a live read when there IS a selection, so a blind read
  // at window teardown (when the selection is already gone) doesn't wipe the
  // value the real-time selectionchange handler just captured.
  const liveSel = currentSelectionText();
  if (liveSel !== "") {
    t.selection = liveSel;
  }
}

// ---------------------------------------------------------------------------
// Selection persistence (text-matching, NOT character offsets)
//
// We remember the ACTUAL selected TEXT (not fragile character offsets) and, on
// reopen, find that text in the editor and select the first match. This is far
// more robust than offsets: it doesn't care whether the app represents line
// breaks as <br>, <div>, or real \n characters, and it doesn't shift when the
// DOM is rewritten (e.g. by migrateTab on load). The tradeoff: if the same text
// appears more than once, the first occurrence is selected — which is correct
// for the common case (e.g. a unique reference number the user wants kept
// highlighted).
//
// t.selection stores the selected text as a plain string (empty = no
// selection). The Rust Tab.selection field holds this string.
// ---------------------------------------------------------------------------

// Return the current selection's TEXT (not offsets), or "" if there is no
// (non-collapsed) selection inside the editor. sel.toString() inserts a real
// \n for line breaks (<br>, block boundaries), which is what selectTextInEditor
// searches for.
function currentSelectionText() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return "";
  const range = sel.getRangeAt(0);
  // Check BOTH endpoints are inside the editor — a range that starts in the
  // editor but ends outside it could otherwise capture stray text.
  if (!editor.contains(range.startContainer)) return "";
  if (!editor.contains(range.endContainer)) return "";
  if (range.collapsed) return ""; // a bare caret is not a selection
  const text = sel.toString();
  // Cap the saved size so a Select-All on a huge file doesn't bloat the
  // session file / every autosave. 10k chars is far more than any real
  // "keep this highlighted" selection needs.
  return text.length > 10000 ? text.slice(0, 10000) : text;
}

// Build the editor's search string the SAME way sel.toString() does: text from
// text nodes, plus a \n for every <br> or block-element boundary. Also return a
// map from each character position in that string back to (text node, offset),
// so a match can be translated to a DOM range. Block boundaries that correspond
// to a newline get a map entry pointing at the boundary so ranges can span them.
function buildSearchableText() {
  const BLOCK = { DIV: 1, P: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
                  LI: 1, TR: 1, BLOCKQUOTE: 1, PRE: 1 };
  let full = "";
  // map[i] = {node, off} for text-node chars; for newline chars introduced by
  // <br>/block boundaries, map[i] = {br: true} (a range can be placed at the
  // boundary by targeting the node before/after).
  const map = [];
  const walker = document.createTreeWalker(
    editor,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
  );
  let node;
  let needNewline = false; // set after a <br> or block close so the next line starts fresh
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.TEXT_NODE) {
      for (let i = 0; i < node.length; i++) {
        full += node.data[i];
        map.push({ node, off: i });
      }
      needNewline = false;
    } else if (node.nodeName === "BR") {
      // A <br> renders as a newline in sel.toString().
      full += "\n";
      map.push({ br: true });
      needNewline = false;
    } else if (BLOCK[node.nodeName]) {
      // Block elements produce a newline boundary in sel.toString(). We add a
      // newline only between blocks (not for the very first / empty ones) to
      // approximate what toString() yields. Mark for the walker to decide.
      // (Simplified: add a newline after each block's content via the next
      // block/text; here we add one before processing a block that follows
      // content.)
      if (full.length > 0 && !needNewline && full[full.length - 1] !== "\n") {
        full += "\n";
        map.push({ br: true });
      }
      needNewline = true;
    }
  }
  return { full, map };
}

// Find `text` in the editor and select the first match. Returns true if a match
// was found and selected. Builds the search string with the same newline
// handling as sel.toString() so multi-line selections can be found, then maps
// the match back onto the underlying text nodes.
function selectTextInEditor(text) {
  if (!text) return false;
  const { full, map } = buildSearchableText();
  if (full.length === 0) return false;
  const idx = full.indexOf(text);
  if (idx < 0) return false; // text not found (e.g. edited away) — select nothing
  const endIdx = idx + text.length;
  // Resolve a character position to a (node, off) pair, skipping over any
  // newline-only map entries by clamping to the nearest real text node.
  const resolve = (charIdx) => {
    if (charIdx >= map.length) {
      const last = nodes_end();
      return last;
    }
    const entry = map[charIdx];
    if (!entry.br) return { node: entry.node, off: entry.off };
    // Newline entry: attach to the end of the previous text node (or the start
    // of the next) so the range boundary is valid.
    // Find the nearest preceding text-node entry.
    for (let i = charIdx - 1; i >= 0; i--) {
      if (!map[i].br) return { node: map[i].node, off: map[i].off + map[i].node.data.length - map[i].off };
    }
    for (let i = charIdx + 1; i < map.length; i++) {
      if (!map[i].br) return { node: map[i].node, off: 0 };
    }
    return null;
  };
  const nodes_end = () => {
    // Fallback: last text node in the editor.
    const w = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let last = null, n;
    while ((n = w.nextNode())) last = n;
    return last ? { node: last, off: last.length } : null;
  };
  const start = resolve(idx);
  const end = resolve(endIdx);
  if (!start || !end) return false;
  const sel = window.getSelection();
  const r = document.createRange();
  try {
    r.setStart(start.node, start.off);
    r.setEnd(end.node, end.off);
  } catch (e) {
    return false;
  }
  sel.removeAllRanges();
  sel.addRange(r);
  editor.focus();
  return true;
}

// Restore the saved selection (the remembered text) into the editor. Leaves the
// user's current selection alone if the text can't be found.
function restoreSelection(text) {
  if (!text || typeof text !== "string") return;
  selectTextInEditor(text);
}

function showActive() {
  const t = tabs[active];
  if (!t) return;
  // Switching tabs replaces the editor content, so any saved selection Range
  // from the previous tab is now detached — discard it.
  savedEditorSelection = null;
  editor.innerHTML = t.content;
  // Plain tabs render inside a <pre> that preserves spacing; rich tabs don't.
  editor.classList.toggle("plain-mode", !t.is_rich);
  applyFontScale();
  statusFile.textContent = t.path || "";
  statusMsg.textContent = t.dirty ? "Unsaved changes" : "Ready";
  // Restore this tab's saved text selection (if any) after the content renders.
  restoreSelection(t.selection);
  // Restore THIS tab's colors (persisted in t.fore_color / t.back_color) so
  // the swatches don't reset to default when you switch tabs. Empty string
  // (old sessions, or never-colored tabs) means the default.
  currentFore = t.fore_color || "#e8e8e8";
  currentBack = t.back_color || "transparent";
  const fc = document.getElementById("fore-color");
  const bc = document.getElementById("back-color");
  if (fc) fc.value = currentFore === "transparent" ? "#000000" : currentFore;
  if (bc) bc.value = currentBack === "transparent" ? "#000000" : currentBack;
  updateSwatches();
}

function markDirty() {
  const t = tabs[active];
  if (!t) return;
  if (!t.dirty) {
    t.dirty = true;
    statusMsg.textContent = "Unsaved changes";
    renderTabs();
  }
  scheduleSave();
}

// Promote a plain tab to rich EXPLICITLY — only called when the user pastes
// HTML or uses the formatting toolbar, never inferred from the markup.
function promoteToRich() {
  const t = tabs[active];
  if (!t || t.is_rich) return;
  // Unwrap the <pre> so the dark code-block styling (black background +
  // horizontal scrollbar) doesn't apply to a tab the user just made rich.
  // Literal newlines inside the pre become <br> so line breaks survive the
  // switch to normal (collapsing) whitespace.
  //
  // Rewriting innerHTML destroys the current selection, so save BOTH ends of
  // the selection (as text offsets within the editor) and restore the full
  // range after — otherwise a color applied right after promotion would hit a
  // collapsed caret and color nothing instead of the user's selected text.
  let html = editor.innerHTML;
  if (/<pre>/i.test(html)) {
    const sel = window.getSelection();
    let startOff = -1, endOff = -1;
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (editor.contains(range.startContainer)) {
        const pre = editor.querySelector("pre");
        const root = pre || editor;
        // Helper: text offset of a (container, offset) point within root.
        const offsetOf = (container, off) => {
          const r = document.createRange();
          r.selectNodeContents(root);
          r.setEnd(container, off);
          return r.toString().length;
        };
        startOff = offsetOf(range.startContainer, range.startOffset);
        endOff = range.collapsed ? startOff : offsetOf(range.endContainer, range.endOffset);
      }
    }
    html = html.replace(/<pre>/gi, "").replace(/<\/pre>/gi, "").replace(/\n/g, "<br>");
    editor.innerHTML = html;
    // Restore the selection at the saved text offsets.
    if (startOff >= 0) {
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      // Collect text nodes once, then map offsets to (node, offset) pairs.
      const nodes = [];
      let node;
      while ((node = walker.nextNode())) nodes.push(node);
      const locate = (off) => {
        let remaining = off;
        for (const n of nodes) {
          if (remaining <= n.length) return { node: n, off: remaining };
          remaining -= n.length;
        }
        return null;
      };
      const start = locate(startOff);
      const end = locate(Math.max(endOff, startOff));
      const s = window.getSelection();
      s.removeAllRanges();
      if (start && end) {
        const r = document.createRange();
        r.setStart(start.node, start.off);
        r.setEnd(end.node, end.off);
        s.addRange(r);
      } else {
        editor.focus();
      }
    }
  }
  t.is_rich = true;
  editor.classList.remove("plain-mode");
}

// ---------------------------------------------------------------------------
// File operations
// ---------------------------------------------------------------------------

async function openFile() {
  captureEditor();
  const path = await invoke("open_file_dialog");
  if (!path) return;
  try {
    const fc = await invoke("read_file", { path });
    const name = path.split(/[\\/]/).pop();
    let tab;
    if (fc.is_html) {
      // Sanitize HTML files too (opening .html must not run embedded scripts).
      tab = {
        name,
        path,
        content: await invoke("sanitize_paste", { html: fc.text }),
        dirty: false,
        is_rich: true,
        plain: null,
        fore_color: "",
        back_color: "",
        selection: "",
      };
    } else {
      // Plain text / Markdown: render as a <pre> block so spacing AND
      // newlines survive; keep the text for faithful saving.
      tab = {
        name,
        path,
        content: plainToPre(fc.text),
        dirty: false,
        is_rich: false,
        plain: fc.text,
        fore_color: "",
        back_color: "",
        selection: "",
      };
    }
    tabs.push(tab);
    active = tabs.length - 1;
    showActive();
    renderTabs();
    scheduleSave();
    statusMsg.textContent = "Opened " + name;
  } catch (e) {
    statusMsg.textContent = "Could not open file: " + e;
  }
}

async function saveActive() {
  const t = tabs[active];
  if (!t) return;
  captureEditor();
  if (!t.path) return saveAs();
  try {
    const out = fileContentsFor(t);
    await invoke("write_file", { path: t.path, contents: out });
    t.dirty = false;
    statusMsg.textContent = "Saved " + t.path;
    renderTabs();
    scheduleSave();
  } catch (e) {
    statusMsg.textContent = "Save failed: " + e;
  }
}

async function saveAs() {
  const t = tabs[active];
  if (!t) return;
  captureEditor();
  const name = t.path ? t.path.split(/[\\/]/).pop() : t.name;
  const path = await invoke("save_file_dialog", { defaultName: name });
  if (!path) {
    statusMsg.textContent = "Save cancelled";
    return;
  }
  const prevPath = t.path;
  t.path = path;
  try {
    const out = fileContentsFor(t);
    await invoke("write_file", { path, contents: out });
    t.dirty = false;
    statusFile.textContent = path;
    statusMsg.textContent = "Saved " + path;
    renderTabs();
    scheduleSave();
  } catch (e) {
    // Restore the old path so a failed Save As doesn't leave the tab pointing
    // at a file it never wrote to.
    t.path = prevPath;
    statusMsg.textContent = "Save failed: " + e;
  }
}

// What bytes to write to disk for a tab. Plain tabs write their CURRENT plain
// text (t.plain, kept in sync on every edit); rich tabs write HTML.
function fileContentsFor(t) {
  if (t.is_rich) return t.content;
  if (typeof t.plain === "string") return t.plain;
  return htmlToPlainText(t.content);
}

async function restoreBackup() {
  const ok = await confirmYes(
    "Restore backup",
    "Restore the most recent automatic backup?\n\nYour current tabs will be replaced."
  );
  if (!ok) return;
  try {
    const s = await invoke("restore_backup");
    if (!s || !s.tabs || !s.tabs.length) {
      statusMsg.textContent = "No backup found to restore";
      return;
    }
    tabs = s.tabs.map(migrateTab);
    active = Math.min(s.active || 0, tabs.length - 1);
    showActive();
    renderTabs();
    // Persist the restored session so it survives a restart (the backup read
    // does not change session.json on its own).
    scheduleSave();
    statusMsg.textContent = "Restored " + tabs.length + " tabs from backup";
  } catch (e) {
    statusMsg.textContent = "Restore failed: " + e;
  }
}

// ---------------------------------------------------------------------------
// Paste (keeps web formatting) — sanitized by the Rust core
// ---------------------------------------------------------------------------

async function pasteRich() {
  editor.focus();
  let html = "";
  let text = "";
  try {
    // Read the clipboard via the browser; HTML flavor first.
    const items = await navigator.clipboard.read();
    for (const item of items) {
      if (item.types.includes("text/html")) {
        const blob = await item.getType("text/html");
        html = await blob.text();
      } else if (item.types.includes("text/plain") && !text) {
        const blob = await item.getType("text/plain");
        text = await blob.text();
      }
      if (html) break;
    }
  } catch (e) {
    // Clipboard API blocked (needs a user gesture / permission). The inline
    // Ctrl+V handler below is the reliable path; tell the user instead of
    // faking a paste.
    statusMsg.textContent = "Use Ctrl+V to paste (clipboard permission needed for the button)";
    return;
  }

  if (html) {
    const clean = await invoke("sanitize_paste", { html });
    promoteToRich();
    document.execCommand("insertHTML", false, clean);
    markDirty();
    statusMsg.textContent = "Pasted with formatting kept";
  } else if (text) {
    document.execCommand("insertText", false, text);
    markDirty();
    statusMsg.textContent = "Pasted plain text";
  } else {
    statusMsg.textContent = "Clipboard is empty";
  }
}

// ---------------------------------------------------------------------------
// Formatting toolbar
// ---------------------------------------------------------------------------

function runCommand(cmd, val) {
  editor.focus();
  if (cmd === "formatBlock") {
    document.execCommand("formatBlock", false, "<" + val + ">");
  } else {
    document.execCommand(cmd, false, val || null);
  }
  // Using the formatting toolbar means the user wants rich output.
  promoteToRich();
  markDirty();
}

document.querySelectorAll("#toolbar [data-cmd]").forEach((btn) => {
  btn.addEventListener("click", () => runCommand(btn.dataset.cmd, btn.dataset.val));
});

// --- Color application ---------------------------------------------------
// Colors are applied with execCommand, which wraps the user's SELECTION in a
// <span style="color:..."> that lives in editor.innerHTML and is therefore
// persisted with the tab. We must NOT set editor.style.color/backgroundColor:
// that recolors the WHOLE editor (not the selection), is not stored in
// innerHTML (so it vanishes on reload), and leaks across tab switches.
//
// The two toolbar swatches show the "current" text/highlight color, tracked in
// these variables (reset per tab in showActive) — not on the editor element.
let currentFore = "#e8e8e8";
let currentBack = "transparent";

function updateSwatches() {
  const fore = document.getElementById("swatch-fore");
  const back = document.getElementById("swatch-back");
  if (fore) fore.style.background = currentFore;
  if (back) back.style.background = currentBack === "transparent" ? "" : currentBack;
}

// Apply a color to the current selection. `target` is "fore" or "back".
// Promotes a plain tab to rich FIRST (unwrapping the <pre> while preserving
// the selection) so the span markup renders in normal flow and persists.

// Relative luminance of a hex color (WCAG definition, 0=black, 1=white).
function relLuminance(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

// WCAG contrast ratio between two relative luminances.
function contrastRatio(l1, l2) {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

// Choose the text color (dark or light) that gives the HIGHER contrast ratio
// against the highlight color, so highlighted text is always readable — even
// on mid-tone highlights where a fixed luminance cutoff would fail.
function contrastTextColor(hex) {
  const bg = relLuminance(hex);
  const darkContrast = contrastRatio(bg, relLuminance("#1a1a1a"));
  const lightContrast = contrastRatio(bg, relLuminance("#e8e8e8"));
  return darkContrast >= lightContrast ? "#1a1a1a" : "#e8e8e8";
}

function applyColor(target, color) {
  editor.focus();
  // Restore the saved selection/caret if we have one (the panel button stole
  // focus when it was clicked, collapsing the selection).
  if (savedEditorSelection) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedEditorSelection);
    savedEditorSelection = null;  // consume it
  }
  promoteToRich();
  if (target === "back") {
    document.execCommand("hiliteColor", false, color);
    // Highlighted text must stay readable. The default text is near-white,
    // which is invisible on a LIGHT highlight (yellow, etc.), so pair light
    // highlights with dark text. But the color input is unrestricted — a DARK
    // highlight (black/navy) needs LIGHT text instead. Compute luminance and
    // pick black or white accordingly.
    // Pick whichever of dark/light gives the HIGHER WCAG contrast ratio
    // against the highlight, so mid-tones (#999999) don't get low-contrast
    // light text. A fixed luminance cutoff fails on mid-tones.
    const textColor = contrastTextColor(color);
    document.execCommand("foreColor", false, textColor);
    currentBack = color;
    currentFore = textColor;
    const inp = document.getElementById("back-color");
    if (inp) inp.value = color;
    const fi = document.getElementById("fore-color");
    if (fi) fi.value = textColor;
  } else {
    // Text color. execCommand("foreColor") works for BOTH cases:
    // - With a selection: recolors the selected text.
    // - With a collapsed caret: sets the ACTIVE TYPING color, so everything
    //   typed next inherits it (verified empirically in Chromium/WebView2).
    // No manual span insertion needed — that approach put typed text outside
    // the color (reviewer-proven bug).
    document.execCommand("foreColor", false, color);
    currentFore = color;
    const inp = document.getElementById("fore-color");
    if (inp) inp.value = color;
  }
  updateSwatches();
  markDirty();
}



// Save the editor selection/caret when the color panel opens, so we can
// restore it when applying a color (clicking the panel button loses focus).
let savedEditorSelection = null;

// --- Custom color panel: swatches + wheel together -----------------------
// The OS color wheel is a popup we can't inject into, so the toolbar has two
// swatch buttons (text color / highlight color, each showing its CURRENT
// color) that open ONE panel holding the common swatches AND the text/highlight
// wheels. Clicking a swatch applies it and closes the panel; clicking the same
// swatch button again toggles the panel closed.
let colorTarget = "fore"; // "fore" or "back"
const colorPanel = document.getElementById("color-panel");

function openColorPanel(target, btn) {
  colorTarget = target;
  // Save the current editor selection/caret so we can restore it after the
  // panel takes focus (clicking a swatch would otherwise lose the caret).
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    if (editor.contains(range.startContainer)) {
      savedEditorSelection = range.cloneRange();
    }
  }
  // Position the panel directly below the swatch button that opened it.
  // #color-panel is a SIBLING of #toolbar and no ancestor is positioned, so
  // its absolutely-positioned containing block is the DOCUMENT origin. We
  // therefore use document coordinates (getBoundingClientRect is
  // viewport-relative, so add the scroll offsets). The old hardcoded
  // top:74px worked for the same reason — it was measured from the document.
  if (btn) {
    const btnRect = btn.getBoundingClientRect();
    const scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    let left = btnRect.left + scrollX;
    // Keep the panel (approx 330px wide) inside the window's right edge.
    const maxLeft = document.documentElement.clientWidth - 330;
    if (left > maxLeft) left = Math.max(0, maxLeft);
    colorPanel.style.left = left + "px";
    colorPanel.style.top = (btnRect.bottom + scrollY + 4) + "px";
  }
  colorPanel.classList.remove("hidden");
}

function closeColorPanel() {
  colorPanel.classList.add("hidden");
  // Invalidate any saved selection so a stale range from a previous panel
  // opening can't be restored later (the selection may have moved out of the
  // editor or to another tab in the meantime).
  savedEditorSelection = null;
}

function toggleColorPanel(target, btn) {
  if (colorPanel.classList.contains("hidden")) openColorPanel(target, btn);
  else closeColorPanel();
}

document.getElementById("btn-textcolor").addEventListener("click", (e) => {
  e.stopPropagation();
  toggleColorPanel("fore", e.currentTarget);
});
document.getElementById("btn-hilitecolor").addEventListener("click", (e) => {
  e.stopPropagation();
  toggleColorPanel("back", e.currentTarget);
});
// Clicking anywhere outside the panel (or its buttons) closes it.
document.addEventListener("click", (e) => {
  if (!colorPanel.classList.contains("hidden") && !colorPanel.contains(e.target)) {
    closeColorPanel();
  }
});

// Native color wheels: apply on change, then close the panel.
document.getElementById("fore-color").addEventListener("change", (e) => {
  applyColor("fore", e.target.value);
  closeColorPanel();
});
document.getElementById("back-color").addEventListener("change", (e) => {
  applyColor("back", e.target.value);
  closeColorPanel();
});

// "Clear color": remove color/highlight from the current selection. On a RICH
// tab this actually clears the formatting (execCommand) and marks the tab
// dirty. On a PLAIN tab we must NOT promote it to rich (that would make
// Ctrl+S write HTML markup into a .txt file) and plain text has no color, so
// we only reset the swatch trackers there.
document.getElementById("btn-clearcolor").addEventListener("click", () => {
  editor.focus();
  const t = tabs[active];
  if (t && t.is_rich) {
    // Rich tab: actually remove the selection's color + highlight.
    document.execCommand("foreColor", false, "#e8e8e8");
    document.execCommand("hiliteColor", false, "transparent");
    markDirty();
  }
  // Reset the tracked current colors + wheel values either way.
  currentFore = "#e8e8e8";
  currentBack = "transparent";
  const f = document.getElementById("fore-color");
  const b = document.getElementById("back-color");
  if (f) f.value = "#e8e8e8";
  if (b) b.value = "#000000";
  updateSwatches();
});

// Common color swatches, shown inside the panel.
const SWATCHES = [
  "#e8e8e8", "#ffffff", "#ff5555", "#ff9d5c", "#ffd75f", "#57f287",
  "#5cbcff", "#9d7bff", "#ff7bd5", "#808080",
];
function buildSwatches() {
  const host = document.getElementById("swatches");
  if (!host) return;
  SWATCHES.forEach((c) => {
    const b = document.createElement("button");
    b.className = "swatch";
    b.style.background = c;
    b.title = c;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      applyColor(colorTarget, c);
      closeColorPanel();
    });
    host.appendChild(b);
  });
}
buildSwatches();
updateSwatches();

// ---------------------------------------------------------------------------
// Font size
// ---------------------------------------------------------------------------

function applyFontScale() {
  editor.style.fontSize = 15 * fontScale + "px";
}

function changeFont(delta) {
  fontScale = Math.min(3.0, Math.max(0.5, fontScale + delta));
  applyFontScale();
  scheduleSave();
  statusMsg.textContent = "Text size: " + Math.round(fontScale * 100) + "%";
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

document.getElementById("btn-open").addEventListener("click", openFile);
document.getElementById("btn-save").addEventListener("click", saveActive);
document.getElementById("btn-saveas").addEventListener("click", saveAs);
document.getElementById("btn-restore").addEventListener("click", restoreBackup);
document.getElementById("btn-paste").addEventListener("click", pasteRich);
document.getElementById("btn-newtab").addEventListener("click", addTab);
document.getElementById("btn-font-up").addEventListener("click", () => changeFont(0.1));
document.getElementById("btn-font-down").addEventListener("click", () => changeFont(-0.1));

editor.addEventListener("input", markDirty);

// Capture the text selection in real-time so it's always fresh, independent of
// when the app closes. Without this, the selection is only read at captureEditor
// time (tab switch / save / close), and on close the WebView may have already
// torn the selection down — so it never gets saved. Updating t.selection on
// every selectionchange means the current selection is always in the tab object,
// ready to be persisted by any later save.
document.addEventListener("selectionchange", () => {
  const t = tabs[active];
  if (!t) return;
  const sel = window.getSelection();
  // rangeCount === 0 means the selection is GONE entirely (e.g. the user
  // cleared it, or focus moved to a non-selectable area). That's an
  // unambiguous "no selection" signal — clear the saved selection so a stale
  // value isn't re-highlighted against the user's intent.
  if (!sel || sel.rangeCount === 0) {
    if (t.selection !== "") {
      t.selection = "";
      scheduleSave();
    }
    return;
  }
  const range = sel.getRangeAt(0);
  const inEditor = editor.contains(range.startContainer);

  // If there IS a selection but it's OUTSIDE the editor (e.g. the user clicked
  // a toolbar button, the tab bar, or focus shifted away), that is NOT a
  // deliberate deselection of the editor's text — leave t.selection untouched
  // so an incidental focus change doesn't wipe the selection they made. This
  // is distinct from rangeCount === 0 above, which is a real clear.
  if (!inEditor) return;

  // A collapsed caret INSIDE the editor means the user clicked to place the
  // caret (a genuine deselect) — clear it.
  if (sel.isCollapsed) {
    if (t.selection !== "") {
      t.selection = "";
      scheduleSave();
    }
    return;
  }

  const text = currentSelectionText();
  if (text !== t.selection) {
    t.selection = text;
    // Schedule a save so the selection reaches disk (within the autosave
    // debounce) without the user having to type. We do NOT mark the tab dirty
    // — a selection change is not a content edit — so this won't churn the
    // file-save path, only the session save.
    scheduleSave();
  }
});

// Ctrl+V: prefer the rich paste path (keeps web formatting).
editor.addEventListener("paste", (e) => {
  e.preventDefault();
  const html = e.clipboardData.getData("text/html");
  const text = e.clipboardData.getData("text/plain");
  if (html) {
    invoke("sanitize_paste", { html }).then((clean) => {
      promoteToRich();
      document.execCommand("insertHTML", false, clean);
      markDirty();
      statusMsg.textContent = "Pasted with formatting kept";
    });
  } else if (text) {
    document.execCommand("insertText", false, text);
    markDirty();
    statusMsg.textContent = "Pasted plain text";
  }
});

// Keyboard shortcuts.
window.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  const k = e.key.toLowerCase();
  if (k === "o") { e.preventDefault(); openFile(); }
  else if (k === "s" && e.shiftKey) { e.preventDefault(); saveAs(); }
  else if (k === "s") { e.preventDefault(); saveActive(); }
  else if (k === "t") { e.preventDefault(); addTab(); }
  else if (k === "w") { e.preventDefault(); closeTab(active); }
  else if (k === "=" || k === "+") { e.preventDefault(); changeFont(0.1); }
  else if (k === "-") { e.preventDefault(); changeFont(-0.1); }
  else if (k === "b") { e.preventDefault(); runCommand("bold"); }
  else if (k === "i") { e.preventDefault(); runCommand("italic"); }
  else if (k === "u") { e.preventDefault(); runCommand("underline"); }
});

// Flush the session and warn before closing with unsaved file-less work.
window.addEventListener("beforeunload", (e) => {
  flushSave();
  const unsaved = tabs.some((t) => t.dirty && !t.path);
  if (unsaved) {
    e.preventDefault();
    e.returnValue = "";
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Plain text -> a <pre> block. white-space:pre-wrap (set in CSS on .plain-mode)
// preserves leading/trailing spaces, tabs and newlines, so indentation and
// column alignment survive exactly as in the file.
function plainToPre(text) {
  return "<pre>" + escapeHtml(text) + "</pre>";
}

function htmlToPlainText(html) {
  // innerText on a DETACHED div equals textContent (it drops <br> and block
  // boundaries), so convert them to newlines FIRST, then read textContent.
  // Without this, pressing Enter in a plain tab (which emits <br>/<div>)
  // would lose the newline on save.
  //
  // The closing </pre> is NOT converted to a newline: plain-tab content is
  // always wrapped in <pre> by plainToPre, so turning it into \n would append
  // a phantom trailing newline on every capture/save and accumulate one per
  // reload. Strip the <pre> wrapper tags instead, then convert breaks.
  let inner = html;
  const preMatch = inner.match(/^\s*<pre>([\s\S]*)<\/pre>\s*$/i);
  if (preMatch) inner = preMatch[1];
  const withBreaks = inner
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|h[1-6]|li|tr|blockquote)>/gi, "\n");
  const div = document.createElement("div");
  div.innerHTML = withBreaks;
  return div.textContent;
}

// Boot.
loadSession();
