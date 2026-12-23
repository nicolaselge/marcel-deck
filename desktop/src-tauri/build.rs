// Declares the app's own commands, so each one needs an explicit permission in capabilities/.
// Without this list every command would be allowed for every local page.
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            // Start-up page (local).
            "startup_state",
            "startup_retry",
            "startup_open_existing",
            "startup_open_ready",
            "app_quit",
            // The deck interface (http://127.0.0.1:<port>), see web/desktop.js.
            "desktop_hello",
            "desktop_lang",
            "desktop_notify",
            "desktop_open",
            "desktop_pick_folder",
            "desktop_pick_files",
            "desktop_update_check",
            "desktop_update_install",
            "desktop_update_status",
            "desktop_unlock_kind",
            "desktop_unlock",
        ]),
    ))
    .expect("failed to run tauri-build");
}
