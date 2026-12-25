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

let tabs = [];
let active = 0;
let fontScale = 1.0;
let saveTimer = null;

const editor = document.getElementById("editor");
const tabsEl = document.getElementById("tabs");
const statusMsg = document.getElementById("status-msg");
const statusFile = document.getElementById("status-file");

// ---------------------------------------------------------------------------

const pad = window.pad;
const win = window.__TAURI__.window.getCurrentWindow();
let ready = false, closing = false, busy = false, revision = 0;
let pending = Promise.resolve();
const byId = id => document.getElementById(id);
const htmlPath = path => /\.html?$/i.test(path);
const basename = path => path.split(/[\\/]/).pop();
function pathKey(path) {
  const normalized = path.replaceAll('\\', '/').toLowerCase();
  // Compare extended drive and UNC aliases without changing the actual I/O path.
  if (normalized.startsWith('//?/unc/')) return pathKey('//' + normalized.slice(8));
  if (/^\/\/\?\/[a-z]:\//.test(normalized)) return pathKey(normalized.slice(4));
  const root = normalized.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/)/)?.[0] || '';
  const parts = [];
  for (const part of normalized.slice(root.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts.at(-1) !== '..') { parts.pop(); continue; }
      if (root) continue;
    }
    parts.push(part);
  }
  return root.replace(/\/$/, '') + '|' + parts.join('/');
}
const samePath = (a,b) => a && b && pathKey(a) === pathKey(b);
const marker = '<!doctype html><meta charset="utf-8"><!--RichPad2-->';
function migrateTab(t) {
  t.fore_color ||= '';
  t.back_color ||= '';
  t.selection ||= '';
  t.bom ||= false;
  t.stamp ||= null;
  t.eol ||= (t.plain || '').match(/\r\n?|\n/)?.[0] || '\r\n';
  if (!t.is_rich) {
    if (!t.plain_version && t.content) t.plain = pad.fromHTML(t.content);
    t.plain = (t.plain || '').replace(/\r\n?/g,'\n');
    t.content = '';
    t.plain_version = 1;
  }
  return t;
}
function newTabObj(n) {
  return migrateTab({
    name: n === 1 ? "Untitled" : "Untitled " + n,
    path: null,
    content: "",
    dirty: false,
    is_rich: false,
    plain: "",
    fore_color: "",
    back_color: "",
    selection: "",
    selection_version: 0,
    selection_v2: "",
  });
}


