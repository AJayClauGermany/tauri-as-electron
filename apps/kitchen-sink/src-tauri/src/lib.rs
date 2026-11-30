//! The Rust side is boilerplate. tauri-plugin-electron registers the
//! official Tauri plugins that tauri-electron builds the Electron API on
//! (pick them with its Cargo features in Cargo.toml) and grants Electron's
//! default capabilities. Your app logic lives in JavaScript (src/main.js),
//! like in an Electron app.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let electron = tauri_plugin_electron::Builder::new();
    // experimental/cef: like Electron, take Chromium switches from the command
    // line (`--remote-debugging-port=9222`, `--disable-gpu`, …) in release
    // builds too; the CEF runtime ignores them there unless asked.
    #[cfg(feature = "cef")]
    let electron = electron.cef(|cef| {
        use tauri_plugin_electron::runtime::tauri_runtime_cef::{DevToolsPolicy, RemoteDebugging};
        let cef = cef.allow_chromium_command_line_args(true);
        // KITCHEN_CEF_DEBUG_PORT=9222: attach chrome://inspect (or any DevTools
        // Protocol client) to the app, the hidden main-process window included.
        match std::env::var("KITCHEN_CEF_DEBUG_PORT").ok().and_then(|port| port.parse().ok()) {
            Some(port) => cef
                .devtools(DevToolsPolicy::Allowed)
                .remote_debugging(RemoteDebugging::Port { port, allowed_origins: Vec::new() }),
            None => cef,
        }
    });
    electron
        // "kitchen" (the protocol.handle() checks), found in src/main.js by the
        // bundler plugin: src-tauri/electron-schemes.json, passed on by build.rs.
        .protocols(tauri_plugin_electron::bundled_schemes!())
        .install(tauri::Builder::default())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
