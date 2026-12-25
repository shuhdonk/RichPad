// RichPad 2 — Rust core: session persistence with rolling backups, and the
// HTML sanitizer used for pasted web content.
//
// Ported from the egui version (projects\richpad-legacy-egui). The session
// file lives in the platform app-data dir and is snapshotted with a 5-slot
// rolling backup spaced across autosaves.

use std::{fs, io::{self, Write}, time::Duration};
use sha2::{Digest, Sha256};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------------------
// Session model
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Default, PartialEq)]
#[serde(default)]
pub struct Tab {
    pub name: String,
    pub path: Option<PathBuf>,
    /// Rich HTML or legacy plain-tab markup; empty for current plain tabs.
    pub content: String,
    pub dirty: bool,
    /// True when this tab's content is HTML (rich) rather than plain text.
    pub is_rich: bool,
    /// Current LF-normalized text; eol and bom hold the disk representation.
    #[serde(default)]
    pub plain: Option<String>,
    /// The tab's current text / highlight color, so the toolbar swatches
    /// survive a tab switch and a restart. Empty string = default.
    /// #[serde(default)] makes old session files (without these fields)
    /// deserialize cleanly.
    #[serde(default)]
    pub fore_color: String,
    #[serde(default)]
    pub back_color: String,
    /// Legacy selection value; retained for session compatibility only.
    #[serde(default)]
    pub selection: String,
    /// 0 = unversioned/legacy, 2 = literal selected text in selection_v2.
    #[serde(default)]
    pub selection_version: u32,
    /// Literal selected text for plain tabs. Restored only when it occurs
    /// exactly once and the resulting DOM range equals the saved text.
    #[serde(default)]
    pub selection_v2: String,
    /// Exact per-tab endpoints and viewport. Older sessions lack this field.
    #[serde(default)]
    pub selection_range: String,
    pub stamp: Option<String>,
    pub bom: bool,
    pub eol: String,
    pub plain_version: u32,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
pub struct Session {
    pub tabs: Vec<Tab>,
    #[serde(default)]
    pub active: usize,
    /// Editor font scale (1.0 = 100%). Sent by the frontend; kept here so it
    /// persists across restarts. Defaults to 1.0 for old session files.
    #[serde(default = "default_font_scale")]
    pub font_scale: f64,
}

fn default_font_scale() -> f64 {
    1.0
}

impl Default for Session {
    fn default() -> Self {
        Self { tabs: Vec::new(), active: 0, font_scale: default_font_scale() }
    }
}

impl Tab {
    pub fn untitled(n: usize) -> Self {
        Self {
            name: if n == 1 { "Untitled".into() } else { format!("Untitled {}", n) },
            path: None,
            content: String::new(),
            dirty: false,
            is_rich: false,
            plain: None,
            fore_color: String::new(),
            back_color: String::new(),
            selection: String::new(),
            selection_version: 0,
            selection_v2: String::new(),
            selection_range: String::new(),
            ..Self::default()
        }
    }
}

/// Session file location: %LOCALAPPDATA%\RichPad2 (Windows) or
/// ~/.local/share/RichPad2 (Linux). Same idea as the egui version.
pub fn session_file() -> Option<PathBuf> {
    Some(dirs::data_local_dir()?.join("RichPad2").join("session.json"))
}

const BACKUP_SLOTS: usize = 5;
const BACKUP_INTERVAL: Duration = Duration::from_secs(300);

fn backup_path(path: &Path, slot: usize) -> PathBuf {
    path.with_file_name(format!("session.{}.json.bak", slot))
}

fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn stamp(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

pub fn read_document(path: &Path) -> Result<(String, bool, String), String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let digest = stamp(&bytes);
    let mut text = String::from_utf8(bytes).map_err(|_| "Not a UTF-8 file (UTF-16 is unsupported)")?;
    if text.contains('\0') {
        return Err("Binary or UTF-16 file; please convert to UTF-8".into());
    }
    let bom = text.starts_with('\u{feff}');
    if bom {
        text.remove(0);
    }
    Ok((text, bom, digest))
}

// Stage and sync on the target volume. Never fall back to truncating the
// destination if atomic replacement fails (e.g. a Windows sharing violation).
fn stage(path: &Path, bytes: &[u8]) -> io::Result<tempfile::NamedTempFile> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

pub fn disk_stamp(path: &Path) -> Result<Option<String>, String> {
    Ok(optional(fs::read(path)).map_err(|e| e.to_string())?.as_deref().map(stamp))
}

#[derive(serde::Serialize)]
pub struct WriteReceipt {
    pub stamp: String,
    pub warning: Option<String>,
}

pub fn write_document(path: &Path, text: &str, expected: Option<&str>) -> Result<WriteReceipt, String> {
    let bytes = text.as_bytes();
    let tmp = stage(path, bytes).map_err(|e| e.to_string())?;
    if let Some(meta) = optional(fs::symlink_metadata(path)).map_err(|e| e.to_string())? {
        if !meta.is_file() || meta.permissions().readonly() {
            return Err("Cannot replace a link, non-file or read-only file; use Save As".into());
        }
        #[cfg(unix)]
        tmp.as_file().set_permissions(meta.permissions()).map_err(|e| e.to_string())?;
    }
    if expected.is_none() {
        tmp.persist_noclobber(path).map_err(|e| format!("Cannot create new file; destination may have changed: {}", e.error))?;
        return Ok(WriteReceipt { stamp: stamp(bytes), warning: None });
    }
    // Deny in-place writers while validating and replacing. Delete sharing
    // remains necessary for Windows rename, so a competing rename can still race.
    #[cfg(windows)]
    let _guard = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new().read(true).share_mode(1 | 4).open(path)
            .map_err(|e| format!("File changed, missing or busy: {e}"))?
    };
    if let Some(expected) = expected {
        let current = optional(fs::read(path)).map_err(|e| e.to_string())?;
        if current.as_deref().map(stamp).as_deref() != Some(expected) {
            return Err("File changed or disappeared on disk; use Save As to avoid overwriting changes".into());
        }
    }
    // ReplaceFileW preserves the destination's ACL, unlike moving a file
    // with permissions inherited from its parent directory over the original.
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
        let wide = |p: &Path| p.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<_>>();
        let dest = wide(path);
        let staged = tmp.into_temp_path(); // close the write handle before replacement
        let src = wide(&staged);
        // Validate what was actually displaced, not just what we saw before
        // the call. Never discard an unverified version, even on partial failure.
        let dir = tempfile::Builder::new().prefix("RichPad-recovery-")
            .tempdir_in(path.parent().unwrap_or(Path::new("."))).map_err(|e| e.to_string())?.keep();
        let displaced = dir.join("previous");
        let backup = wide(&displaced);
        // SAFETY: all paths are NUL-terminated and alive throughout the call.
        let ok = unsafe { ReplaceFileW(dest.as_ptr(), src.as_ptr(), backup.as_ptr(),
            0, std::ptr::null(), std::ptr::null()) };
        if ok == 0 {
            let error = io::Error::last_os_error();
            let _ = fs::remove_dir(&dir); // succeeds only if empty
            return Err(format!("{error}. Check for a recovery copy at {}", displaced.display()));
        }
        drop(_guard);
        let warning = verify_displaced(&displaced, expected.unwrap());
        let _ = fs::remove_dir(&dir);
        return Ok(WriteReceipt { stamp: stamp(bytes), warning });
    }
    #[cfg(not(windows))]
    {
        tmp.persist(path).map_err(|e| e.error.to_string())?;
        Ok(WriteReceipt { stamp: stamp(bytes), warning: None })
    }
}

