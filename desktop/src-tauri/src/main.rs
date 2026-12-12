// No console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Chromium starts its helper processes (pages, graphics, network) from this same entry point.
#[tauri_runtime_cef::cef_entry_point]
fn main() {
    marcel_deck_lib::run();
}
