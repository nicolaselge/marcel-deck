// No command for the web view: only the Rust code of the app calls this plugin.
fn main() {
    tauri_plugin::Builder::new(&[]).android_path("android").build();
}
