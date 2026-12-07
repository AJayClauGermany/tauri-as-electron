//! BrowserWindows created from Rust (`create_window`), so that each webview
//! gets the hooks Tauri only offers on its builder: downloads
//! ([`crate::downloads`]) and permission requests ([`crate::permissions`]).
//! The options are those of Tauri's own `create_webview_window` command (a
//! `WindowConfig`, proxy included), so the window is the one JavaScript's
//! `new WebviewWindow()` would make.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;
use tauri::{utils::config::WindowConfig, AppHandle, Manager, Runtime, WebviewWindowBuilder};

use crate::{downloads, permissions, tls_auth, web_request};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Extras {
    /// The window's session has a permission request handler.
    permission_handler: bool,
    /// The window's session called setProxy (without a proxy: direct).
    proxy_configured: bool,
    /// The session.webRequest events the window's session listens to.
    web_request: Vec<String>,
    /// Frameless windows: the script that gives remote pages drag regions and
    /// the `titleBarOverlay` controls (tauri-electron's `remote-chrome.js`).
    remote_chrome: Option<String>,
}

/// `{ label, url, width, height, x, y }`: a page without the bootstrap asked for a window.
pub const NEW_WINDOW_EVENT: &str = "tauri-electron:new-window";

/// The window commands [`Extras::remote_chrome`] calls from a remote page.
const REMOTE_CHROME: &[&str] = &[
    "core:window:allow-start-dragging",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-toggle-maximize",
    "core:window:allow-is-maximized",
    "core:window:allow-minimize",
    "core:window:allow-close",
];

/// Let remote pages of the window `label` (its own webview only, not views
/// added to it) drag, minimize, maximize and close that window, as Electron's
/// frameless windows let any page do with `-webkit-app-region` and the
/// `titleBarOverlay` buttons. Granted before the window is created.
fn grant_remote_chrome<R: Runtime>(app: &AppHandle<R>, label: &str) -> Result<(), String> {
    let capability = serde_json::json!({
        "identifier": format!("electron-remote-chrome-{label}"),
        "description": "A frameless BrowserWindow showing a remote page: drag regions and window controls of that window.",
        "local": false,
        "webviews": [label],
        "remote": { "urls": ["https://*:*", "http://*:*"] },
        "permissions": REMOTE_CHROME,
    });
    app.add_capability(capability.to_string())
        .map_err(|e| e.to_string())
}

/// `new BrowserWindow()`. Async: WebView2 deadlocks when a webview is
/// created from a synchronous command.
#[tauri::command]
pub async fn create_window<R: Runtime>(
    app: AppHandle<R>,
    options: WindowConfig,
    extras: Option<Extras>,
) -> Result<(), String> {
    let extras = extras.unwrap_or_default();
    let label = options.label.clone();
    app.state::<permissions::Permissions>()
        .set_handler(&label, extras.permission_handler);
    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    ))]
    linux_proxy::before_create(&app, &options, extras.proxy_configured);
    let mut builder =
        WebviewWindowBuilder::from_config(&app, &options).map_err(|e| e.to_string())?;
    if let Some(script) = extras.remote_chrome.as_deref() {
        grant_remote_chrome(&app, &label)?;
        builder = builder.initialization_script(script);
    }
    // The bootstrap and preload for pages of trusted origins (trusted_origins.rs).
    let builder = crate::trusted_origins::initialization_script(&app, builder);
    // window.open() and target=_blank in pages without the renderer bootstrap
    // (app pages handle them themselves): the main process decides, through
    // webContents.setWindowOpenHandler, and opens a BrowserWindow if allowed.
    #[cfg(desktop)]
    let builder = {
        let (handle, opener) = (app.clone(), label.clone());
        builder.on_new_window(move |url, features| {
            let size = features.size();
            let position = features.position();
            let _ = tauri::Emitter::emit_to(
                &handle,
                crate::MAIN_LABEL,
                NEW_WINDOW_EVENT,
                serde_json::json!({
                    "label": opener,
                    "url": url.as_str(),
                    "width": size.map(|s| s.width),
                    "height": size.map(|s| s.height),
                    "x": position.map(|p| p.x),
                    "y": position.map(|p| p.y),
                }),
            );
            tauri::webview::NewWindowResponse::Deny
        })
    };
    #[cfg(not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    )))]
    let builder = builder
        .on_download(downloads::on_download)
        .on_permission_request(permissions::on_permission_request);
    let window = builder.build().map_err(|e| e.to_string())?;
    // Screen sharing: media settings and the screen-capture hook (C9).
    crate::display_media::attach(&app, window.as_ref(), &label);
    web_request::attach(&app, window.as_ref(), &label, &extras.web_request);
    tls_auth::attach(&app, window.as_ref(), &label);
    crate::render_process::attach(&app, window.as_ref(), &label);
    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    ))]
    {
        let handle = app.clone();
        window
            .with_webview(move |webview| {
                let view = webview.inner();
                downloads::gtk::attach(&handle, &view, &label);
                permissions::gtk::attach(&handle, &view, &label);
                // Multi-webview mode drops Tauri's own edge-resize handles.
                #[cfg(feature = "child-webviews")]
                crate::views::gtk_overlay::attach_resize_handles(&view);
            })
            .map_err(|e| e.to_string())?;
    }
    let _ = window;
    Ok(())
}

