//! `render-process-gone` and `unresponsive` / `responsive` (docs/ROADMAP.md
//! E18): the webview's web content process of a BrowserWindow or a view went
//! away (WebKitGTK `web-process-terminated`, WebView2 `ProcessFailed`), and
//! `webContents.forcefullyCrashRenderer()`.
//!
//! Each is sent to the main process as `tauri-electron:render-process` with
//! `{ label, event: 'gone', reason }` (`reason` as Electron names it:
//! `crashed`, `oom`, `killed`) or `{ label, event: 'unresponsive' }`. The
//! page is blank afterwards; `reload()` starts a new process. macOS reports
//! nothing (wry owns the WKNavigationDelegate).

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::MAIN_LABEL;

pub const EVENT: &str = "tauri-electron:render-process";

#[allow(dead_code)]
fn emit<R: Runtime>(app: &AppHandle<R>, payload: Value) {
    let _ = app.emit_to(MAIN_LABEL, EVENT, payload);
}

/// Hook a new window's webview (from `create_window`) or a view's (`views.rs`).
pub fn attach<R: Runtime>(app: &AppHandle<R>, webview: &tauri::Webview<R>, label: &str) {
    let handle = app.clone();
    let label = label.to_string();
    let _ = webview.with_webview(move |webview| {
        #[cfg(any(
            target_os = "linux",
            target_os = "dragonfly",
            target_os = "freebsd",
            target_os = "netbsd",
            target_os = "openbsd"
        ))]
        gtk::attach(&handle, &webview.inner(), &label);
        #[cfg(windows)]
        webview2::attach(&handle, &webview, &label);
        let _ = (handle, label, webview);
    });
}

/// `webContents.forcefullyCrashRenderer()`: ends the page's web process
/// (Linux). False where that is not possible.
#[tauri::command]
pub async fn crash_renderer<R: Runtime>(
    webview: tauri::Webview<R>,
    label: String,
) -> Result<bool, String> {
    if webview.label() != MAIN_LABEL {
        return Err("only the main process can crash a renderer".into());
    }
    if label == MAIN_LABEL {
        return Err("not the main process".into());
    }
    let Some(target) = crate::views::find(webview.app_handle(), &label) else {
        return Ok(false);
    };
    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    ))]
    {
        use webkit2gtk::WebViewExt;
        target
            .with_webview(|webview| webview.inner().terminate_web_process())
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    )))]
    {
        let _ = target;
        Ok(false)
    }
}

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
mod gtk {
    use super::*;
    use webkit2gtk::{WebProcessTerminationReason, WebView, WebViewExt};

    pub fn attach<R: Runtime>(app: &AppHandle<R>, view: &WebView, label: &str) {
        let (app, label) = (app.clone(), label.to_string());
        view.connect_web_process_terminated(move |_, reason| {
            let reason = match reason {
                WebProcessTerminationReason::ExceededMemoryLimit => "oom",
                WebProcessTerminationReason::TerminatedByApi => "killed",
                _ => "crashed",
            };
            emit(
                &app,
                json!({ "label": label, "event": "gone", "reason": reason, "exitCode": -1 }),
            );
        });
    }
}

#[cfg(windows)]
mod webview2 {
    use super::*;
    use tauri::webview::PlatformWebview;
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
    use windows::core::Interface;

    pub fn attach<R: Runtime>(app: &AppHandle<R>, webview: &PlatformWebview, label: &str) {
        let Ok(core) = (unsafe { webview.controller().CoreWebView2() }) else {
            return;
        };
        let (app, label) = (app.clone(), label.to_string());
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| unsafe {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            args.ProcessFailedKind(&mut kind)?;
            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
                emit(&app, json!({ "label": label, "event": "unresponsive" }));
                return Ok(());
            }
            if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                && kind != COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED
            {
                return Ok(());
            }
            let mut reason = "crashed";
            let mut exit_code = -1;
            if let Ok(args2) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                let mut why = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                if args2.Reason(&mut why).is_ok() {
                    reason = match why {
                        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "oom",
                        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "killed",
                        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "launch-failed",
                        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "abnormal-exit",
                        _ => "crashed",
                    };
                }
                let _ = args2.ExitCode(&mut exit_code);
            }
            emit(
                &app,
                json!({ "label": label, "event": "gone", "reason": reason, "exitCode": exit_code }),
            );
            Ok(())
        }));
        let mut token = Default::default();
        let _ = unsafe { core.add_ProcessFailed(&handler, &mut token) };
    }
}
