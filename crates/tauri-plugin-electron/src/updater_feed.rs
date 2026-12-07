//! `autoUpdater.setFeedURL({ url })` at runtime (docs/ROADMAP.md E14): an
//! update check against the given endpoints instead of `plugins.updater.endpoints`
//! in tauri.conf.json (the public key still comes from there). The update is
//! put in the webview's resource table as tauri-plugin-updater's own `check`
//! command does, so its JavaScript `Update` downloads and installs it.

use serde_json::Value;
use tauri::{Runtime, Webview};

#[cfg(all(desktop, feature = "updater"))]
#[tauri::command]
pub async fn check_update_feed<R: Runtime>(
    webview: Webview<R>,
    endpoints: Vec<String>,
    headers: Option<Vec<(String, String)>>,
    timeout: Option<u64>,
) -> Result<Option<Value>, String> {
    use tauri::Manager;
    use tauri_plugin_updater::UpdaterExt;

    let urls = endpoints
        .iter()
        .map(|url| {
            url.parse::<tauri::Url>()
                .map_err(|e| format!("invalid feed URL {url}: {e}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut builder = webview
        .app_handle()
        .updater_builder()
        .endpoints(urls)
        .map_err(|e| e.to_string())?;
    for (key, value) in headers.unwrap_or_default() {
        builder = builder.header(key, value).map_err(|e| e.to_string())?;
    }
    if let Some(timeout) = timeout {
        builder = builder.timeout(std::time::Duration::from_millis(timeout));
    }
    let update = builder
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let Some(update) = update else {
        return Ok(None);
    };
    let date = update
        .raw_json
        .get("pub_date")
        .cloned()
        .unwrap_or(Value::Null);
    let metadata = serde_json::json!({
        "currentVersion": update.current_version,
        "version": update.version,
        "date": date,
        "body": update.body,
        "rawJson": update.raw_json,
    });
    let rid = webview.resources_table().add(update);
    let mut metadata = metadata;
    metadata["rid"] = rid.into();
    Ok(Some(metadata))
}

#[cfg(not(all(desktop, feature = "updater")))]
#[tauri::command]
pub async fn check_update_feed<R: Runtime>(
    _webview: Webview<R>,
    _endpoints: Vec<String>,
    _headers: Option<Vec<(String, String)>>,
    _timeout: Option<u64>,
) -> Result<Option<Value>, String> {
    Err("autoUpdater needs the `updater` feature of tauri-plugin-electron".into())
}