/// WebKitGTK keeps the proxy on the web context, which the windows of the
/// default data store share (the default session and `persist:`
/// partitions), so on Linux those sessions share one proxy: the last one set
/// wins for all their windows. wry sets it when a window with a proxy is
/// created and never unsets it; a window whose session chose no proxy
/// (`setProxy` to direct) puts the context back on the system settings,
/// while a window of a session that never called `setProxy` leaves it as it is.
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
pub(crate) mod linux_proxy {
    use std::{
        sync::atomic::{AtomicBool, Ordering},
        time::Duration,
    };
    use tauri::{utils::config::WindowConfig, AppHandle, Manager, Runtime};
    use webkit2gtk::{NetworkProxyMode, WebContextExt, WebViewExt, WebsiteDataManagerExt};

    static USED: AtomicBool = AtomicBool::new(false);

    pub fn before_create<R: Runtime>(
        app: &AppHandle<R>,
        options: &WindowConfig,
        proxy_configured: bool,
    ) {
        if options.proxy_url.is_some() {
            USED.store(true, Ordering::Relaxed);
            return;
        }
        if !proxy_configured || !USED.load(Ordering::Relaxed) || options.incognito {
            return;
        }
        // Any window of the default store reaches its context: the main one.
        let Some(main) = app.get_webview_window(crate::MAIN_LABEL) else {
            return;
        };
        let (done, wait) = std::sync::mpsc::channel();
        let sent = main.with_webview(move |webview| {
            if let Some(manager) = webview
                .inner()
                .context()
                .and_then(|context| context.website_data_manager())
            {
                manager.set_network_proxy_settings(NetworkProxyMode::Default, None);
            }
            let _ = done.send(());
        });
        if sent.is_ok() {
            let _ = wait.recv_timeout(Duration::from_secs(2));
        }
    }
}

/// The session of these windows got (or lost) a permission request handler.
#[tauri::command]
pub fn permission_handler<R: Runtime>(app: AppHandle<R>, labels: Vec<String>, enabled: bool) {
    let state = app.state::<permissions::Permissions>();
    for label in labels {
        state.set_handler(&label, enabled);
    }
}

/// The handler's answer to a `tauri-electron:permission-request`.
#[tauri::command]
pub fn permission_respond<R: Runtime>(
    app: AppHandle<R>,
    id: u32,
    label: String,
    url: String,
    permission: String,
    media_types: Option<Vec<String>>,
    granted: bool,
) {
    let media: Vec<&str> = media_types.iter().flatten().map(String::as_str).collect();
    let key = permissions::decision_key(&permission, &media);
    permissions::respond(&app, id, &label, &url, &key, granted);
}

/// `webContents.downloadURL` / `session.downloadURL`: returns the item id.
#[tauri::command]
pub async fn download_url<R: Runtime>(
    app: AppHandle<R>,
    label: String,
    url: String,
    headers: Option<Vec<(String, String)>>,
    tag: Option<String>,
) -> Result<u32, Value> {
    #[cfg(feature = "net")]
    return downloads::start_http(&app, &label, &url, headers.unwrap_or_default(), tag)
        .map_err(|message| serde_json::json!({ "message": message }));
    #[cfg(not(feature = "net"))]
    {
        let _ = (app, label, url, headers, tag);
        Err(serde_json::json!({ "code": "ERR_FEATURE_DISABLED", "feature": "net" }))
    }
}

/// `item.pause()` / `resume()` / `cancel()`.
#[tauri::command]
pub fn download_control<R: Runtime>(app: AppHandle<R>, id: u32, action: String) -> bool {
    downloads::control(&app, id, &action)
}

/// Move a completed download to its save path.
#[tauri::command]
pub async fn download_commit<R: Runtime>(
    app: AppHandle<R>,
    id: u32,
    path: String,
) -> Result<String, String> {
    downloads::commit(&app, id, &path)
}

/// Drop a download's temporary file.
#[tauri::command]
pub async fn download_discard<R: Runtime>(app: AppHandle<R>, id: u32) {
    downloads::discard_item(&app, id);
}

/// The state the plugin keeps for these features.
pub fn manage<R: Runtime>(app: &AppHandle<R>) {
    app.manage(Arc::new(downloads::Downloads::default()));
    app.manage(permissions::Permissions::default());
}

#[cfg(test)]
mod tests {
    use tauri::{utils::acl::RemoteUrlPattern, Url};

    #[test]
    fn remote_chrome_patterns_match_any_remote_page() {
        let patterns: Vec<RemoteUrlPattern> = ["https://*:*", "http://*:*"]
            .iter()
            .map(|p| p.parse().unwrap())
            .collect();
        let matches = |url: &str| {
            let url = Url::parse(url).unwrap();
            patterns.iter().any(|p| p.test(&url))
        };
        assert!(matches("https://example.com/"));
        assert!(matches("https://example.com:8443/a/b?c#d"));
        assert!(matches("http://127.0.0.1:5173/index.html"));
        assert!(!matches("tauri://localhost/index.html"));
    }
}
