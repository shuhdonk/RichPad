// RichPad 2 — Rust core: session persistence with rolling backups, and the
// HTML sanitizer used for pasted web content.
//
// Ported from the egui version (projects\richpad-legacy-egui). The session
// file lives in the platform app-data dir and is snapshotted with a 5-slot
// rolling backup BEFORE every write, so a crash, a bad save, or a schema
// change can never destroy the user's tabs.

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
    /// The editable document. Rich tabs hold HTML; plain tabs hold text.
    pub content: String,
    pub dirty: bool,
    /// True when this tab's content is HTML (rich) rather than plain text.
    pub is_rich: bool,
    /// For plain tabs opened from a file: the file's ORIGINAL text, kept so
    /// saving round-trips the exact bytes instead of re-serializing HTML.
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
    /// The text the user had selected in this tab when it was last captured,
    /// stored as the literal selected text (NOT character offsets). On reopen
    /// the app finds this text in the tab and re-selects it. Empty string = no
    /// selection. Works best for plain text; rich-text selections spanning
    /// block boundaries may not always restore. #[serde(default)] so old
    /// session files (without this field) deserialize cleanly.
    #[serde(default)]
    pub selection: String,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq)]
#[serde(default)]
pub struct Session {
    pub tabs: Vec<Tab>,
    pub active: usize,
    /// Editor font scale (1.0 = 100%). Sent by the frontend; kept here so it
    /// persists across restarts. Defaults to 1.0 for old session files.
    #[serde(default = "default_font_scale")]
    pub font_scale: f64,
}

fn default_font_scale() -> f64 {
    1.0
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
        }
    }
}

/// Session file location: %LOCALAPPDATA%\RichPad2 (Windows) or
/// ~/.local/share/RichPad2 (Linux). Same idea as the egui version.
pub fn session_file() -> PathBuf {
    let mut dir = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
    dir.push("RichPad2");
    let _ = std::fs::create_dir_all(&dir);
    dir.push("session.json");
    dir
}

const BACKUP_SLOTS: usize = 5;

fn backup_path(path: &Path, slot: usize) -> PathBuf {
    path.with_file_name(format!("session.{}.json.bak", slot))
}

/// Rotate the current session.json into the backup slots BEFORE overwriting
/// it. Slot 0 is the most recent backup; the oldest falls off the end.
///
/// On Windows a rename over an existing file fails, so we remove the
/// destination first. If a shift fails we still write slot 0 (the current
/// session is the most valuable thing to preserve); the older slots simply
/// may not rotate perfectly, which is acceptable versus losing everything.
pub fn make_backup(path: &Path) {
    let Ok(current) = std::fs::read(path) else { return };
    for slot in (1..BACKUP_SLOTS).rev() {
        let from = backup_path(path, slot - 1);
        let to = backup_path(path, slot);
        if from.exists() {
            let _ = std::fs::remove_file(&to); // Windows: rename over existing fails
            let _ = std::fs::rename(&from, &to);
        }
    }
    let _ = std::fs::write(backup_path(path, 0), current);
}

/// The most recent backup that parses, if any.
pub fn latest_backup(path: &Path) -> Option<Session> {
    for slot in 0..BACKUP_SLOTS {
        let bp = backup_path(path, slot);
        if let Ok(json) = std::fs::read_to_string(&bp) {
            if let Ok(s) = serde_json::from_str::<Session>(&json) {
                return Some(s);
            }
        }
    }
    None
}

pub fn save(path: &Path, session: &Session) -> Result<(), String> {
    // Preserve the current on-disk session in a backup slot BEFORE touching
    // it, so no future write can destroy it outright.
    make_backup(path);
    let json = serde_json::to_string(session).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    // Prefer an atomic rename; on Windows a rename over an existing file
    // fails, so fall back to copy. Only remove the temp on success so a
    // failure never leaves neither file.
    if std::fs::rename(&tmp, path).is_err() {
        std::fs::copy(&tmp, path).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(())
}

pub fn restore(path: &Path) -> Session {
    if let Ok(json) = std::fs::read_to_string(path) {
        if let Ok(s) = serde_json::from_str::<Session>(&json) {
            return s;
        }
    }
    // session.json missing or unparseable: try the rolling backups before
    // giving up, so a single bad file can't wipe the user's session.
    latest_backup(path).unwrap_or_default()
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
    sanitize_node(&doc.root_element(), &mut out);
    out
}

const DROP_TAGS: &[&str] = &[
    "script", "style", "head", "meta", "link", "title", "iframe", "object",
    "embed", "form", "input", "button", "select", "textarea", "noscript",
    "svg", "math", "canvas", "video", "audio", "source", "track", "map",
    "area", "base", "param", "template", "slot",
];

/// Tags whose TEXT CONTENT should still be kept (their children rendered).
const KEEP_TEXT_OF: &[&str] = &["html", "body", "div", "span", "font", "center", "section", "article", "main", "header", "footer", "nav", "aside"];

fn sanitize_node(node: &scraper::element_ref::ElementRef<'_>, out: &mut String) {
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
                if KEEP_TEXT_OF.contains(&tag) {
                    // Unwrap: keep children, drop the wrapper.
                    sanitize_node(&el, out);
                    continue;
                }
                // Known-safe structural tag: keep it with filtered attributes.
                out.push('<');
                out.push_str(tag);
                push_safe_attrs(&el, out);
                out.push('>');
                if tag == "br" || tag == "hr" || tag == "img" || tag == "wbr" {
                    // Void elements: no closing tag.
                    continue;
                }
                sanitize_node(&el, out);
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
            "style" => {
                if let Some(clean) = sanitize_style(v) {
                    out.push_str(" style=\"");
                    out.push_str(&escape_attr(&clean));
                    out.push('"');
                }
            }
            "href" => {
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
            "font-weight" | "font-style" | "text-decoration" | "text-align" => {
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
    if lower.contains("url") || lower.contains("expression") || lower.contains("javascript") {
        return false;
    }
    true
}

fn escape_text(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn escape_attr(s: &str) -> String {
    s.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}