#[cfg(windows)]
fn verify_displaced(path: &Path, expected: &str) -> Option<String> {
    match disk_stamp(path) {
        Ok(Some(actual)) if actual == expected => (),
        Ok(Some(_)) => return Some(format!("Save replaced an unexpected version. Check recovery file: {}", path.display())),
        _ => return Some(format!("File saved but previous version could not be verified. Check recovery file: {}", path.display())),
    }
    // Commit and verification succeeded. A locked cleanup copy must not
    // discard the new stamp and turn the next save into a false conflict.
    if let Err(e) = fs::remove_file(path) {
        return Some(format!("Saved; previous copy retained at {}: {e}", path.display()));
    }
    None
}

fn make_backup(path: &Path, current: &[u8]) -> io::Result<()> {
    if serde_json::from_slice::<Session>(current).is_err() {
        // Do not rotate broken data into good slots or overwrite forensic copies.
        let mut copy = tempfile::Builder::new().prefix("session.corrupt-").suffix(".json")
            .tempfile_in(path.parent().unwrap_or(Path::new(".")))?;
        copy.write_all(current)?;
        copy.as_file().sync_all()?;
        copy.keep().map_err(|e| e.error)?;
        return Ok(());
    }
    let newest = backup_path(path, 0);
    if let Some(meta) = optional(fs::metadata(&newest))? {
        if meta.modified()?.elapsed().is_ok_and(|age| age < BACKUP_INTERVAL) {
            return Ok(());
        }
    }
    let tmp = stage(&newest, current)?;
    for slot in (1..BACKUP_SLOTS).rev() {
        let from = backup_path(path, slot - 1);
        if from.try_exists()? {
            fs::rename(from, backup_path(path, slot))?;
        }
    }
    tmp.persist(newest).map_err(|e| e.error)?;
    Ok(())
}

