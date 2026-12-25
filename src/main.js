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
  // Persist the current text selection (as "start:end" text offsets) so it
  // can be re-selected when the tab reopens or the app restarts.
  //
  // IMPORTANT: only overwrite t.selection from a LIVE read when there is
  // actually a selection. The real-time selectionchange handler keeps
  // t.selection fresh; but at window-teardown time the WebView may have
  // already collapsed/cleared the selection, so a blind live read here would
  // clobber the good value with "" right before the close-time save. If the
  // live read finds no selection, leave the previously-captured value alone.
  const liveSel = currentSelectionOffsets();
  if (liveSel !== "") {
    t.selection = liveSel;
  }
}

// Build a flat list of the editor's text nodes in document order, with the
// cumulative character offset at which each node starts. Both the save
// (currentSelectionOffsets) and restore (restoreSelectionOffsets) paths use
// this SAME model so they always agree.
function editorTextNodes() {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let cum = 0;
  let node;
  while ((node = walker.nextNode())) {
    nodes.push({ node, start: cum });
    cum += node.length;
  }
  return { nodes, total: cum };
}

// Map a DOM range endpoint (container + offset) to a raw-text-node offset in
// the editor's concatenated text. Works for BOTH text-node containers (offset
// is a character index) and element containers (offset is a child index —
// browsers produce this for Select-All and some cross-block selections),
// because we measure with a Range from the editor start to the boundary and
// read its text length. Returns the character offset, or -1 if the container
// is outside the editor.
function endpointToOffset(container, off) {
  if (!editor.contains(container)) return -1;
  const r = document.createRange();
  r.selectNodeContents(editor); // start at the editor's beginning
  r.setEnd(container, off);     // collapse the end to this boundary
  return r.toString().length;   // text length = character offset
}

// Return the current selection as "startOffset:endOffset" using the shared
// raw-text-node offset model. Returns "" if there is no (non-collapsed)
// selection inside the editor.
function currentSelectionOffsets() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return "";
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.startContainer)) return "";
  if (range.collapsed) return ""; // a bare caret is not a selection
  let start = endpointToOffset(range.startContainer, range.startOffset);
  let end = endpointToOffset(range.endContainer, range.endOffset);
  if (start < 0 || end < 0) return "";
  if (end < start) { const tmp = start; start = end; end = tmp; }
  return start + ":" + end;
}

// Re-apply a saved "start:end" selection after the editor content is rendered.
// Uses the SAME raw-text-node model as currentSelectionOffsets. Validates that
// the saved offsets actually fit the CURRENT content before touching the
// selection — if the content changed since the selection was saved, it leaves
// the user's existing selection alone instead of clearing it or placing a bogus
// caret. Focuses the editor so the restored selection renders as an active
// (blue) highlight.
function restoreSelectionOffsets(spec) {
  if (!spec || typeof spec !== "string" || spec.indexOf(":") < 0) return;
  const parts = spec.split(":");
  const startOff = parseInt(parts[0], 10);
  const endOff = parseInt(parts[1], 10);
  if (isNaN(startOff) || isNaN(endOff)) return;
  if (startOff < 0 || endOff < startOff) return; // malformed / reversed
  const { nodes, total } = editorTextNodes();
  if (total === 0) return;
  // Validate: the saved selection must fit within the current content. If it
  // doesn't (content shrank/changed), do NOT clear the user's current
  // selection — just skip. Clamping would place a bogus caret, which is worse
  // than leaving things alone.
  if (endOff > total) return;
  // Locate the text node + intra-node offset for a given character offset.
  const locate = (off) => {
    for (let i = 0; i < nodes.length; i++) {
      const entry = nodes[i];
      const rel = off - entry.start;
      if (rel < entry.node.length) return { node: entry.node, off: rel };
      // Offset is exactly at this node's end; prefer the next node's start if
      // one exists (matches how ranges are normally represented), else clamp.
      if (rel === entry.node.length && i + 1 < nodes.length) {
        return { node: nodes[i + 1].node, off: 0 };
      }
    }
    const last = nodes[nodes.length - 1];
    return { node: last.node, off: last.node.length };
  };
  const start = locate(startOff);
  const end = locate(endOff);
  if (!start || !end) return;
  const sel = window.getSelection();
  const r = document.createRange();
  r.setStart(start.node, start.off);
  r.setEnd(end.node, end.off);
  sel.removeAllRanges();
  sel.addRange(r);
  // Focus the editor so the selection renders as an active highlight.
  editor.focus();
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
  restoreSelectionOffsets(t.selection);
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
  // A real selection = a non-collapsed range inside the editor. A collapsed
  // cursor (or selection outside the editor) means "no selection".
  let hasSel = false;
  let offsets = "";
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    const range = sel.getRangeAt(0);
    if (editor.contains(range.startContainer)) {
      hasSel = true;
      offsets = currentSelectionOffsets();
    }
  }
  const newValue = hasSel ? offsets : "";
  // Only update + schedule a save when the selection ACTUALLY changed, so we
  // don't fire a save on every cursor blink. Scheduling the save here means the
  // selection reaches disk within the autosave debounce (~400ms) instead of
  // relying on a close-time flush that races window teardown.
  if (newValue !== t.selection) {
    t.selection = newValue;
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
