//! Electron's main-process `Notification` events on desktop: `click`,
//! `action` and (Linux) `close`, through tauri-plugin-notification's Rust API.
//!
//! The plugin reports what the user does with a notification only to
//! handlers registered with `on_action`; JavaScript listeners would have to
//! live in the page that showed it. Notifications shown here carry their
//! buttons as an action type, and one Rust handler forwards every action to
//! the main process as `tauri-electron:notification`.

use std::{
    collections::HashSet,
    sync::{Mutex, OnceLock},
};

use serde::Deserialize;
use tauri::{AppHandle, Runtime};
use tauri_plugin_notification::NotificationExt;

use crate::MAIN_LABEL;

const EVENT: &str = "tauri-electron:notification";

/// What `new Notification(options).show()` sends.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    id: i32,
    title: String,
    body: String,
    icon: Option<String>,
    silent: bool,
    /// Button labels; reported back by index.
    actions: Vec<String>,
}

/// The action types registered so far (one per distinct set of buttons).
/// Unused on this branch (see `show`), kept so the code matches `main`.
#[derive(Default)]
#[allow(dead_code)]
pub struct State {
    handler: OnceLock<()>,
    action_types: Mutex<HashSet<String>>,
}

#[allow(dead_code)]
fn action_type_id(labels: &[String]) -> String {
    format!("tauri-electron:{}", labels.join("\u{1f}"))
}

/// Show a notification.
///
/// experimental/cef: the official plugins' CEF branch carries an older
/// tauri-plugin-notification without desktop action types, `on_action`,
/// `on_close` or `remove_active`, so on this branch notifications report no
/// `click` / `action` / `close` and their buttons are not shown.
pub fn show<R: Runtime>(app: &AppHandle<R>, _state: &State, options: Options) -> Result<(), String> {
    let notifications = app.notification();
    let mut builder = notifications.builder().id(options.id).title(options.title);
    if !options.body.is_empty() {
        builder = builder.body(options.body);
    }
    if let Some(icon) = options.icon {
        builder = builder.icon(icon);
    }
    if !options.silent {
        builder = builder.sound("default");
    }
    let _ = (&options.actions, EVENT, MAIN_LABEL);
    builder.show().map_err(|e| e.to_string())
}

/// `notification.close()`: not possible with this branch's notification plugin.
pub fn close<R: Runtime>(_app: &AppHandle<R>, _id: i32) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_types_are_shared_by_identical_buttons() {
        let a = action_type_id(&["Reply".into(), "Snooze".into()]);
        assert_eq!(a, action_type_id(&["Reply".into(), "Snooze".into()]));
        assert_ne!(a, action_type_id(&["Reply Snooze".into()]));
    }
}