function captureEditor() {
  const t = tabs[active];
  pad.capture(t);
  t.fore_color = currentFore;
  t.back_color = currentBack;
}
function scheduleSave() {
  if (!ready || closing) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => flush().catch(e => {
    statusMsg.textContent = 'Session not saved: ' + e;
  }), 450);
}
const recoveryWarnings = new Set();
let omittedWarnings = 0;
function shortWarning(warning) {
  const points = Array.from(warning);
  return points.length <= 320 ? warning : points.slice(0,100).join('')+'…'+points.slice(-210).join('');
}
function reportRecovery(warning, autosave = false) {
  if (!warning) return;
  statusMsg.textContent = warning;
  statusMsg.title = warning;
  if (!autosave) { window.alert(warning); return; }
  recoveryWarnings.add(warning);
  if (recoveryWarnings.size > 3) {
    const cleanup = [...recoveryWarnings].find(w=>w.startsWith('Saved; previous copy retained'));
    recoveryWarnings.delete(cleanup || recoveryWarnings.values().next().value);
    omittedWarnings++;
  }
}
function flush() {
  clearTimeout(saveTimer);
  captureEditor();
  const session = structuredClone({ tabs, active, font_scale: fontScale });
  pending = pending.catch(() => {}).then(() => invoke('save_session', { session })).then(warning => reportRecovery(warning, true));
  return pending;
}
async function requestClose(event) {
  event.preventDefault();
  if (closing) return;
  if (!ready || busy) { statusMsg.textContent = 'Operation in progress. Please close again when finished.'; return; }
  closing = true;
  try {
    const finalSave = flush();
    document.body.inert = true;
    await finalSave;
    if (recoveryWarnings.size) {
      const acknowledged = await confirmYes('Session recovery', (omittedWarnings ? omittedWarnings + ' additional warnings. Check RichPad-recovery-* folders beside session.json.\n\n' : '') + [...recoveryWarnings].map(shortWarning).join('\n\n') + '\n\nClose RichPad now?');
      if (!acknowledged) {
        document.body.inert = false;
        closing = false;
        drainLaunchFiles();
        return;
      }
      recoveryWarnings.clear();
      omittedWarnings = 0;
      document.body.inert = true;
    }
    const incoming = await invoke('finish_close');
    if (incoming.length) {
      closing = false;
      document.body.inert = false;
      await exclusive(() => openLaunchFiles(incoming));
      return;
    }
    // The native command exits when no forwarded files remain.
  } catch (e) {
    closing = false;
    document.body.inert = false;
    statusMsg.textContent = 'Could not close safely: ' + e;
    drainLaunchFiles();
  }
}
async function exclusive(fn) {
  if (busy || closing || !ready) return;
  busy = true;
  try { await fn(); }
  catch (e) { statusMsg.textContent = 'Operation failed: ' + e; }
  finally { busy = false; drainLaunchFiles(); }
}
function installSession(s) {
  tabs = s.tabs?.length ? s.tabs.map(migrateTab) : [newTabObj(1)];
  active = Math.min(s.active || 0, tabs.length - 1);
  fontScale = s.font_scale || 1;
  renderTabs(); showActive();
}
let launchPending = false;
function requestLaunchFiles() {
  launchPending = true;
  drainLaunchFiles();
}
function drainLaunchFiles() {
  if (!launchPending || busy || !ready || closing) return;
  launchPending = false;
  exclusive(async () => openLaunchFiles(await invoke('take_launch_files')));
}
async function openLaunchFiles(paths) {
    const errors = [];
    for (const path of paths) {
      try { await openPath(path); }
      catch (e) { errors.push(basename(path) + ': ' + e); }
    }
    if (errors.length) statusMsg.textContent = errors.join('; ');
}
async function boot() {
  document.body.inert = true;
  let unlisten;
  try {
    unlisten = await win.onCloseRequested(requestClose);
    await window.__TAURI__.event.listen('richpad-open', requestLaunchFiles);
    const session = await invoke('load_session');
    document.body.inert = false;
    installSession(session);
    ready = true;
    pad.surface().focus();
    requestLaunchFiles();
  } catch (e) {
    document.body.inert = true;
    unlisten?.();
    statusMsg.textContent = 'Startup failed; session left untouched. ' + e;
  }
}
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
  if (busy || closing || i === active) return;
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
  if (busy || closing) return;
  const before = revision;
  const target = tabs[i];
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
      if (!ok || revision !== before || busy || closing || tabs[i] !== target) return;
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
  if (busy || closing) return;
  captureEditor();
  const names = new Set(tabs.map(t => t.name));
  let n = 1;
  while (names.has(n === 1 ? 'Untitled' : 'Untitled ' + n)) n++;
  tabs.push(newTabObj(n));
  active = tabs.length - 1;
  showActive();
  renderTabs();
  scheduleSave();
  pad.surface().focus();
}

