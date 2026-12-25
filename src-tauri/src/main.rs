// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// RichPad 2 — Tauri commands.
//
// The frontend (an HTML/JS UI in ../src) owns the tabs and the WYSIWYG
// editor. The Rust side owns everything that touches disk or needs to be
// trusted: loading/saving the session (with rolling backups), opening and
// saving files, and sanitizing pasted web HTML before it reaches the editor.

use std::sync::Mutex;
use tauri::{Emitter, Manager};
use std::path::{Path, PathBuf};

// Keep launch requests until the editor has restored its session. A notification
// alone would lose Explorer opens arriving while the WebView is still loading.
#[derive(Default)]
struct LaunchFiles(Mutex<Vec<String>>);

impl LaunchFiles {
    fn enqueue(&self, args: impl Iterator<Item=PathBuf>, cwd: &Path) {
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for arg in args.skip(1) {
            if arg.as_os_str().is_empty() { continue; }
            let path = cwd.join(arg);
            if let Some(path) = path.to_str() { pending.push(path.to_owned()); }
        }
    }
}

#[tauri::command]
fn finish_close(app: tauri::AppHandle, files: tauri::State<'_, LaunchFiles>) -> Vec<String> {
    // Synchronous on the Windows UI thread, like the single-instance callback.
    // Do not round-trip to JS between deciding to quit and retiring the receiver.
    let incoming = std::mem::take(&mut *files.0.lock().unwrap_or_else(|e| e.into_inner()));
    if incoming.is_empty() {
        tauri_plugin_single_instance::destroy(&app);
        app.exit(0);
    }
    incoming
}

#[tauri::command]
fn take_launch_files(files: tauri::State<'_, LaunchFiles>) -> Vec<String> {
    std::mem::take(&mut *files.0.lock().unwrap_or_else(|e| e.into_inner()))
}

use richpad2_lib::{self as core, Session};

/// The session file path, resolved once at startup.
struct AppState {
    session_path: std::path::PathBuf,
    /// Last session handed to the frontend, so repeated saves don't rewrite.
    last_saved: Mutex<Option<(Session, Option<String>)>>,
    file_writes: Mutex<()>,
}

#[tauri::command]
async fn load_session(state: tauri::State<'_, AppState>) -> Result<Session, String> {
    let mut last = state.last_saved.lock().map_err(|e| e.to_string())?;
    *last = None;
    let stamp = core::disk_stamp(&state.session_path)?;
    let session = core::restore(&state.session_path)?;
    if stamp != core::disk_stamp(&state.session_path)? { return Err("Session changed while loading".into()); }
    *last = Some((session.clone(), stamp));
    Ok(session)
}

#[tauri::command]
async fn save_session(state: tauri::State<'_, AppState>, session: Session) -> Result<Option<String>, String> {
    // Rolling backup happens inside core::save before the overwrite.
    let mut last = state.last_saved.lock().map_err(|e| e.to_string())?;
    let (before, stamp) = last.as_ref().ok_or("Load the session successfully before saving")?;
    let current = core::disk_stamp(&state.session_path)?;
    if current.is_some() && &current != stamp {
        return Err("Session changed externally. Move the external session.json aside before retrying.".into());
    }
    if before == &session && current.is_some() {
        return Ok(None); // nothing changed; don't churn the backup slots
    }
    // Propagate real disk errors instead of claiming success on a failed
    // write (a read-only app-data dir or full disk must surface, not hide).
    let saved = core::save_checked(&state.session_path, &session, current.as_deref())?;
    *last = Some((session, Some(saved.stamp)));
    Ok(saved.warning)
}

#[tauri::command]
fn restore_backup(state: tauri::State<'_, AppState>) -> Result<Option<Session>, String> {
    core::latest_backup(&state.session_path)
}

