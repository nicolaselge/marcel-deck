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
            "desktop_focus_page",
            "desktop_notify",
            "desktop_open",
            "desktop_pick_folder",
            "desktop_pick_files",
            "desktop_update_check",
            "desktop_update_install",
            "desktop_update_status",
            // The built-in browser (macOS), see src/browser.rs.
            "desktop_browser_place",
            "desktop_browser_close",
            "desktop_browser_devtools",
            "desktop_browser_tabs",
            "desktop_browser_theme",
            "desktop_browser_side",
            "desktop_browser_side_panels",
            "desktop_browser_reopen",
            "desktop_browser_remember",
            "desktop_browser_held",
            "desktop_browser_bar",
            "desktop_browser_answer",
        ]),
    ))
    .expect("failed to run tauri-build");
}
