// Desktop entry point, for a quick run of the mobile app on a computer during development.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    marcel_deck_mobile_lib::run()
}
