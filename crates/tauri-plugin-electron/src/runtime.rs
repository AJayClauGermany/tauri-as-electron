//! Which webview runtime the app runs on (experimental/cef branch).
//!
//! Tauri's CEF work makes the runtime a crate the app picks: `tauri-runtime-wry`
//! (the system webview) or `tauri-runtime-cef` (bundled Chromium). This crate's
//! `wry` and `cef` features pull them in and [`select`] hands the chosen one to
//! `tauri::Builder`; with both compiled in, CEF runs.
//!
//! Code that reaches into the system webview (WebKitGTK, WebView2, WKWebView)
//! gets it through [`wry`], which answers `None` on CEF, so that code is simply
//! skipped there; what CEF does instead lives in `cef.rs`.

use tauri::{webview::PlatformWebview, Runtime};

/// wry's handle on the system webview.
#[cfg(feature = "wry")]
pub type WryWebview = tauri_runtime_wry::Webview;
/// Without the `wry` feature nothing has one.
#[cfg(not(feature = "wry"))]
pub enum WryWebview {}

/// The system webview behind what `with_webview` hands out, when the app runs on wry.
#[allow(unused_variables)]
pub fn wry<R: Runtime>(webview: &PlatformWebview<R>) -> Option<&WryWebview> {
    #[cfg(feature = "wry")]
    return webview.downcast_ref::<WryWebview>();
    #[cfg(not(feature = "wry"))]
    None
}

/// Whether the app runs on CEF: compiled in, and therefore selected.
pub const IS_CEF: bool = cfg!(feature = "cef");

/// Whether custom schemes are served as `http://<scheme>.localhost` (no port)
/// instead of `<scheme>://localhost`: WebView2, Android, and CEF everywhere.
pub const HTTP_SCHEMES: bool = cfg!(any(windows, target_os = "android")) || IS_CEF;

/// The page the CEF runtime shows in a new browser until its first real load.
pub fn is_internal_page(url: &str) -> bool {
    url.starts_with("data:text/html") && url.contains("data-tauri-cef-internal")
}

/// The bytes of a command's binary payload. Over Tauri's `ipc` scheme they are
/// the raw request body; over `postMessage` (what CEF pages use, see
/// tauri-electron's `internal/cef-ipc.js`) Tauri JSON-encodes them as an array
/// of numbers.
pub fn raw_body(body: &tauri::ipc::InvokeBody) -> Option<Vec<u8>> {
    match body {
        tauri::ipc::InvokeBody::Raw(bytes) => Some(bytes.clone()),
        tauri::ipc::InvokeBody::Json(serde_json::Value::Array(items)) => items
            .iter()
            .map(|item| item.as_u64().and_then(|byte| u8::try_from(byte).ok()))
            .collect(),
        _ => None,
    }
}

/// The name `process.versions` and error messages use.
pub const NAME: &str = if IS_CEF { "cef" } else { "wry" };

/// The CEF runtime's configuration, for `Builder::cef`.
#[cfg(feature = "cef")]
pub use tauri_runtime_cef::{Cef, SandboxPolicy};
/// The whole runtime crate, for its other configuration types and extension traits.
#[cfg(feature = "cef")]
pub use tauri_runtime_cef;

/// What `Builder::cef` was given.
#[cfg(feature = "cef")]
pub type CefSetup = Box<dyn FnOnce(Cef) -> Cef + Send>;

/// `--no-sandbox` on the command line, which Electron honours: Chromium does
/// not start as root (containers, CI) with its sandbox. Other Chromium
/// switches on the command line are ignored in release builds unless the app
/// opts in (`Builder::cef(|cef| cef.allow_chromium_command_line_args(true))`).
#[cfg_attr(not(feature = "cef"), allow(dead_code))]
pub fn wants_no_sandbox(args: impl IntoIterator<Item = String>) -> bool {
    args.into_iter().skip(1).take_while(|arg| arg != "--").any(|arg| arg == "--no-sandbox")
}

/// Hand the CEF runtime to the builder (`Builder::install` does).
#[cfg(feature = "cef")]
pub fn select(builder: tauri::Builder, setup: Option<CefSetup>) -> tauri::Builder {
    use tauri_runtime_cef::cef::{ContentSettingTypes, ContentSettingValues};
    // Chromium asks the user before a page may talk to this machine or the local
    // network; an app's own pages do that all the time (a local server, a
    // device on the LAN), no one answers the prompt of a hidden window, and
    // Electron grants it without a permission handler. `Builder::cef` can set
    // them back to ASK or BLOCK.
    let mut cef = Cef::default()
        .default_content_setting(ContentSettingTypes::LOCAL_NETWORK_ACCESS, ContentSettingValues::ALLOW)
        .default_content_setting(ContentSettingTypes::LOCAL_NETWORK, ContentSettingValues::ALLOW)
        .default_content_setting(ContentSettingTypes::LOOPBACK_NETWORK, ContentSettingValues::ALLOW);
    if wants_no_sandbox(std::env::args()) {
        cef = cef.sandbox(SandboxPolicy::Disabled);
    }
    if let Some(setup) = setup {
        cef = setup(cef);
    }
    builder.runtime(cef)
}

/// Hand the wry runtime to the builder (`Builder::install` does).
#[cfg(not(feature = "cef"))]
pub fn select(builder: tauri::Builder) -> tauri::Builder {
    #[cfg(feature = "wry")]
    return builder.runtime(tauri_runtime_wry::Wry::default());
    #[cfg(not(feature = "wry"))]
    builder
}

/// CEF starts this executable again for its renderer, GPU, network and utility
/// processes (`--type=…`): run that side and leave before any app code does.
/// A no-op on wry. `Builder::install` calls it; an app that does work before
/// `install` should call it first thing in `main`.
pub fn run_helper_process() {
    #[cfg(feature = "cef")]
    if std::env::args().any(|arg| arg.starts_with("--type=")) {
        tauri_runtime_cef::run_cef_helper_process();
        std::process::exit(0);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn binary_payloads_arrive_raw_or_as_json_numbers() {
        use tauri::ipc::InvokeBody;
        assert_eq!(super::raw_body(&InvokeBody::Raw(vec![1, 2])), Some(vec![1, 2]));
        assert_eq!(super::raw_body(&InvokeBody::Json(serde_json::json!([0, 255]))), Some(vec![0, 255]));
        assert_eq!(super::raw_body(&InvokeBody::Json(serde_json::json!([256]))), None);
        assert_eq!(super::raw_body(&InvokeBody::Json(serde_json::json!({ "a": 1 }))), None);
        assert!(super::is_internal_page("data:text/html;charset=utf-8,%3Chtml%20data-tauri-cef-internal%3D%22initial-load%22%3E"));
        assert!(!super::is_internal_page("data:text/html,<p>hi"));
    }

    #[test]
    fn no_sandbox_is_read_from_the_app_arguments() {
        let args = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(super::wants_no_sandbox(args(&["app", "--no-sandbox"])));
        assert!(!super::wants_no_sandbox(args(&["--no-sandbox"])));
        assert!(!super::wants_no_sandbox(args(&["app", "--", "--no-sandbox"])));
        assert!(!super::wants_no_sandbox(args(&["app", "file.txt"])));
    }
}
