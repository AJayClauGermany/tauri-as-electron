//! `webContents.startDrag({ file | files, icon })` (docs/ROADMAP.md E12):
//! drag files out of a window into the file manager or another app, with
//! CrabNebula's `drag` crate (feature `start-drag`). Like Electron, it is
//! called from a page's `dragstart` (through IPC), while the mouse button is
//! still down.

use serde_json::Value;
#[allow(unused_imports)]
use tauri::{Manager, Runtime};

use crate::MAIN_LABEL;

#[tauri::command]
pub async fn start_drag<R: Runtime>(
    webview: tauri::Webview<R>,
    label: String,
    files: Vec<String>,
    icon: Option<Vec<u8>>,
) -> Result<bool, Value> {
    if webview.label() != MAIN_LABEL {
        return Err(serde_json::json!({ "message": "the main process starts drags" }));
    }
    #[cfg(all(desktop, feature = "start-drag"))]
    {
        let app = webview.app_handle().clone();
        // A view's label names its webview; the drag starts from its window.
        let Some(window) = crate::views::find(&app, &label).map(|webview| webview.window()) else {
            return Ok(false);
        };
        let paths: Vec<std::path::PathBuf> = files.into_iter().map(Into::into).collect();
        if paths.is_empty() {
            return Ok(false);
        }
        // A transparent pixel when there is no icon (Electron requires one; the crate does too).
        let image = drag::Image::Raw(icon.unwrap_or_else(|| TRANSPARENT_PNG.to_vec()));
        let (done, result) = std::sync::mpsc::channel();
        window
            .run_on_main_thread({
                let window = window.clone();
                move || {
                    let item = drag::DragItem::Files(paths);
                    let callback = |_result, _position| {};
                    #[cfg(any(
                        target_os = "linux",
                        target_os = "dragonfly",
                        target_os = "freebsd",
                        target_os = "netbsd",
                        target_os = "openbsd"
                    ))]
                    let started = window
                        .gtk_window()
                        .map_err(|e| e.to_string())
                        .and_then(|gtk| {
                            drag::start_drag(&gtk, item, image, callback, Default::default())
                                .map_err(|e| e.to_string())
                        });
                    #[cfg(not(any(
                        target_os = "linux",
                        target_os = "dragonfly",
                        target_os = "freebsd",
                        target_os = "netbsd",
                        target_os = "openbsd"
                    )))]
                    let started =
                        drag::start_drag(&window, item, image, callback, Default::default())
                            .map_err(|e| e.to_string());
                    let _ = done.send(started);
                }
            })
            .map_err(|e| serde_json::json!({ "message": e.to_string() }))?;
        return tauri::async_runtime::spawn_blocking(move || result.recv())
            .await
            .map_err(|e| serde_json::json!({ "message": e.to_string() }))?
            .map_err(|e| serde_json::json!({ "message": e.to_string() }))?
            .map(|()| true)
            .map_err(|message| serde_json::json!({ "message": message }));
    }
    #[cfg(not(all(desktop, feature = "start-drag")))]
    {
        let _ = (label, files, icon);
        Err(serde_json::json!({ "code": "ERR_FEATURE_DISABLED", "feature": "start-drag" }))
    }
}

#[cfg(all(desktop, feature = "start-drag"))]
const TRANSPARENT_PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00,
    0x00, 0x05, 0x00, 0x01, 0xe9, 0xfa, 0xdc, 0xd8, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
];
