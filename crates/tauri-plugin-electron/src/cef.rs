//! What only the CEF runtime can do (feature `cef`, experimental/cef branch):
//! the Chrome DevTools Protocol of a window's browser.
//!
//! - `webContents.debugger` (`attach`, `detach`, `sendCommand`, the `message`
//!   event): commands go to the browser's DevTools agent and its events come
//!   back to the main process as `tauri-electron:debugger`.
//! - `printToPDF` and `capturePage` (`capture.rs`) are `Page.printToPDF` and
//!   `Page.captureScreenshot`, with every option Electron has.
//!
//! One observer per webview sees all of the browser's protocol traffic (the
//! runtime's own included); results are matched by the request ids of
//! `tauri_runtime_cef::allocate_devtools_message_id`, which no one else gets.
//!
//! Without the feature the commands exist and answer that the runtime has no
//! DevTools Protocol, so the JavaScript side is the same on both runtimes.

use serde_json::Value;
use tauri::{AppHandle, Runtime};

use crate::MAIN_LABEL;

/// `{ label, method, params }` for `debugger.on('message')`.
#[allow(dead_code)]
pub const EVENT: &str = "tauri-electron:debugger";

const NOT_CEF: &str = "unsupported: the Chrome DevTools Protocol needs the CEF runtime (feature `cef`)";

#[cfg(feature = "cef")]
mod imp {
    use std::{
        any::Any,
        collections::{HashMap, HashSet},
        sync::{mpsc, Arc, Mutex},
        time::Duration,
    };

    use serde_json::{json, Value};
    use tauri::{AppHandle, Emitter, Manager, Runtime};
    use tauri_runtime_cef::{allocate_devtools_message_id, DevToolsProtocol, WebviewCefExt};

    use super::{EVENT, NOT_CEF};
    use crate::MAIN_LABEL;

    const TIMEOUT: Duration = Duration::from_secs(120);

    type Answer = mpsc::Sender<Result<Value, String>>;

    /// Managed state: requests waiting for their result, the webviews that
    /// have an observer and those whose events the main process listens to.
    #[derive(Default)]
    pub struct Cdp {
        pending: Mutex<HashMap<i32, Answer>>,
        observed: Mutex<HashSet<String>>,
        attached: Mutex<HashSet<String>>,
    }

    /// The webview as the runtime-erased type the CEF extension traits are
    /// implemented for (what `tauri::Builder::default()` builds).
    fn erased<R: Runtime>(webview: &tauri::Webview<R>) -> Option<&tauri::Webview> {
        (webview as &dyn Any).downcast_ref::<tauri::Webview>()
    }