#[tauri::command]
async fn open_file_dialog(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Native file picker via the dialog plugin (works on Windows + Linux).
        use tauri_plugin_dialog::DialogExt;
        app.dialog()
            .file()
            .add_filter("Text, Markdown & HTML", &["txt", "md", "markdown", "html", "htm"])
            .add_filter("All files", &["*"])
            .set_title("Open file")
            .blocking_pick_file()
            .and_then(|p| p.into_path().ok())
            .and_then(|path| path.into_os_string().into_string().ok())
            .filter(|s| !s.is_empty())
    }).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_file_dialog(app: tauri::AppHandle, default_name: String) -> Result<Option<serde_json::Value>, String> {
    let choice = tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let picker = app.dialog().file();
        let picker = match default_name.to_ascii_lowercase().rsplit('.').next() {
            Some("html" | "htm") => picker
                .add_filter("HTML", &["html", "htm"])
                .add_filter("Text", &["txt"])
                .add_filter("Markdown", &["md", "markdown"]),
            Some("md" | "markdown") => picker
                .add_filter("Markdown", &["md", "markdown"])
                .add_filter("Text", &["txt"])
                .add_filter("HTML", &["html", "htm"]),
            _ => picker
                .add_filter("Text", &["txt"])
                .add_filter("Markdown", &["md", "markdown"])
                .add_filter("HTML", &["html", "htm"]),
        };
        picker.set_file_name(default_name)
            .set_title("Save file as")
            .blocking_save_file()
            .and_then(|p| p.into_path().ok())
            .and_then(|path| path.into_os_string().into_string().ok())
            .filter(|s| !s.is_empty())
    }).await.map_err(|e| e.to_string())?;
    choice.map(|path| {
        let expected = core::disk_stamp(std::path::Path::new(&path))?;
        Ok(serde_json::json!({"path":path,"expected":expected}))
    }).transpose()
}

/// Native yes/no confirm dialog. WebView2 silently swallows the browser's
/// window.confirm(), so prompts (close-with-unsaved-changes, restore backup)
/// go through here instead. Returns true for Yes/OK.
#[tauri::command]
async fn confirm_dialog(app: tauri::AppHandle, title: String, message: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind, DialogExt};
        app.dialog()
            .message(message)
            .title(title)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::YesNo)
            .blocking_show()
    }).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_file(path: String) -> Result<FileContents, String> {
    let (text, bom, stamp) = core::read_document(path.as_ref())?;
    let is_html = path
        .to_ascii_lowercase()
        .ends_with(".html")
        || path.to_ascii_lowercase()
        .ends_with(".htm");
    Ok(FileContents { text, is_html, bom, stamp })
}

#[derive(serde::Serialize)]
struct FileContents {
    text: String,
    is_html: bool,
    bom: bool,
    stamp: String,
}

#[tauri::command]
async fn write_file(
    state: tauri::State<'_, AppState>,
    path: String,
    contents: String,
    expected: Option<String>,
) -> Result<core::WriteReceipt, String> {
    let _guard = state.file_writes.lock().map_err(|e| e.to_string())?;
    core::write_document(path.as_ref(), &contents, expected.as_deref())
}

/// Sanitize pasted web HTML so it is safe to drop into the editor.
#[tauri::command]
async fn sanitize_paste(html: String) -> String {
    core::sanitize(&html)
}

fn main() {
    let session_path = core::session_file().expect("Cannot locate the RichPad session directory");
    // Give debug integration tests their own notes. Release always uses the normal path.
    #[cfg(debug_assertions)]
    let session_path = std::env::var_os("RICHPAD_TEST_DIR")
        .map(|d| std::path::PathBuf::from(d).join("session.json"))
        .unwrap_or(session_path);
    let state = AppState {
        session_path,
        last_saved: Mutex::new(None),
        file_writes: Mutex::new(()),
    };

    let files = LaunchFiles::default();
    files.enqueue(std::env::args_os().map(PathBuf::from), &std::env::current_dir().unwrap_or_default());
    tauri::Builder::default()
        .manage(files)
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if args.len() > 1 {
                app.state::<LaunchFiles>().enqueue(args.into_iter().map(PathBuf::from), Path::new(&cwd));
                let _ = app.emit("richpad-open", ());
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Remember window size/position across restarts (Windows + Linux).
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            finish_close,
            take_launch_files,
            load_session,
            save_session,
            restore_backup,
            open_file_dialog,
            save_file_dialog,
            confirm_dialog,
            read_file,
            write_file,
            sanitize_paste,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}