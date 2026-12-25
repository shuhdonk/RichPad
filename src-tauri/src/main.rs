// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// RichPad 2 — Tauri commands.
//
// The frontend (an HTML/JS UI in ../src) owns the tabs and the WYSIWYG
// editor. The Rust side owns everything that touches disk or needs to be
// trusted: loading/saving the session (with rolling backups), opening and
// saving files, and sanitizing pasted web HTML before it reaches the editor.

use std::sync::Mutex;

use richpad2_lib::{self as core, Session};

/// The session file path, resolved once at startup.
struct AppState {
    session_path: std::path::PathBuf,
    /// Last session handed to the frontend, so repeated saves don't rewrite.
    last_saved: Mutex<Option<Session>>,
}

#[tauri::command]
fn load_session(state: tauri::State<'_, AppState>) -> Session {
    core::restore(&state.session_path)
}

#[tauri::command]
fn save_session(state: tauri::State<'_, AppState>, session: Session) -> Result<(), String> {
    // Rolling backup happens inside core::save before the overwrite.
    let before = state.last_saved.lock().unwrap().clone();
    let unchanged = before.as_ref().map(|b| b == &session).unwrap_or(false);
    if unchanged {
        return Ok(()); // nothing changed; don't churn the backup slots
    }
    // Propagate real disk errors instead of claiming success on a failed
    // write (a read-only app-data dir or full disk must surface, not hide).
    core::save(&state.session_path, &session)?;
    *state.last_saved.lock().unwrap() = Some(session);
    Ok(())
}

#[tauri::command]
fn restore_backup(state: tauri::State<'_, AppState>) -> Option<Session> {
    core::latest_backup(&state.session_path)
}

#[tauri::command]
fn open_file_dialog(app: tauri::AppHandle) -> Option<String> {
    // Native file picker via the dialog plugin (works on Windows + Linux).
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .file()
        .add_filter("Text & Markdown", &["txt", "md", "markdown", "html", "htm"])
        .add_filter("All files", &["*"])
        .set_title("Open file")
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok())
        .map(|path| path.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
}

#[tauri::command]
fn save_file_dialog(app: tauri::AppHandle, default_name: String) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .file()
        .add_filter("Markdown", &["md"])
        .add_filter("Text", &["txt"])
        .set_file_name(default_name)
        .set_title("Save file as")
        .blocking_save_file()
        .and_then(|p| p.into_path().ok())
        .map(|path| path.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
}

/// Native yes/no confirm dialog. WebView2 silently swallows the browser's
/// window.confirm(), so prompts (close-with-unsaved-changes, restore backup)
/// go through here instead. Returns true for Yes/OK.
#[tauri::command]
fn confirm_dialog(app: tauri::AppHandle, title: String, message: String) -> bool {
    use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind, DialogExt};
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNo)
        .blocking_show()
}

#[tauri::command]
fn read_file(path: String) -> Result<FileContents, String> {
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    let is_html = path
        .to_ascii_lowercase()
        .ends_with(".html")
        || path.to_ascii_lowercase()
        .ends_with(".htm");
    Ok(FileContents { text, is_html })
}

#[derive(serde::Serialize)]
struct FileContents {
    text: String,
    is_html: bool,
}

#[tauri::command]
fn write_file(path: String, contents: String) -> Result<(), String> {
    std::fs::write(&path, contents).map_err(|e| e.to_string())
}

/// Sanitize pasted web HTML so it is safe to drop into the editor.
#[tauri::command]
fn sanitize_paste(html: String) -> String {
    core::sanitize(&html)
}

fn main() {
    let session_path = core::session_file();
    let state = AppState {
        session_path,
        last_saved: Mutex::new(None),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Remember window size/position across restarts (Windows + Linux).
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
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