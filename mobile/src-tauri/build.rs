// Declares the app's own commands, so each one needs an explicit permission in capabilities/.
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "shell_state",
            "shell_pending",
            "shell_pair",
            "shell_open",
            "shell_forget",
        ]),
    ))
    .expect("failed to run tauri-build");
}
