//! The program behind `tauri-electron .` when nothing has to be compiled: what the
//! `electron` binary is to `electron .`. An app's own `src-tauri/` is compiled with
//! the app's name, identifier, address and custom schemes; this one is told them at
//! start-up, in the environment variable `TAURI_ELECTRON_SHELL_APP` (JSON, written by
//! `packages/tauri-electron/bundler/cli.mjs`).
//!
//! It is for development, as `electron .` is: `tauri-electron build` and `tauri build`
//! package an app with a program of its own. So it stays a console program on Windows
//! too, where the main process's output goes to the terminal it was started from.

use serde::Deserialize;

const VARIABLE: &str = "TAURI_ELECTRON_SHELL_APP";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct App {
    name: String,
    product_name: String,
    version: String,
    identifier: String,
    /// Where the command serves the app's files: `http://localhost:<port>`.
    dev_url: tauri::Url,
    /// Custom schemes the app handles (`protocol.handle`).
    schemes: Vec<String>,
    /// The features the app was found to use. The program has all of them; those that
    /// act on their own (single-instance, file-urls) are only on when listed.
    features: Vec<String>,
}

fn app() -> Result<App, String> {
    let text = std::env::var(VARIABLE).map_err(|_| {
        "this program runs Electron apps for the `tauri-electron` command: tauri-electron <path>"
            .to_string()
    })?;
    serde_json::from_str(&text).map_err(|error| format!("{VARIABLE}: {error}"))
}

fn main() {
    let app = app().unwrap_or_else(|error| {
        eprintln!("tauri-electron-shell: {error}");
        std::process::exit(2);
    });

    let mut context = tauri::generate_context!();
    let package = context.package_info_mut();
    package.name = app.product_name.clone();
    package.crate_name = Box::leak(app.name.into_boxed_str());
    match app.version.parse() {
        Ok(version) => package.version = version,
        Err(error) => eprintln!("tauri-electron-shell: version {}: {error}", app.version),
    }
    let config = context.config_mut();
    config.product_name = Some(app.product_name);
    config.version = Some(app.version);
    config.identifier = app.identifier;
    config.build.dev_url = Some(app.dev_url);

    let unused = tauri_plugin_electron::RUN_TIME_FEATURES
        .iter()
        .filter(|feature| !app.features.iter().any(|f| f == *feature));
    tauri_plugin_electron::Builder::new()
        .protocols(app.schemes)
        .without(unused)
        .install(tauri::Builder::default())
        .run(context)
        .expect("error while running tauri application");
}
