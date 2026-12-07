//! The contents of files dropped on a page (docs/ROADMAP.md E12). Tauri
//! hands the page only the dropped paths; the renderer bootstrap builds the
//! `File` objects of the drop event, and reads their contents here. A page
//! may only read what was dropped on it: the paths of each window's (and
//! view's) drops are recorded as they arrive, and forgotten with the window.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Mutex,
};

use tauri::{ipc::Response, AppHandle, DragDropEvent, Manager, Runtime};

/// Files larger than this are not read into the page (the `File` stays empty).
pub const MAX_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Default)]
pub struct DroppedFiles {
    paths: Mutex<HashMap<String, HashSet<PathBuf>>>,
}

/// A drag-and-drop event of the window or webview `label`.
pub fn on_drag_drop<R: Runtime>(app: &AppHandle<R>, label: &str, event: &DragDropEvent) {
    if let DragDropEvent::Drop { paths, .. } = event {
        if let Some(state) = app.try_state::<DroppedFiles>() {
            let mut all = state.paths.lock().unwrap();
            let entry = all.entry(label.to_string()).or_default();
            // The last few hundred files of the window; older drops are long handled.
            if entry.len() > 1000 {
                entry.clear();
            }
            entry.extend(paths.iter().cloned());
        }
    }
}

pub fn forget<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if let Some(state) = app.try_state::<DroppedFiles>() {
        state.paths.lock().unwrap().remove(label);
    }
}

/// The bytes of `path`, which must have been dropped on the calling page.
#[tauri::command]
pub async fn read_dropped_file<R: Runtime>(
    webview: tauri::Webview<R>,
    path: String,
) -> Result<Response, String> {
    let path = PathBuf::from(path);
    let allowed = webview.try_state::<DroppedFiles>().is_some_and(|state| {
        let all = state.paths.lock().unwrap();
        [webview.label(), webview.window().label()]
            .iter()
            .any(|label| all.get(*label).is_some_and(|set| set.contains(&path)))
    });
    if !allowed {
        return Err("this file was not dropped on this page".into());
    }
    let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("not a file".into());
    }
    if metadata.len() > MAX_BYTES {
        return Err(format!("larger than {MAX_BYTES} bytes"));
    }
    tauri::async_runtime::spawn_blocking(move || std::fs::read(path))
        .await
        .map_err(|e| e.to_string())?
        .map(Response::new)
        .map_err(|e| e.to_string())
}