// ---------------------------------------------------------------------------
function showActive() {
  const t = tabs[active];
  if (!t) return;
  // Switching tabs replaces the editor content, so any saved selection Range
  // from the previous tab is now detached — discard it.
  closeColorPanel();
  savedEditorSelection = null;
  revision++;
  applyFontScale();
  pad.show(t);
  statusFile.textContent = t.path || "";
  statusMsg.textContent = t.dirty ? "Unsaved changes" : "Ready";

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
  revision++;
  pad.record(t);
  if (!t.dirty) { t.dirty = true; renderTabs(); }
  statusMsg.textContent = 'Unsaved changes';
  scheduleSave();
}
function promoteToRich() {
  const t = tabs[active];
  captureEditor();
  if (!t.is_rich) pad.promote(t);
  applyFontScale();
  editor.focus();
  document.execCommand('styleWithCSS', false, true);
}
function openFile() { return exclusive(async () => {
  await openPath(await invoke('open_file_dialog'));
}); }
async function openPath(path) {
  if (!path) return;
  const existing = tabs.findIndex(t => samePath(t.path,path));
  const current = tabs[existing];
  function selectExisting() {
    captureEditor(); active = existing; showActive(); renderTabs(); scheduleSave();
  }
  if (current?.dirty) return selectExisting();
  const f = await invoke('read_file', {path});
  if (current && (current.dirty || current.stamp === f.stamp)) return selectExisting();
  const t = newTabObj(1);
  Object.assign(t, {name:basename(path), path, stamp:f.stamp, bom:f.bom, is_rich:htmlPath(path)});
  if (t.is_rich) {
    const own = f.text.startsWith(marker);
    if (!own && !await confirmYes('Import HTML', 'Unsupported styles and elements may be removed. Import as a new document and leave the original untouched?')) return;
    t.content = await invoke('sanitize_paste', {html:own ? f.text.slice(marker.length) : f.text});
    if (own) {
      const fragment = document.createElement('template');
      fragment.innerHTML = t.content.replace(/<pre(?:\s[^>]*)?>/gi, tag => tag + '\n');
      const wrapper = fragment.content.firstElementChild;
      if (fragment.content.childNodes.length === 1 && wrapper?.tagName === 'DIV' &&
          wrapper.attributes.length === 1 && wrapper.getAttribute('style') === 'white-space:pre-wrap') {
        t.content = wrapper.innerHTML;
      }
    }
    if (!own) { t.path = null; t.stamp = null; t.dirty = true; t.name = t.name.replace(/\.html?$/i, ' - imported.html'); }
  } else {
    t.eol = diskEndings(f.text);
    t.plain = f.text.replace(/\r\n?/g,'\n');
  }
  if (current?.dirty) return selectExisting();
  captureEditor();
  if (current && t.path) { tabs[existing] = t; active = existing; }
  else { tabs.push(t); active = tabs.length - 1; }
  showActive(); renderTabs(); scheduleSave();
}
function diskEndings(text) {
    const endings = text.match(/\r\n?|\n/g) || [];
    return endings.every(x => x === endings[0]) ? endings[0] || '\r\n' : endings.map(x => x === '\r\n' ? 'W' : x === '\r' ? 'R' : 'L').join('');
}
// Preserve mixed terminators on unchanged lines. Anchor the common prefix
// and suffix first, then match remaining lines in order, including duplicates.
function alignEndings(original, text, endings) {
  const old = original.replace(/\r\n?/g,'\n').split('\n');
  const next = text.split('\n');
  const mapped = Array(next.length - 1);
  let lo = 0, a = old.length-2, b = next.length-2;
  while (lo <= a && lo <= b && old[lo] === next[lo]) { mapped[lo] = endings[lo]; lo++; }
  while (a >= lo && b >= lo && old[a] === next[b]) mapped[b--] = endings[a--];
  // Anchor unique lines by longest increasing subsequence. A duplicate
  // inserted early must not consume the following unchanged lines.
  function unique(lines, end) {
    const map = new Map();
    for (let i=lo;i<=end;i++) map.set(lines[i],map.has(lines[i]) ? -1 : i);
    return map;
  }
  const left = unique(old,a), right = unique(next,b), tails = [];
  for (let j=lo;j<=b;j++) {
    const i = left.get(next[j]);
    if (!(i >= 0) || right.get(next[j]) !== j) continue;
    let l=0, h=tails.length;
    while (l<h) { const mid=(l+h)>>>1; if (tails[mid].i<i) l=mid+1; else h=mid; }
    tails[l] = {i,j,prev:tails[l-1]};
  }
  let endA=a+1, endB=b+1;
  for (let anchor=tails.at(-1);;anchor=anchor.prev) {
    const startA=anchor?.i ?? lo-1, startB=anchor?.j ?? lo-1;
    while (endA>startA+1 && endB>startB+1 && old[endA-1]===next[endB-1]) mapped[--endB]=endings[--endA];
    for (let j=startB+1;j<endB;j++) mapped[j]=endA-startA===endB-startB ? endings[startA+j-startB] : endings[0];
    if (!anchor) break;
    mapped[startB]=endings[startA]; endA=startA; endB=startB;
  }
  return mapped.join('');
}
function fileText(t, path, original) {
  // The destination determines the disk format, not the active editor control.
  const plain = t.is_rich ? null : t.plain;
  if (htmlPath(path) && !t.is_rich) {
    const span = document.createElement('span');
    span.textContent = plain;
    if (plain.endsWith('\n')) span.append(Object.assign(document.createElement('br'),{className:'pad-caret'}));
    return marker + '<div style="white-space:pre-wrap">' + span.innerHTML + '</div>';
  }
  if (htmlPath(path)) return marker + '<div style="white-space:pre-wrap">' + t.content.replace(/<pre(?:\s[^>]*)?>/gi, '$&\n') + '</div>';
  let i = 0;
  const keys = { W:'\r\n', L:'\n', R:'\r' };
  const text = t.is_rich ? pad.fromHTML(t.content, true) : plain;
  const endings = original === undefined ? t.eol : alignEndings(original,text,t.eol);
  let previousCR = false;
  return text.replace(/\n/g, (_,offset) => {
    let ending = keys[endings[i++]] || keys[t.eol[0]] || t.eol;
    // Two adjacent line endings must not fuse into a single CRLF.
    if (previousCR && text[offset-1] === '\n' && ending === '\n') ending = '\r\n';
    previousCR = ending === '\r';
    return ending;
  });
}
function saveActive() { return save(false); }
function saveAs() { return save(true); }
function save(as) { return exclusive(async () => {
  captureEditor();
  const t = tabs[active];
  let path = t.path, expected = t.stamp;
  if (as || !path) {
    let defaultName = t.name;
    if (!path && t.is_rich && !htmlPath(defaultName)) defaultName = defaultName.replace(/\.[^.]+$/, '') + '.html';
    if (!path && !t.is_rich && !defaultName.includes('.')) defaultName += '.txt';
    const choice = await invoke('save_file_dialog',{defaultName});
    if (!choice) return;
    ({path, expected} = choice);
    if (expected && !await confirmYes('Replace existing file?', 'Replace the current contents of ' + path + '?')) return;
  } else if (!expected) {
    // Older sessions lack a disk fingerprint. Don't silently overwrite a
    // different file when establishing the baseline for the first time.
    let disk;
    try { disk = await invoke('read_file', {path}); }
    catch (e) { throw 'Use Save As (Ctrl+Shift+S) to save a copy. Original unavailable: ' + e; }
    expected = disk.stamp;
    const eol = diskEndings(disk.text);
    if (disk.text !== fileText({...t,eol},path) && !await confirmYes('Verify existing file',
        'This older tab has no saved file version. Replace the current contents of ' + path + '?')) return;
    t.eol = eol;
    t.bom = disk.bom;
  }
  let original;
  if (!htmlPath(path) && /^[WLR]+$/.test(t.eol) && t.path && t.stamp) {
    try {
      const disk = await invoke('read_file',{path:t.path});
      if (disk.stamp === t.stamp) original = disk.text;
    } catch { /* write_file still checks the destination stamp */ }
  }
  captureEditor();
  if (tabs.some(other => other !== t && samePath(path,other.path))) throw 'That file is open in another tab.';
  const before = revision;
  const contents = (t.bom ? '\uFEFF' : '') + fileText(t,path,original);
  let receipt;
  try { receipt = await invoke('write_file',{path, contents, expected}); }
  catch (e) {
    if (/missing or busy/i.test(String(e)) && !/save as/i.test(String(e)))
      throw 'Use Save As (Ctrl+Shift+S) to save a copy. ' + e;
    throw e;
  }
  if (!htmlPath(path) && /[\r\n]/.test(contents)) t.eol = diskEndings(contents);
  const stamp = receipt.stamp;
  Object.assign(t,{stamp, path, name:basename(path), dirty:before !== revision});
  statusFile.textContent = path;
  statusMsg.textContent = t.dirty ? 'Saved earlier version; newer changes unsaved'
    : t.is_rich && !htmlPath(path) ? 'Saved as plain text. Use Save As HTML to keep formatting.' : 'Saved';
  renderTabs(); scheduleSave();
  reportRecovery(receipt.warning);
}); }
function restoreBackup() { return exclusive(async () => {
  const before = revision;
  if (!await confirmYes('Restore backup','Replace all tabs, including unsaved changes, with the latest backup?')) return;
  clearTimeout(saveTimer);
  await pending.catch(() => {});
  let s;
  try { s = await invoke('restore_backup'); }
  finally { scheduleSave(); }
  if (before !== revision) throw 'Document changed; restore canceled.';
  if (!s?.tabs?.length) { scheduleSave(); throw 'No backup available.'; }
  installSession(s); scheduleSave();
}); }
function pasteRich() { return insertPaste(); }
// Generate plain alternatives from sanitized elements. Never remove syntax
// from unrelated plain text: a signed number is not a list marker.
function matchesRichClipboard(clean, alternative, normalize, raw = alternative, onMatch = null) {
  let corrected = false;
  const template = document.createElement('template');
  // The sanitizer has consumed the HTML parser's optional first PRE newline.
  template.innerHTML = clean.replace(/<pre(?:\s[^>]*)?>/gi, tag => tag + '\n');
  const fragment = template.content;
  function label(n,type) {
    if (n < 1) return String(n);
    let str = '';
    if (type === 'a' || type === 'A') {
      while (n) { n--; str=String.fromCharCode(97+n%26)+str; n=Math.floor(n/26); }
    } else if ((type === 'i' || type === 'I') && n<=3999) {
      for (const [v,c] of [[1000,'m'],[900,'cm'],[500,'d'],[400,'cd'],[100,'c'],[90,'xc'],[50,'l'],[40,'xl'],[10,'x'],[9,'ix'],[5,'v'],[4,'iv'],[1,'i']]) {
        while(n>=v) { str+=c; n-=v; }
      }
    } else return String(n);
    return type===type.toUpperCase()?str.toUpperCase():str;
  }
  const labels = new Map();
  for (const list of fragment.querySelectorAll('ol')) {
    let index=list.start;
    for(const item of list.children) if(item.tagName==='LI') {
      if(item.hasAttribute('value')) index=item.value;
      labels.set(item,label(index++,list.type || '1'));
    }
  }
  // Walk the sanitized tree and consume literal text first. Decorations
  // are optional, paired, and scoped to the corresponding element.
  // Keep source line boundaries for empty quote lines. A second '>' on
  // the same line may be literal content, not a second line of decoration.
  const quoteRows = new Map();
  if (fragment.querySelector('blockquote')) {
    let offset=0;
    for (const row of raw.split(/\r\n?|\n/)) {
      const value=normalize(row);
      if (!value) continue;
      const lead=value.match(/^(?:[-+*•]|\d+[.)]) (?=>)/)?.[0] || '';
      const quoted=value.slice(lead.length);
      let prefix=quoted.match(/^(?:> ?)+/)?.[0];
      if(prefix?.endsWith(' ') && /^[+\-–−]?\d/.test(quoted.slice(prefix.length)) && prefix.startsWith('> >')) {
        prefix=prefix.slice(0,-2);
      }
      // A comparison (>5 or > 5) is not proof of Markdown quotation.
      if (prefix && (prefix===quoted || (prefix.endsWith(' ') && !/^[+\-–−]?\d/.test(quoted.slice(prefix.length))))) {
        const depth=prefix.split('>').length-1;
        quoteRows.set(offset+lead.length,{depth,blank:prefix===quoted,length:quoted.length});
      }
      offset+=value.length+1;
    }
  }
  let opening=-1, breaks=0, paragraph=false, previousQuoted=false;
  let cursor = 0, space = false, quoteDepth = 0, line = true;
  const at = token => alternative.startsWith(token,cursor);
  function take(token) {
    if (!at(token)) return false;
    cursor += token.length;
    return true;
  }
  function gap() {
    if(space && cursor && cursor!==opening && alternative[cursor-1] !== ' ' && !take(' '))return false;
    space=false;
    if(line && quoteDepth) {
      let row=quoteRows.get(cursor);
      while(previousQuoted && row?.blank && row.depth<=quoteDepth && (breaks>1 || paragraph) && quoteRows.has(cursor+row.length+1)) {
        cursor+=row.length;
        if(!take(' '))return false;
        row=quoteRows.get(cursor);
        breaks--;
      }
      previousQuoted=!!row && !row.blank;
      if(previousQuoted) for(let i=0;i<Math.min(quoteDepth,row.depth);i++) {
        if(!take('>'))return false;
        take(' ');
      }
    }
    breaks=0; paragraph=false; line=false;
    return true;
  }
  function visit(node, depth=0) {
    if(depth>128)return false;
    if(node.nodeType===Node.TEXT_NODE) {
      const lines=quoteDepth ? node.data.split(/(\r\n?|\n)/) : [node.data];
      let edited=false;
      for(let i=0;i<lines.length;i++) {
        const part=lines[i];
        if(i%2){line=space=true;breaks++;continue;}
        const literal=normalize(part);
        if(!literal) {space ||= !!part;continue;}
        space ||= /^\s/u.test(part);
        if(!gap())return false;
        if(!take(literal)) {
          // Keep the clipboard's exact spelling, even when styling splits a
          // unit, path or command flag. Work in the same NFC representation.
          const candidate=alternative.slice(cursor,cursor+literal.length);
          if (node.parentElement?.closest('code,pre,kbd,samp,var') ||
              /(?:https?:\/\/|www\.|[/\\:@?=])/i.test(literal) ||
              candidate.toLowerCase()!==literal.toLowerCase())return false;
          // Apply matching words directly; never index normalized letters
          // into an unnormalized string or collapse original whitespace.
          const words=candidate.split(' ');
          let index=0;
          const replacement=part.normalize('NFC').replace(/\S+/gu,()=>words[index++]);
          if(index!==words.length || normalize(replacement)!==candidate)return false;
          lines[i]=replacement;
          edited=true;
          cursor+=literal.length;
        }
        space=/\s$/u.test(part);
      }
      if(edited){node.data=lines.join('');corrected=true;}
      return true;
    }
    if(node.nodeType!==Node.ELEMENT_NODE)return true;
    const tag=node.tagName;
    const block=/^(P|DIV|UL|OL|LI|H[1-6]|PRE|BLOCKQUOTE|BR|HR|TR|TD|TH|SECTION|ARTICLE|DT|DD|DL|ADDRESS|HEADER|FOOTER|FIGCAPTION|FIGURE|NAV|ASIDE|MAIN|CENTER|CAPTION|TABLE)$/.test(tag);
    if(block)line=space=true;
    if(tag==='BR')breaks++;
    else if(block && cursor)paragraph=true;
    if(tag==='BLOCKQUOTE'){if(!quoteDepth)previousQuoted=false;quoteDepth++;}
    const style=node.style;
    const bold=/^(B|STRONG)$/.test(tag) || /^(bold|[6-9]00)$/.test(style.fontWeight);
    const italic=/^(I|EM)$/.test(tag) || style.fontStyle==='italic';
    const strike=/^(DEL|S|STRIKE)$/.test(tag) || style.textDecorationLine.includes('line-through');
    const url=tag==='A' && node.getAttribute('href');
    const inlineCode=tag==='CODE' && node.parentElement?.tagName!=='PRE';
    const choices=bold && italic?['***','___','**','__','*','_']:bold?['**','__']:italic?['*','_']:strike?['~~']:inlineCode?['\x60']:[];
    let wrap='', link=false, outer='', fenced=false;
    if(choices.length || url || tag==='LI' || tag==='PRE' || /^H[1-6]$/.test(tag)) {
      let first=node.firstChild;
      while(first?.firstChild)first=first.firstChild;
      if(/^\s/u.test(first?.data || ''))space=true;
      if(!gap())return false;
      if(tag==='LI') {
        const number=labels.get(node);
        const bullets=number ? [number+'. ',number+') '] : ['- ','* ','+ ','• ','◦ ','▪ '];
        if(number && !node.parentElement.hasAttribute('start') && !node.parentElement.hasAttribute('type') && !node.hasAttribute('value')) bullets.push('1. ');
        bullets.some(take);
      }
      if(/^H[1-6]$/.test(tag))take('#'.repeat(Number(tag[1]))+' ');
      if(tag==='PRE' && at('\x60\x60\x60')) {
        const fence=alternative.slice(cursor,cursor+80).match(/^\x60{3}[\w+.#-]* /);
        if(fence)fenced=take(fence[0]);
      }
      if(url) {
        const child=node.firstElementChild;
        const wrappers=child && /^(B|STRONG)$/.test(child.tagName) ? ['**','__']
          : child && /^(I|EM)$/.test(child.tagName) ? ['*','_'] : [];
        outer=wrappers.find(m=>at(m+'[')) || '';
        const openerStart=cursor;
        if(outer)take(outer);
        const labelText=normalize(node.textContent);
        link=at('[') && (!at(labelText) || at('['+labelText+']('+url+')')) && take('[');
        if(!link && outer){cursor=openerStart;outer='';}
      }
      for(const marker of choices) {
        if(!at(marker))continue;
        const literal=normalize(node.textContent);
        if(literal && at(literal) && !at(marker+literal+marker))break;
        take(marker);wrap=marker;break;
      }
      if(wrap || link){space=false;opening=cursor;}
    }
    for(const child of node.childNodes)if(!visit(child,depth+1))return false;
    if(wrap && !take(wrap))return false;
    if(fenced && !take(' \x60\x60\x60'))return false;
    if(link && !take(']('+url+')'+outer))return false;
    if(url && !link) {if(!take(' <'+url+'>'))take('<'+url+'>');}
    if(tag==='BLOCKQUOTE')quoteDepth--;
    if(block)line=space=true;
    return true;
  }
  for(const node of fragment.childNodes)if(!visit(node))return false;
  if(cursor!==alternative.length)return false;
  if(corrected && onMatch)onMatch(template.innerHTML);
  return true;
}
async function insertPaste(html, text) {
  const before = revision;
  const surface = pad.surface();
  const path = tabs[active].path;
  const plainFile = path && !htmlPath(path);
  surface.focus();
  const position = () => surface === editor ? [getSelection().anchorNode,getSelection().anchorOffset,getSelection().focusNode,getSelection().focusOffset] : [surface.selectionStart,surface.selectionEnd];
  const start = position();
  try {
    if (html === undefined) {
      for (const item of await navigator.clipboard.read()) {
        if (item.types.includes('text/html')) html = await (await item.getType('text/html')).text();
        if (item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text();
        if (html || text) break;
      }
    }
    // Sanitized markup has already passed through one HTML parser. The
    // browser consumes one LF after PRE again during insertHTML.
    let clean = html && !(plainFile && text) && await invoke('sanitize_paste',{html});
    if (text && clean) {
      // Clipboard producers often decorate the plain flavor with list
      // numbers, Markdown or link URLs. Compare the actual words/values,
      // retaining separator boundaries rather than concatenating them.
      const normalize = s => s.normalize('NFC').replace(/\s+/gu,' ').trim();
      const visible = normalize(pad.fromHTML(clean, false, true));
      const alternative = normalize(text);
      if (visible !== alternative) {
        const source = document.createElement('template');
        source.innerHTML = html;
        const dropped = 'img,iframe,object,embed,form,input,button,select,textarea,noscript,svg,math,canvas,video,audio,source,track,map,area,base,param,template,slot';
        const lostText = Array.from(source.content.querySelectorAll(dropped)).some(el => {
          if (el.localName === 'img') {
            const alt=normalize(el.getAttribute('alt') || '');
            // A matching word can just be a decorative logo. An operator
            // or number may instead have been mistaken for a list label.
            return alt && !/\p{L}/u.test(alt) && alternative.includes(alt);
          }
          return [el.content?.textContent, el.textContent, el.getAttribute('alt'), el.getAttribute('value'), el.getAttribute('aria-label')].some(v=>v?.trim());
        });
        if (!visible || lostText || !matchesRichClipboard(clean, alternative, normalize, text, adjusted=>{clean=adjusted;})) clean = '';
      }
    }
    if (text) text = text.replace(/\r\n?/g, '\n');
    if (plainFile) {
      if (!text && clean) text = pad.fromHTML(clean, false, true);
      clean = '';
    } else if (clean) {
      clean = clean.replace(/<pre(?:\s[^>]*)?>/gi, tag => tag + '\n');
    }
    const now = position();
    if (closing) return;
    if (revision !== before || start.some((x,i) => x !== now[i])) {
      statusMsg.textContent = 'Paste canceled because the document or selection changed. Paste again.';
      return;
    }
    captureEditor();
    if (clean) promoteToRich();
    if (clean || text) document.execCommand(clean ? 'insertHTML' : 'insertText', false, clean || text);
  } catch(e) { statusMsg.textContent = 'Paste failed. Try Ctrl+V. ' + e; }
}
function runCommand(cmd, val) {
  if (cmd === 'removeFormat' && !tabs[active].is_rich) return;
  promoteToRich();
  if (cmd === "formatBlock") {
    document.execCommand("formatBlock", false, "<" + val + ">");
  } else {
    document.execCommand(cmd, false, val || null);
  }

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

let formatting = false;
function applyColor(target, color) {
  formatting = true;
  try { applyColorPair(target, color); }
  finally { formatting = false; }
}
function applyColorPair(target, color) {
  pad.surface().focus();
  // Restore the saved selection/caret if we have one (the panel button stole
  // focus when it was clicked, collapsing the selection).
  if (tabs[active].is_rich && savedEditorSelection) {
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
  if (tabs[active].is_rich && sel && sel.rangeCount > 0) {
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
function isTransparent(el) {
  const color = getComputedStyle(el).backgroundColor;
  return color === 'transparent' || /(?:,|\/)\s*0(?:\.0+)?%?\)$/.test(color) && !color.startsWith('rgb(');
}
document.getElementById("btn-clearcolor").addEventListener("click", () => {
  pad.surface().focus();
  const t = tabs[active];
  if (t && t.is_rich) {
    // Rich tab: actually remove the selection's color + highlight.
    captureEditor();
    formatting = true;
    try {
      // Let Chromium split partial selections; remove only newly applied
      // marker styles, not bold, italic, or an unselected neighbour's color.
      const selection = getSelection();
      if (!selection.isCollapsed && editor.contains(selection.anchorNode)) {
        // Convert legacy color carriers to ordinary spans. Move block
        // backgrounds to their text before splitting a partial selection.
        const range = selection.getRangeAt(0);
        const saved = [selection.anchorNode,selection.anchorOffset,selection.focusNode,selection.focusOffset];
        const targets = Array.from(editor.querySelectorAll('mark,font[color],[style]')).filter(el=>range.intersectsNode(el));
        for (const el of targets) {
          if (!el.matches('mark,font[color]')) continue;
          if (el.tagName === 'FONT') {
            el.style.color ||= el.getAttribute('color'); el.removeAttribute('color');
          } else {
            const span = document.createElement('span');
            span.style.cssText = el.style.cssText;
            span.style.backgroundColor ||= getComputedStyle(el).backgroundColor;
            span.style.color ||= getComputedStyle(el).color;
            if (saved[0] === el) saved[0] = span;
            if (saved[2] === el) saved[2] = span;
            span.append(...el.childNodes); el.replaceWith(span);
          }
        }
        for (const el of targets) {
          if (!el.isConnected || !el.style.backgroundColor || getComputedStyle(el).display === 'inline' || isTransparent(el)) continue;
          const walker = document.createTreeWalker(el,NodeFilter.SHOW_TEXT), nodes=[];
          while (walker.nextNode()) nodes.push(walker.currentNode);
          for (const node of nodes) {
            let parent = node.parentElement;
            if (/^(TABLE|THEAD|TBODY|TFOOT|TR|COLGROUP|OL|UL|DL)$/.test(parent.nodeName)) continue;
            while (parent && parent !== el && (!parent.style.backgroundColor || isTransparent(parent))) parent = parent.parentElement;
            if (parent !== el) continue;
            const span = document.createElement('span');
            span.style.backgroundColor = el.style.backgroundColor;
            node.replaceWith(span); span.append(node);
          }
          el.style.removeProperty('background-color');
        }
        if (saved[0].isConnected && saved[2].isConnected) selection.setBaseAndExtent(...saved);
        const used = new Set(Array.from(editor.querySelectorAll('[style]')).flatMap(el => [el.style.color,el.style.backgroundColor]));
        document.execCommand('styleWithCSS', false, true);
        let n = 0, markerColor;
        do {
          markerColor = 'rgb(' + [(n >> 16) & 255,(n >> 8) & 255,n & 255].join(', ') + ')';
          n++;
        } while (used.has(markerColor));
        document.execCommand('foreColor', false, markerColor);
        document.execCommand('hiliteColor', false, markerColor);
        for (const el of editor.querySelectorAll('[style]')) {
          if (el.style.color === markerColor) el.style.removeProperty('color');
          if (el.style.backgroundColor === markerColor) el.style.removeProperty('background-color');
          if (!el.style.length) el.removeAttribute('style');
        }
      } else {
        document.execCommand('foreColor', false, getComputedStyle(editor).color);
        document.execCommand('hiliteColor', false, 'transparent');
      }
    } finally { formatting = false; }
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
  // Lay out either restored surface at its saved scale before scrolling.
  editor.style.fontSize = byId('plain-editor').style.fontSize = 15 * fontScale + "px";
}

function changeFont(delta) {
  fontScale = Math.min(3.0, Math.max(0.5, fontScale + delta));
  pad.zoomView(15 * fontScale);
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


function historyStep(redo) {
  const t = tabs[active];
  if (redo ? pad.redo(t) : pad.undo(t)) {
    revision++; t.dirty = true; renderTabs(); applyFontScale();
    statusMsg.textContent = 'Unsaved changes'; scheduleSave();
  }
}
for (const surface of [editor, byId('plain-editor')]) {
  surface.addEventListener('input', () => { if (!formatting) markDirty(); });
  surface.addEventListener('mouseup', scheduleSave);
  surface.addEventListener('keyup', scheduleSave);
  surface.addEventListener('beforeinput', e => {
    if (formatting) return;
    captureEditor();
    // In formatted text files use the same single line break as Enter.
    // Chromium's soft-break command can append an extra literal LF at EOF.
    if (surface === editor && e.inputType === 'insertLineBreak' && e.cancelable) {
      const anchor = getSelection()?.anchorNode;
      const element = anchor?.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor;
      if (htmlPath(tabs[active].path || '') || element?.closest('li,h1,h2,h3,h4,h5,h6,pre,blockquote,td,th')) return;
      e.preventDefault();
      document.execCommand('insertParagraph');
      return;
    }
    if (['historyUndo','historyRedo'].includes(e.inputType) && e.cancelable) {
      e.preventDefault(); historyStep(e.inputType === 'historyRedo');
    }
  });
  surface.addEventListener('paste', e => {
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    insertPaste(e.clipboardData.getData('text/html'), text);
  });
  surface.addEventListener('drop', e => e.preventDefault());
}
byId('toolbar').addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
// Keyboard shortcuts.
window.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || !ready || closing) return;
  const k = e.key.toLowerCase();
  if (k === 'z' || k === 'y') { e.preventDefault(); historyStep(k === 'y' || e.shiftKey); }
  else if (k === "o") { e.preventDefault(); openFile(); }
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

boot();
