fn main() {
    // The permissions of the plugins tauri-plugin-electron registers (see the
    // template's build.rs).
    for (key, value) in std::env::vars() {
        if key.starts_with("DEP_TAURI_PLUGIN_ELECTRON_FORWARD_") {
            if let Some((name, path)) = value.split_once('=') {
                std::env::set_var(name, path);
            }
        }
    }
    tauri_build::build()
}