    /// `{"code":…,"message":…}` of a failed command → its message.
    pub fn error_text(result: &[u8]) -> String {
        serde_json::from_slice::<Value>(result)
            .ok()
            .and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| String::from_utf8_lossy(result).into_owned())
    }

    fn observe<R: Runtime>(
        app: &AppHandle<R>,
        state: &Arc<Cdp>,
        webview: &tauri::Webview,
        label: &str,
    ) -> Result<(), String> {
        if !state.observed.lock().unwrap().insert(label.to_string()) {
            return Ok(());
        }
        let (app, shared, name) = (app.clone(), state.clone(), label.to_string());
        let registered = webview.on_dev_tools_protocol(move |protocol| match protocol {
            DevToolsProtocol::MethodResult { message_id, success, result } => {
                if let Some(answer) = shared.pending.lock().unwrap().remove(&message_id) {
                    let _ = answer.send(if success {
                        Ok(serde_json::from_slice(&result).unwrap_or(Value::Null))
                    } else {
                        Err(error_text(&result))
                    });
                }
            }
            DevToolsProtocol::Event { method, params } => {
                if shared.attached.lock().unwrap().contains(&name) {
                    let params: Value = serde_json::from_slice(&params).unwrap_or(Value::Null);
                    let _ = app.emit_to(
                        MAIN_LABEL,
                        EVENT,
                        json!({ "label": name, "method": method, "params": params }),
                    );
                }
            }
            DevToolsProtocol::Message(_) => {}
        });
        if let Err(e) = registered {
            state.observed.lock().unwrap().remove(label);
            return Err(e.to_string());
        }
        Ok(())
    }

    /// Send one protocol command to the browser of webview `label` and wait
    /// (off the main thread) for its result.
    pub async fn send<R: Runtime>(
        app: &AppHandle<R>,
        label: &str,
        method: &str,
        params: Value,
        session: Option<&str>,
    ) -> Result<Value, String> {
        let state = app.state::<Arc<Cdp>>().inner().clone();
        let webview = crate::views::find(app, label).ok_or_else(|| format!("no webview '{label}'"))?;
        let webview = erased(&webview).ok_or(NOT_CEF)?;
        observe(app, &state, webview, label)?;
        let id = allocate_devtools_message_id().map_err(|e| e.to_string())?;
        let (answer, wait) = mpsc::channel();
        state.pending.lock().unwrap().insert(id, answer);
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = session.into();
        }
        if let Err(e) = webview.send_dev_tools_message(message.to_string().as_bytes()) {
            state.pending.lock().unwrap().remove(&id);
            return Err(e.to_string());
        }
        let pending = state.clone();
        tauri::async_runtime::spawn_blocking(move || {
            wait.recv_timeout(TIMEOUT).unwrap_or_else(|_| {
                pending.pending.lock().unwrap().remove(&id);
                Err("the DevTools agent did not answer in time".into())
            })
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// Start or stop forwarding the browser's protocol events to the main process.
    pub fn attach<R: Runtime>(app: &AppHandle<R>, label: &str, attached: bool) -> Result<(), String> {
        let state = app.state::<Arc<Cdp>>().inner().clone();
        if !attached {
            state.attached.lock().unwrap().remove(label);
            return Ok(());
        }
        let webview = crate::views::find(app, label).ok_or_else(|| format!("no webview '{label}'"))?;
        let webview = erased(&webview).ok_or(NOT_CEF)?;
        observe(app, &state, webview, label)?;
        state.attached.lock().unwrap().insert(label.to_string());
        Ok(())
    }

    /// A closed window's label may be used again by a new browser.
    pub fn forget<R: Runtime>(app: &AppHandle<R>, label: &str) {
        if let Some(state) = app.try_state::<Arc<Cdp>>() {
            state.observed.lock().unwrap().remove(label);
            state.attached.lock().unwrap().remove(label);
        }
    }
}

#[cfg(feature = "cef")]
pub use imp::{forget, send, Cdp};

/// Managed by the plugin's setup.
#[cfg(feature = "cef")]
pub fn state() -> std::sync::Arc<Cdp> {
    Default::default()
}

#[cfg(not(feature = "cef"))]
pub async fn send<R: Runtime>(
    _app: &AppHandle<R>,
    _label: &str,
    _method: &str,
    _params: Value,
    _session: Option<&str>,
) -> Result<Value, String> {
    Err(NOT_CEF.into())
}

#[cfg(not(feature = "cef"))]
pub fn forget<R: Runtime>(_app: &AppHandle<R>, _label: &str) {}

fn main_only<R: Runtime>(webview: &tauri::Webview<R>) -> Result<(), String> {
    if webview.label() == MAIN_LABEL {
        Ok(())
    } else {
        Err("the debugger belongs to the main process".into())
    }
}

/// `webContents.debugger.attach()` / `detach()`.
#[tauri::command]
pub async fn debugger_attach<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    label: String,
    attached: bool,
) -> Result<(), String> {
    main_only(&webview)?;
    #[cfg(feature = "cef")]
    return imp::attach(&app, &label, attached);
    #[cfg(not(feature = "cef"))]
    {
        let _ = (app, label, attached);
        Err(NOT_CEF.into())
    }
}

/// `webContents.debugger.sendCommand(method, params)`.
#[tauri::command]
pub async fn debugger_send<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    label: String,
    method: String,
    params: Option<Value>,
    session_id: Option<String>,
) -> Result<Value, String> {
    main_only(&webview)?;
    let params = params.unwrap_or_else(|| Value::Object(Default::default()));
    send(&app, &label, &method, params, session_id.as_deref()).await
}

#[cfg(all(test, feature = "cef"))]
mod tests {
    #[test]
    fn protocol_errors_give_their_message() {
        let text = super::imp::error_text(br#"{"code":-32601,"message":"'Nope.nope' wasn't found"}"#);
        assert_eq!(text, "'Nope.nope' wasn't found");
        assert_eq!(super::imp::error_text(b"plain"), "plain");
    }
}