pub fn latest_backup(path: &Path) -> Result<Option<Session>, String> {
    for slot in 0..BACKUP_SLOTS {
        let bytes = optional(fs::read(backup_path(path, slot))).map_err(|e| e.to_string())?;
        if let Some(json) = bytes {
            if let Ok(s) = serde_json::from_slice::<Session>(&json) {
                return Ok(Some(clean_session(s)));
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
fn save(path: &Path, session: &Session) -> Result<WriteReceipt, String> {
    save_checked(path,session,disk_stamp(path)?.as_deref())
}

pub fn save_checked(path: &Path, session: &Session, expected: Option<&str>) -> Result<WriteReceipt, String> {
    let json = serde_json::to_vec(session).map_err(|e| e.to_string())?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    if let Some(current) = optional(fs::read(path)).map_err(|e| e.to_string())? {
        make_backup(path, &current).map_err(|e| format!("Session backup failed: {e}"))?;
    }
    write_document(path, std::str::from_utf8(&json).map_err(|e| e.to_string())?, expected)
}

fn clean_session(mut session: Session) -> Session {
    for tab in &mut session.tabs {
        if tab.is_rich {
            // Browser innerHTML serializes PRE without its parser-only first LF.
            static PRE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
            let pre = PRE.get_or_init(|| regex::Regex::new(r#"(?i)<pre(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>"#).unwrap());
            tab.content = sanitize(&pre.replace_all(&tab.content, "$0\n"));
        }
    }
    session
}

pub fn restore(path: &Path) -> Result<Session, String> {
    if let Some(bytes) = optional(fs::read(path)).map_err(|e| e.to_string())? {
        if let Ok(session) = serde_json::from_slice(&bytes) {
            return Ok(clean_session(session));
        }
    }
    Ok(latest_backup(path)?.unwrap_or_default())
}

// ---------------------------------------------------------------------------
// HTML sanitizer for pasted web content
// ---------------------------------------------------------------------------
//
// We keep the tags/structure that make a paste look like the page (headings,
// lists, tables, bold/italic, colors) but strip anything dangerous or noisy:
// scripts, styles, iframes, event handlers, javascript: URLs. The result is
// inserted into a contenteditable pane, so it must not be able to run code.

/// Sanitize pasted HTML: keep structure + safe styling, strip executable or
/// irrelevant markup. Returns HTML safe to drop into the editor.
pub fn sanitize(html: &str) -> String {
    let doc = scraper::Html::parse_fragment(html);
    let mut out = String::new();
    sanitize_node(&doc.root_element(), &mut out, 0);
    out
}

const DROP_TAGS: &[&str] = &[
    "script", "style", "head", "meta", "link", "title", "iframe", "object",
    "embed", "form", "input", "button", "select", "textarea", "noscript",
    "svg", "math", "canvas", "video", "audio", "source", "track", "map",
    "area", "base", "param", "template", "slot",
];

// Anything else is unwrapped, never emitted as a raw tag name.
const KEEP_TAGS: &[&str] = &[
    "a", "b", "strong", "i", "em", "u", "s", "strike", "del", "ins", "mark",
    "small", "sup", "sub", "kbd", "samp", "var", "code", "pre", "blockquote", "div", "span", "font",
    "p", "br", "hr", "wbr", "center", "h1", "h2", "h3", "h4", "h5", "h6",
    "nav", "aside", "figure", "figcaption", "address",
    "ol", "ul", "li", "dl", "dt", "dd", "table", "caption", "thead", "tbody",
    "tfoot", "tr", "th", "td", "section", "article", "header", "footer", "main",
];

fn sanitize_node(node: &scraper::element_ref::ElementRef<'_>, out: &mut String, depth: usize) {
    if depth >= 128 {
        // Avoid recursive stack exhaustion without dropping deeply nested text.
        for text in node.text() {
            out.push_str(&escape_text(text));
        }
        return;
    }
    for child in node.children() {
        match child.value() {
            scraper::node::Node::Text(t) => {
                // Keep text verbatim (escaped); the browser renders it.
                out.push_str(&escape_text(&t.to_string()));
            }
            scraper::node::Node::Comment(_) => {}
            _ => {
                let Some(el) = scraper::element_ref::ElementRef::wrap(child) else { continue };
                let tag = el.value().name();
                if DROP_TAGS.contains(&tag) {
                    continue; // drop entirely, including content
                }
                if !KEEP_TAGS.contains(&tag) {
                    // Unwrap: keep children, drop the wrapper.
                    sanitize_node(&el, out, depth + 1);
                    continue;
                }
                // Known-safe structural tag: keep it with filtered attributes.
                out.push('<');
                out.push_str(tag);
                push_safe_attrs(&el, out);
                out.push('>');
                if tag == "br" || tag == "hr" || tag == "wbr" {
                    // Void elements: no closing tag.
                    continue;
                }
                sanitize_node(&el, out, depth + 1);
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
        }
    }
}

/// Keep only the attributes that affect appearance/structure, never behavior.
fn push_safe_attrs(el: &scraper::element_ref::ElementRef<'_>, out: &mut String) {
    for (k, v) in el.value().attrs() {
        let key = k.to_ascii_lowercase();
        match key.as_str() {
            "type" if el.value().name() == "ol" && matches!(v,"a"|"A"|"i"|"I"|"1") => {
                out.push_str(&format!(" type=\"{v}\""));
            }
            "start" | "value" if (key == "start" && el.value().name() == "ol") || (key == "value" && el.value().name() == "li") => {
                if let Ok(number) = v.parse::<i32>() { out.push_str(&format!(" {key}=\"{number}\"")); }
            }
            "class" if el.value().name() == "br" && v == "pad-caret" => out.push_str(" class=\"pad-caret\""),
            "style" => {
                if let Some(clean) = sanitize_style(v) {
                    out.push_str(" style=\"");
                    out.push_str(&escape_attr(&clean));
                    out.push('"');
                }
            }
            "color" if el.value().name() == "font" && is_safe_color(v.trim()) => {
                out.push_str(" color=\"");
                out.push_str(&escape_attr(v.trim()));
                out.push('"');
            }
            "href" if el.value().name() == "a" => {
                // Only http(s)/mailto links; strip everything else.
                let lower = v.trim().to_ascii_lowercase();
                if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:") {
                    out.push_str(" href=\"");
                    out.push_str(&escape_attr(v));
                    out.push('"');
                }
            }
            "colspan" | "rowspan" => {
                if v.chars().all(|c| c.is_ascii_digit()) && !v.is_empty() {
                    out.push(' ');
                    out.push_str(&key);
                    out_str(out, "=\"");
                    out_str(out, v);
                    out_str(out, "\"");
                }
            }
            "align" | "width" | "height" => {
                // Benign presentation attributes, but the VALUE must be
                // escaped: it comes from untrusted pasted HTML and a quote in
                // it would otherwise break out of the attribute and inject a
                // live handler (e.g. onmouseover) into the editor.
                out.push(' ');
                out_str(out, &key);
                out_str(out, "=\"");
                out_str(out, &escape_attr(v));
                out_str(out, "\"");
            }
            _ => {} // drop everything else (onclick, src, etc.)
        }
    }
}

fn out_str(out: &mut String, s: &str) {
    out.push_str(s);
}

/// Keep only color/background/font styling from a style attribute; drop
/// anything that could load resources or run code.
fn sanitize_style(style: &str) -> Option<String> {
    let mut kept: Vec<String> = Vec::new();
    for decl in style.split(';') {
        let Some((prop, val)) = decl.split_once(':') else { continue };
        let prop = prop.trim().to_ascii_lowercase();
        let val = val.trim();
        match prop.as_str() {
            "color" | "background" | "background-color" => {
                if is_safe_color(val) {
                    kept.push(format!("{}:{}", prop, val));
                }
            }
            "white-space" if matches!(val.to_ascii_lowercase().as_str(), "pre-wrap" | "pre" | "break-spaces") => {
                kept.push(format!("white-space:{}", val.to_ascii_lowercase()));
            }
            "font-weight" | "font-style" | "text-decoration" | "text-decoration-line" | "text-align"
                if val.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-')) => {
                kept.push(format!("{}:{}", prop, val));
            }
            _ => {}
        }
    }
    if kept.is_empty() {
        None
    } else {
        Some(kept.join(";"))
    }
}

/// Accept only plain color values (no url(), no expression()).
fn is_safe_color(v: &str) -> bool {
    let lower = v.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|c| c.is_ascii_hexdigit());
    }
    if let Some((name, args)) = lower.split_once('(') {
        return matches!(name, "rgb" | "rgba" | "hsl" | "hsla")
            && args.strip_suffix(')').is_some_and(|values| {
                !values.is_empty() && values.bytes().all(|c| c.is_ascii_digit() || b" ,.%+-/".contains(&c))
            });
    }
    !lower.is_empty() && lower.bytes().all(|c| c.is_ascii_alphabetic())
}

fn escape_text(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn escape_attr(s: &str) -> String {
    s.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(n: usize) -> Session {
        Session { tabs: vec![Tab::untitled(n)], active: 0, font_scale: 1.0 }
    }

    #[test]
    fn legacy_tabs_and_document_metadata_round_trip() {
        let mut session: Session = serde_json::from_str(r#"{"tabs":[{"name":"old"}]}"#).unwrap();
        let tab = &mut session.tabs[0];
        assert!(!tab.bom && tab.stamp.is_none());
        tab.bom = true;
        tab.stamp = Some("stamp".into());
        tab.plain_version = 1;
        tab.eol = "\r\n".into();
        tab.plain = Some("a\nb".into());
        let bytes = serde_json::to_vec(&session).unwrap();
        assert!(session == serde_json::from_slice::<Session>(&bytes).unwrap());
    }

    #[test]
    fn utf8_only_and_bom_included_in_stamp() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.txt");
        for invalid in [&b"a\xff"[..], b"\xff\xfeA\0", b"\xfe\xff\0A", b"A\0B\0"] {
            fs::write(&file, invalid).unwrap();
            assert!(read_document(&file).is_err());
        }
        fs::remove_file(&file).unwrap();
        let before = write_document(&file, "\u{feff}猫\r\n", None).unwrap().stamp;
        let (text, bom, digest) = read_document(&file).unwrap();
        assert!(bom);
        assert_eq!(text, "猫\r\n");
        assert_eq!(before, digest);
        let after = write_document(&file, &text, Some(&before)).unwrap().stamp;
        assert_ne!(before, after);
        assert_eq!(read_document(&file).unwrap(), (text, false, after));
    }

    #[test]
    fn stale_or_deleted_files_are_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.txt");
        let before = write_document(&file, "old", None).unwrap().stamp;
        fs::write(&file, "new").unwrap();
        assert!(write_document(&file, "collision", None).is_err());
        assert!(write_document(&file, "oops", Some(&before)).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "new");
        fs::remove_file(&file).unwrap();
        assert!(write_document(&file, "oops", Some(&before)).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn backups_are_spaced_and_corruption_is_preserved() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("session.json");
        for n in 1..=3 {
            save(&file, &sample(n)).unwrap();
        }
        assert!(latest_backup(&file).unwrap() == Some(sample(1)));
        assert!(!backup_path(&file, 1).exists());
        let older = std::time::SystemTime::now() - BACKUP_INTERVAL - Duration::from_secs(5);
        fs::OpenOptions::new().write(true).open(backup_path(&file, 0)).unwrap()
            .set_modified(older).unwrap();
        save(&file, &sample(4)).unwrap();
        assert!(latest_backup(&file).unwrap() == Some(sample(3)));
        assert!(backup_path(&file, 1).exists());
        fs::write(&file, b"broken").unwrap();
        assert!(restore(&file).unwrap() == sample(3));
        save(&file, &sample(5)).unwrap();
        let corrupt = fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().path())
            .find(|p| p.file_name().unwrap().to_string_lossy().starts_with("session.corrupt-"))
            .unwrap();
        assert_eq!(fs::read(corrupt).unwrap(), b"broken");
        assert!(latest_backup(&file).unwrap() == Some(sample(3)));
    }

    #[test]
    fn session_io_errors_are_not_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("session.json");
        fs::create_dir(&file).unwrap();
        assert!(restore(&file).is_err());
        assert!(save(&file, &sample(1)).is_err());
        assert!(file.is_dir());
    }

    #[test]
    #[cfg(windows)]
    fn verified_cleanup_lock_does_not_fail_save() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let previous = dir.path().join("previous");
        fs::write(&previous, b"original").unwrap();
        let exclusive = fs::OpenOptions::new().read(true).share_mode(0).open(&previous).unwrap();
        assert!(verify_displaced(&previous, &stamp(b"original")).unwrap().contains("could not be verified"));
        drop(exclusive);
        let guard = fs::OpenOptions::new().read(true).share_mode(1).open(&previous).unwrap();
        assert!(verify_displaced(&previous, &stamp(b"original")).unwrap().contains("retained"));
        assert!(previous.exists());
        drop(guard);
        assert!(verify_displaced(&previous, &stamp(b"original")).is_none());
        assert!(!previous.exists());
    }

    #[test]
    #[cfg(windows)]
    fn competing_version_is_retained() {
        let dir = tempfile::tempdir().unwrap();
        let previous = dir.path().join("previous");
        fs::write(&previous, "other writer").unwrap();
        assert!(verify_displaced(&previous, &stamp(b"original")).unwrap().contains("unexpected"));
        assert_eq!(fs::read(&previous).unwrap(), b"other writer");
    }

    #[test]
    fn styled_pre_keeps_blank_lines() {
        let mut s = sample(1);
        s.tabs[0].is_rich = true;
        s.tabs[0].content = "<pre style=\"color:red\">\n\nabc</pre>".into();
        for _ in 0..3 {
            s = clean_session(s);
            assert!(s.tabs[0].content.ends_with(">\n\nabc</pre>"));
        }
    }

    #[test]
    fn restored_rich_tabs_are_sanitized() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        let mut s = sample(1);
        s.tabs[0].is_rich = true;
        s.tabs[0].content = "<div onclick='bad()'>safe</div>".into();
        save(&path, &s).unwrap();
        assert_eq!(restore(&path).unwrap().tabs[0].content, "<div>safe</div>");
        save(&path, &sample(2)).unwrap();
        assert_eq!(latest_backup(&path).unwrap().unwrap().tabs[0].content, "<div>safe</div>");
    }

    #[test]
    fn safe_wrappers_colors_and_pre_wrap_survive() {
        let code = "<kbd>key</kbd><samp>val</samp><var>key</var>";
        assert_eq!(sanitize(code), code);
        let list = r#"<ol start="2" type="i"><li value="4">four</li></ol>"#;
        let clean = sanitize(list);
        for attr in ["start=\"2\"", "type=\"i\"", "value=\"4\""] { assert!(clean.contains(attr)); }
        for value in ["pre", "break-spaces"] {
            let html = format!("<span style=\"white-space:{value}\">a\n  b</span>");
            assert_eq!(sanitize(&html), html);
        }
        let html = r##"<div style="white-space: pre-wrap" onclick="bad()"><span style="color: rgb(1, 2, 3);background:url(x)"><font color="#ffeedd">x</font></span></div>"##;
        let expected = r##"<div style="white-space:pre-wrap"><span style="color:rgb(1, 2, 3)"><font color="#ffeedd">x</font></span></div>"##;
        assert_eq!(sanitize(html), expected);
        let unsafe_html = r#"<script>bad()</script><span style="background:u\72l(x);font-weight:var(--bad)"><a href="javascript:bad()">x</a></span>"#;
        assert_eq!(sanitize(unsafe_html), "<span><a>x</a></span>");
    }
}
