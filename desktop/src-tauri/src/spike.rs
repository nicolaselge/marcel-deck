//! Step 0 of the port of the built-in browser to Windows and Linux: a spike, not a feature.
//!
//! It runs only when `MARCEL_DECK_SPIKE` is set (Windows: `owned` or `child`; Linux: `reparent` or
//! `transient`), and only in the smoke workflow (`.github/workflows/browser-smoke.yml`). It makes
//! one Chrome-style Views window, as `browser.rs` does on macOS (a `BrowserView` in a frameless
//! window, with the real toolbar), attaches it to the app window, and prints one line per fact:
//!
//! `SPIKE <id> <json>`
//!
//! `<id>` is S0 (start), S1..S10 (the questions of the design, section 6.1), PHASE (the workflow
//! waits for these lines to click, type and take its screenshots), ERR or END. Every JSON object
//! has `t`, the milliseconds since the start. The same lines go to the file named by
//! `MARCEL_DECK_SPIKE_LOG`, when it is set.
//!
//! Nothing here stops the app: each failure is a fact in the log. The sequence runs on timers of
//! Chromium's UI thread (`Step`).

use std::cell::RefCell;
use std::io::Write;
use std::os::raw::c_int;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use cef::*;
use serde_json::{json, Value as Json};
use tauri::{AppHandle, Manager};

/// The room of the page, in physical pixels from the top left of the content of the app window.
const ROOM: [i32; 4] = [60, 90, 700, 460];
/// The app window moves by this much for S5.
const MOVE: (i32, i32) = (120, 60);
/// The accelerators of S7: Ctrl+T with the high priority, Ctrl+J without.
const ACC_T: c_int = 9001;
const ACC_J: c_int = 9002;
/// `EVENTFLAG_CONTROL_DOWN` of CEF (`cef_event_flags_t`, 1 << 2), for `send_key_press`.
const EVENTFLAG_CONTROL_DOWN: u32 = 4;
/// The commands of Chrome that the spike stops: they would open or close windows of Chrome.
const STOPPED: [&std::ffi::CStr; 8] = [
    c"IDC_NEW_TAB",
    c"IDC_NEW_WINDOW",
    c"IDC_NEW_INCOGNITO_WINDOW",
    c"IDC_CLOSE_TAB",
    c"IDC_CLOSE_WINDOW",
    c"IDC_RESTORE_TAB",
    c"IDC_EXIT",
    c"IDC_SHOW_DOWNLOADS",
];

static START: OnceLock<Instant> = OnceLock::new();
static LOG: OnceLock<PathBuf> = OnceLock::new();
static MODE: OnceLock<String> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
/// The native handle of the app window (HWND, or the XID of its top-level X window).
static DECK: AtomicUsize = AtomicUsize::new(0);
/// The last title the page gave (`on_title_change`), and how many it gave.
static TITLE: Mutex<String> = Mutex::new(String::new());
static TITLES: AtomicU64 = AtomicU64::new(0);
static ACCEL_T: AtomicU32 = AtomicU32::new(0);
static ACCEL_J: AtomicU32 = AtomicU32::new(0);
/// The ids of the commands of Chrome that `on_chrome_command` saw.
static COMMANDS: Mutex<Vec<c_int>> = Mutex::new(Vec::new());

struct Made {
    window: Window,
    view: BrowserView,
    /// The native handle of the window of the page.
    tab: usize,
}

thread_local! {
    static MADE: RefCell<Option<Made>> = const { RefCell::new(None) };
    /// What a step keeps for the next one (counters, a rectangle).
    static KEPT: RefCell<Json> = const { RefCell::new(Json::Null) };
}

fn fact(id: &str, mut value: Json) {
    let t = START.get().map(|s| s.elapsed().as_millis() as u64).unwrap_or(0);
    if let Some(object) = value.as_object_mut() {
        object.insert("t".to_string(), json!(t));
    }
    let line = format!("SPIKE {id} {value}\n");
    let out = std::io::stdout();
    let mut out = out.lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.flush();
    if let Some(path) = LOG.get() {
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = file.write_all(line.as_bytes());
        }
    }
}

fn mode() -> &'static str {
    MODE.get().map(String::as_str).unwrap_or("")
}

fn deck() -> usize {
    DECK.load(Ordering::Relaxed)
}

/// The window, its page and its native handle. Cloned: a call into Chromium may come back into a
/// handler of this file before it returns.
fn made() -> Option<(Window, BrowserView, usize)> {
    MADE.with(|m| m.try_borrow().ok().and_then(|m| m.as_ref().map(|m| (m.window.clone(), m.view.clone(), m.tab))))
}

fn keep(value: Json) {
    KEPT.with(|k| *k.borrow_mut() = value);
}

fn kept() -> Json {
    KEPT.with(|k| k.borrow().clone())
}

/// The test page: a green body, and a title that changes at each frame:
/// "spike <frames> <keys pressed in the page> <last key>".
fn page_url() -> String {
    const HTML: &str = "<title>spike 0 0 -</title><body style=\"margin:0;background:#00c853\"><script>let n=0,k=0,l='-';addEventListener('keydown',e=>{k++;l=e.key},true);(function f(){document.title='spike '+(++n)+' '+k+' '+l;requestAnimationFrame(f)})()</script>";
    let mut url = String::from("data:text/html,");
    for byte in HTML.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~:/;,=()'+!*".contains(&byte) {
            url.push(byte as char);
        } else {
            url.push_str(&format!("%{byte:02X}"));
        }
    }
    url
}

/// (frames, keys, last key) of a title of the test page.
fn read_title(title: &str) -> (i64, i64, String) {
    let mut parts = title.split_whitespace();
    if parts.next() != Some("spike") {
        return (-1, -1, String::new());
    }
    let frames = parts.next().and_then(|n| n.parse().ok()).unwrap_or(-1);
    let keys = parts.next().and_then(|n| n.parse().ok()).unwrap_or(-1);
    (frames, keys, parts.next().unwrap_or_default().to_string())
}

/// The title of the page, asked from the browser now (not the last one it sent).
fn title_now(view: &BrowserView) -> String {
    view.browser()
        .and_then(|b| b.host())
        .and_then(|h| h.visible_navigation_entry())
        .map(|e| CefString::from(&e.title()).to_string())
        .unwrap_or_default()
}

fn url_now(view: &BrowserView) -> String {
    view.browser().and_then(|b| b.main_frame()).map(|f| CefString::from(&f.url()).to_string()).unwrap_or_default()
}

/// The counters of the page, by both ways: `sent` is the last title Chromium sent.
fn counters(view: &BrowserView) -> Json {
    let asked = title_now(view);
    let sent = TITLE.lock().map(|t| t.clone()).unwrap_or_default();
    let (frames, keys, last) = read_title(&asked);
    json!({ "frames": frames, "keys": keys, "last": last, "frames_sent": read_title(&sent).0, "titles_sent": TITLES.load(Ordering::Relaxed), "title": asked })
}

/// The rectangle of the room on the screen, in physical pixels, against the app window as it is now.
fn room_now() -> Option<[i32; 4]> {
    let [x, y, w, h] = os::deck_content(deck())?;
    let width = ROOM[2].min(w - ROOM[0] - 20).max(120);
    let height = ROOM[3].min(h - ROOM[1] - 20).max(120);
    Some([x + ROOM[0], y + ROOM[1], width, height])
}

fn id_of(name: &std::ffi::CStr) -> c_int {
    unsafe { cef::sys::cef_id_for_command_id_name(name.as_ptr()) }
}

/// Starts the spike when `MARCEL_DECK_SPIKE` is set. Called from `setup`, once the app window is built.
pub fn start(app: &AppHandle) {
    let Some(asked) = std::env::var("MARCEL_DECK_SPIKE").ok().filter(|v| !v.is_empty()) else { return };
    let _ = START.set(Instant::now());
    if let Some(path) = std::env::var_os("MARCEL_DECK_SPIKE_LOG").filter(|v| !v.is_empty()) {
        let _ = LOG.set(PathBuf::from(path));
    }
    let chosen = if os::MODES.contains(&asked.as_str()) { asked.clone() } else { os::MODES[0].to_string() };
    let _ = MODE.set(chosen.clone());
    let _ = APP.set(app.clone());
    let app = app.clone();
    // The handle of the app window is asked from another thread: the main thread answers it.
    std::thread::spawn(move || {
        let mut handle = 0;
        for _ in 0..100 {
            handle = app.get_webview_window(crate::WINDOW).and_then(|w| deck_handle(&w)).unwrap_or(0);
            if handle != 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        DECK.store(handle, Ordering::Relaxed);
        fact("S0", json!({ "asked": asked, "mode": chosen, "os": std::env::consts::OS, "deck": os::hex(handle), "pid": std::process::id() }));
        if handle == 0 {
            fact("ERR", json!({ "where": "start", "error": "no native handle for the app window" }));
            fact("END", json!({ "ok": false }));
            return;
        }
        // The interface loads first: the app window is in its place and has its content.
        std::thread::sleep(Duration::from_millis(3000));
        for tries in 0..50 {
            if post_task(ThreadId::UI, Some(&mut Create::new(0))) != 0 {
                return;
            }
            if tries == 0 {
                fact("ERR", json!({ "where": "start", "error": "post_task refused, trying again" }));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        fact("ERR", json!({ "where": "start", "error": "Chromium's UI thread never took the task" }));
        fact("END", json!({ "ok": false }));
    });
}

#[cfg(windows)]
fn deck_handle(window: &tauri::WebviewWindow) -> Option<usize> {
    window.hwnd().ok().map(|h| h.0 as usize)
}

#[cfg(target_os = "linux")]
fn deck_handle(window: &tauri::WebviewWindow) -> Option<usize> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    match HasWindowHandle::window_handle(window).ok()?.as_raw() {
        RawWindowHandle::Xlib(h) => Some(h.window as usize),
        RawWindowHandle::Xcb(h) => Some(h.window.get() as usize),
        _ => None,
    }
}

/// A panic must not cross Chromium's C code: it becomes a fact.
fn guarded(place: &str, work: impl FnOnce()) {
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).is_err() {
        fact("ERR", json!({ "where": place, "error": "panic" }));
    }
}

wrap_task! {
    struct Create {
        _unused: u8,
    }

    impl Task {
        fn execute(&self) {
            guarded("create", || {
                let mut delegate = SpikeView::new(0);
                let mut client = SpikeClient::new(0);
                let view = browser_view_create(Some(&mut client), None, Some(&BrowserSettings::default()), None, None, Some(&mut delegate));
                fact("S1", json!({ "step": "browser_view_create", "ok": view.is_some() }));
                if view.is_none() {
                    fact("END", json!({ "ok": false }));
                    return;
                }
                let mut window = SpikeWindow::new(RefCell::new(view));
                let made = window_create_top_level(Some(&mut window));
                fact("S1", json!({ "step": "window_create_top_level", "ok": made.is_some() }));
                if made.is_none() {
                    fact("END", json!({ "ok": false }));
                }
            });
        }
    }
}

wrap_task! {
    struct Step {
        n: u32,
        tries: u32,
    }

    impl Task {
        fn execute(&self) {
            let (n, tries) = (self.n, self.tries);
            guarded("step", || step(n, tries));
        }
    }
}

fn after(ms: i64, n: u32, tries: u32) {
    if post_delayed_task(ThreadId::UI, Some(&mut Step::new(n, tries)), ms) == 0 {
        fact("ERR", json!({ "where": "after", "step": n, "error": "post_delayed_task refused" }));
    }
}

wrap_task! {
    struct Load {
        view: BrowserView,
        tries: u32,
    }

    impl Task {
        /// The page loads its address once its browser exists (as `LoadStart` in browser.rs).
        fn execute(&self) {
            guarded("load", || match self.view.browser().and_then(|b| b.main_frame()) {
                Some(frame) => frame.load_url(Some(&CefString::from(page_url().as_str()))),
                None if self.tries < 100 => {
                    post_delayed_task(ThreadId::UI, Some(&mut Load::new(self.view.clone(), self.tries + 1)), 50);
                }
                None => fact("ERR", json!({ "where": "load", "error": "no browser after 5 s" })),
            });
        }
    }
}

wrap_display_handler! {
    struct SpikeDisplay {
        _unused: u8,
    }

    impl DisplayHandler {
        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            if let Ok(mut last) = TITLE.lock() {
                *last = title.map(|t| t.to_string()).unwrap_or_default();
            }
            TITLES.fetch_add(1, Ordering::Relaxed);
        }
    }
}

wrap_command_handler! {
    struct SpikeCommands {
        _unused: u8,
    }

    // cef-rs answers 0 for a method it is not given (C++ answers true): each one is here.
    impl CommandHandler {
        fn on_chrome_command(&self, _browser: Option<&mut Browser>, command_id: c_int, _disposition: WindowOpenDisposition) -> c_int {
            let stopped = STOPPED.iter().any(|name| id_of(name) == command_id);
            if let Ok(mut seen) = COMMANDS.lock() {
                seen.push(command_id);
            }
            fact("S7", json!({ "cb": "on_chrome_command", "id": command_id, "stopped": stopped, "new_tab": command_id == id_of(c"IDC_NEW_TAB"), "focus_location": command_id == id_of(c"IDC_FOCUS_LOCATION") }));
            stopped as c_int
        }
        fn is_chrome_app_menu_item_visible(&self, _browser: Option<&mut Browser>, _command_id: c_int) -> c_int { 1 }
        fn is_chrome_app_menu_item_enabled(&self, _browser: Option<&mut Browser>, _command_id: c_int) -> c_int { 1 }
        fn is_chrome_page_action_icon_visible(&self, _icon_type: ChromePageActionIconType) -> c_int { 1 }
        fn is_chrome_toolbar_button_visible(&self, _button_type: ChromeToolbarButtonType) -> c_int { 1 }
    }
}

wrap_client! {
    struct SpikeClient {
        _unused: u8,
    }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(SpikeDisplay::new(0))
        }
        fn command_handler(&self) -> Option<CommandHandler> {
            Some(SpikeCommands::new(0))
        }
    }
}

wrap_browser_view_delegate! {
    struct SpikeView {
        _unused: u8,
    }

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn chrome_toolbar_type(&self, _browser_view: Option<&mut BrowserView>) -> ChromeToolbarType {
            ChromeToolbarType::NORMAL
        }
        fn browser_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
    }
}

wrap_window_delegate! {
    struct SpikeWindow {
        browser_view: RefCell<Option<BrowserView>>,
    }

    impl ViewDelegate {}
    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            guarded("on_window_created", || {
                let browser_view = self.browser_view.borrow();
                let (Some(window), Some(browser_view)) = (window, browser_view.as_ref()) else {
                    fact("S1", json!({ "step": "on_window_created", "ok": false, "error": "no window or no view" }));
                    return;
                };
                // The page and the toolbar fill the window (the layout of a tab in browser.rs).
                let mut view = View::from(browser_view);
                let settings = BoxLayoutSettings { horizontal: 0, cross_axis_alignment: AxisAlignment::STRETCH, ..Default::default() };
                let layout = window.set_to_box_layout(Some(&settings));
                window.add_child_view(Some(&mut view));
                if let Some(layout) = &layout {
                    layout.set_flex_for_view(Some(&mut view), 1);
                }
                let mut toolbar_there = false;
                if let Some(toolbar) = browser_view.chrome_toolbar().as_mut() {
                    window.add_child_view_at(Some(toolbar), 0);
                    toolbar.set_visible(1);
                    toolbar_there = true;
                }
                view.set_visible(1);
                window.layout();
                let tab = handle_of(window);
                window.set_accelerator(ACC_T, 'T' as c_int, 0, 1, 0, 1);
                window.set_accelerator(ACC_J, 'J' as c_int, 0, 1, 0, 0);
                fact("S1", json!({ "step": "on_window_created", "ok": tab != 0, "handle": os::hex(tab), "toolbar": toolbar_there, "layout": layout.is_some() }));
                MADE.with(|m| {
                    if let Ok(mut m) = m.try_borrow_mut() {
                        *m = Some(Made { window: window.clone(), view: browser_view.clone(), tab });
                    }
                });
                post_task(ThreadId::UI, Some(&mut Load::new(browser_view.clone(), 0)));
                // One turn of the loop later: the window must exist for the system before it is attached.
                after(0, 0, 0);
            });
        }

        fn on_window_activation_changed(&self, _window: Option<&mut Window>, active: c_int) {
            fact("S4", json!({ "cb": "on_window_activation_changed", "active": active != 0 }));
        }

        fn on_accelerator(&self, _window: Option<&mut Window>, command_id: c_int) -> c_int {
            match command_id {
                ACC_T => ACCEL_T.fetch_add(1, Ordering::Relaxed),
                ACC_J => ACCEL_J.fetch_add(1, Ordering::Relaxed),
                _ => 0,
            };
            fact("S7", json!({ "cb": "on_accelerator", "id": command_id, "key": if command_id == ACC_T { "ctrl+t" } else { "ctrl+j" } }));
            1
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 { 1 }
        // 0 on macOS. On Linux Chromium then pins the size of the window (design, D6): 1 there.
        fn can_resize(&self, _window: Option<&mut Window>) -> i32 { cfg!(target_os = "linux") as i32 }
        fn can_close(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn initial_bounds(&self, _window: Option<&mut Window>) -> Rect { Rect { x: 0, y: 0, width: 1100, height: 760 } }
        fn window_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
    }
}

#[cfg(windows)]
fn handle_of(window: &Window) -> usize {
    window.window_handle().0 as usize
}

#[cfg(target_os = "linux")]
fn handle_of(window: &Window) -> usize {
    window.window_handle() as usize
}

/// What Chromium says of its window: its bounds are in its own units (DIP), not in pixels.
fn cef_view_of(window: &Window, view: &BrowserView) -> Json {
    let bounds = window.bounds();
    let client = window.client_area_bounds_in_screen();
    let scale = window.display().map(|d| d.device_scale_factor() as f64);
    json!({
        "bounds_dip": [bounds.x, bounds.y, bounds.width, bounds.height],
        "client_dip": [client.x, client.y, client.width, client.height],
        "scale": scale,
        "visible": window.is_visible() != 0,
        "active": window.is_active() != 0,
        "page_has_focus": View::from(view).has_focus() != 0,
    })
}

fn rect_matches(got: Option<[i32; 4]>, want: Option<[i32; 4]>) -> bool {
    match (got, want) {
        (Some(g), Some(w)) => g.iter().zip(w.iter()).all(|(a, b)| (a - b).abs() <= 1),
        _ => false,
    }
}

fn phase(name: &str, mut more: Json) {
    if let Some(object) = more.as_object_mut() {
        object.insert("name".to_string(), json!(name));
    }
    fact("PHASE", more);
}

/// The sequence. Each step logs its facts and asks for the next one.
fn step(n: u32, tries: u32) {
    let Some((window, view, tab)) = made() else {
        fact("ERR", json!({ "where": "step", "step": n, "error": "no window" }));
        fact("END", json!({ "ok": false }));
        return;
    };
    let (mode, deck) = (mode(), deck());
    if window.is_closed() != 0 {
        fact("ERR", json!({ "where": "step", "step": n, "error": "the window is closed" }));
        fact("END", json!({ "ok": false }));
        return;
    }
    match n {
        // Attached before the first show, shown without a word to the user.
        0 => {
            let before = os::focus_facts(deck, tab);
            let Some(attach) = os::attach(mode, deck, tab) else {
                if tries < 40 {
                    return after(50, 0, tries + 1);
                }
                fact("S2", json!({ "step": "attach", "ok": false, "error": "the window never existed for the system", "tries": tries }));
                fact("END", json!({ "ok": false }));
                return;
            };
            fact("S2", json!({ "step": "attach", "mode": mode, "tries": tries, "facts": attach }));
            let shown = match os::show_quiet(tab) {
                Some(native) => json!({ "by": "native", "facts": native }),
                None => {
                    window.show();
                    json!({ "by": "window.show" })
                }
            };
            fact("S4", json!({ "step": "show", "before": before, "show": shown }));
            keep(json!({ "before": before }));
            after(1500, 1, 0);
        }
        1 => {
            let counters = counters(&view);
            let painting = counters["frames"].as_i64().unwrap_or(-1) > 0;
            fact("S4", json!({ "step": "after_show", "before": kept()["before"], "after": os::focus_facts(deck, tab), "page": counters, "painting": painting, "cef": cef_view_of(&window, &view) }));
            if !painting && window.is_visible() == 0 {
                // The native show did not tell Chromium: its own show, with what it does to the keyboard.
                window.show();
                fact("S4", json!({ "step": "fallback", "by": "window.show" }));
            }
            fact("S2", json!({ "step": "check", "mode": mode, "facts": os::attached(mode, deck, tab) }));
            after(1000, 2, 0);
        }
        2 => {
            let room = room_now();
            let placed = room.map(|r| os::place(mode, deck, tab, r, true));
            fact("S3", json!({ "step": "place", "room": room, "deck_content": os::deck_content(deck), "facts": placed }));
            after(700, 3, 0);
        }
        3 => {
            let (room, rect) = (room_now(), os::rect(tab));
            let counters = counters(&view);
            fact("S3", json!({ "step": "placed", "rect": rect, "want": room, "ok": rect_matches(rect, room), "page": counters, "cef": cef_view_of(&window, &view), "os_scale": os::scale(deck) }));
            phase("placed", json!({ "rect": rect, "shot": "1" }));
            after(4000, 4, 0);
        }
        // The app window moves: does the page follow by itself, and after one more placing?
        4 => {
            let before = os::rect(tab);
            fact("S5", json!({ "step": "move_deck", "by": [MOVE.0, MOVE.1], "tab_before": before, "facts": os::move_deck(deck, MOVE.0, MOVE.1) }));
            keep(json!({ "tab_before": before }));
            after(900, 5, 0);
        }
        5 => {
            let (room, rect) = (room_now(), os::rect(tab));
            let followed = rect_matches(rect, room);
            fact("S5", json!({ "step": "after_move", "tab_before": kept()["tab_before"], "rect": rect, "want": room, "followed_alone": followed }));
            if !followed {
                let placed = room.map(|r| os::place(mode, deck, tab, r, true));
                fact("S5", json!({ "step": "follow", "facts": placed }));
            }
            after(600, 6, 0);
        }
        6 => {
            let (room, rect) = (room_now(), os::rect(tab));
            fact("S5", json!({ "step": "final", "rect": rect, "want": room, "ok": rect_matches(rect, room), "page": counters(&view) }));
            phase("moved", json!({ "rect": rect, "shot": "2" }));
            after(4000, 7, 0);
        }
        // Out of sight, still painting? First as the port plans it, then fully out.
        7 | 9 => {
            let variant = if n == 7 { 0 } else { 1 };
            let room = room_now();
            let parked = room.map(|r| os::park(mode, deck, tab, r, variant));
            keep(json!({ "page": counters(&view), "parked": parked, "variant": variant }));
            after(1500, n + 1, 0);
        }
        8 | 10 => {
            let (was, now) = (kept(), counters(&view));
            let (c0, c1) = (was["page"]["frames"].as_i64().unwrap_or(-1), now["frames"].as_i64().unwrap_or(-1));
            fact("S6", json!({ "variant": was["variant"], "how": was["parked"], "rect": os::rect(tab), "frames_before": c0, "frames_after": c1, "advanced": c0 >= 0 && c1 > c0, "per_second": if c0 >= 0 && c1 >= c0 { json!((c1 - c0) as f64 / 1.5) } else { Json::Null }, "titles_sent": now["titles_sent"], "visible": window.is_visible() != 0 }));
            if n == 8 {
                return after(0, 9, 0);
            }
            let room = room_now();
            let placed = room.map(|r| os::place(mode, deck, tab, r, true));
            fact("S6", json!({ "step": "back", "facts": placed }));
            after(700, 11, 0);
        }
        // A click in the page: who has the keyboard after it?
        11 => {
            let rect = os::rect(tab).or(room_now()).unwrap_or([0, 0, 0, 0]);
            let before = os::focus_facts(deck, tab);
            keep(json!({ "before": before }));
            fact("S9", json!({ "step": "before_click", "focus": before, "cef": cef_view_of(&window, &view) }));
            phase("click-page", json!({ "x": rect[0] + rect[2] / 2, "y": rect[1] + rect[3] * 2 / 3, "rect": rect }));
            after(4000, 12, 0);
        }
        12 => {
            let focus = os::focus_facts(deck, tab);
            let on_tab = focus["on_tab"].as_bool().unwrap_or(false);
            fact("S9", json!({ "step": "after_click", "before": kept()["before"], "focus": focus, "click_gave_keys": on_tab, "cef": cef_view_of(&window, &view) }));
            if !on_tab {
                let native = os::keys_to_tab(mode, tab);
                if native.is_none() {
                    window.activate();
                }
                fact("S9", json!({ "step": "give_keys_to_tab", "by": if native.is_some() { "native" } else { "window.activate" }, "facts": native }));
            }
            View::from(&view).request_focus();
            keep(json!({ "t": ACCEL_T.load(Ordering::Relaxed), "j": ACCEL_J.load(Ordering::Relaxed), "page": counters(&view) }));
            phase("keys-page", json!({ "send": ["ctrl+t", "ctrl+j", "a", "b"] }));
            after(5000, 13, 0);
        }
        // The keys of the app with the keyboard in the page, then in the address field.
        13 | 15 => {
            let (was, now) = (kept(), counters(&view));
            let commands = COMMANDS.lock().map(|c| c.clone()).unwrap_or_default();
            let (t, j) = (ACCEL_T.load(Ordering::Relaxed), ACCEL_J.load(Ordering::Relaxed));
            fact("S7", json!({
                "step": "summary", "where": if n == 13 { "page" } else { "address" },
                "ctrl_t_accelerator": t as i64 - was["t"].as_i64().unwrap_or(0),
                "ctrl_j_accelerator": j as i64 - was["j"].as_i64().unwrap_or(0),
                "chrome_commands": commands,
                "page_keys": now["keys"].as_i64().unwrap_or(-1) - was["page"]["keys"].as_i64().unwrap_or(0),
                "page_last_key": now["last"],
                "focus": os::focus_facts(deck, tab),
            }));
            if n == 15 {
                let url = url_now(&view);
                fact("S8", json!({ "step": "result", "attempt": "execute_chrome_command", "url": url, "ok": url.ends_with("#a1"), "cef": cef_view_of(&window, &view) }));
                // The test page again, with the keyboard in it, for the second attempt.
                if let Some(frame) = view.browser().and_then(|b| b.main_frame()) {
                    frame.load_url(Some(&CefString::from(page_url().as_str())));
                }
                View::from(&view).request_focus();
                return after(1500, 16, 0);
            }
            let id = id_of(c"IDC_FOCUS_LOCATION");
            let host = view.browser().and_then(|b| b.host());
            if let (true, Some(host)) = (id >= 0, host.as_ref()) {
                host.execute_chrome_command(id, WindowOpenDisposition::CURRENT_TAB);
            }
            fact("S8", json!({ "step": "attempt", "attempt": "execute_chrome_command", "id": id, "sent": id >= 0 && host.is_some() }));
            after(300, 14, 0);
        }
        14 => {
            keep(json!({ "t": ACCEL_T.load(Ordering::Relaxed), "j": ACCEL_J.load(Ordering::Relaxed), "page": counters(&view) }));
            fact("S8", json!({ "step": "after_attempt", "attempt": "execute_chrome_command", "cef": cef_view_of(&window, &view), "focus": os::focus_facts(deck, tab) }));
            phase("keys-address-1", json!({ "send": ["ctrl+t", "about:blank#a1", "enter"] }));
            // Long: the driver types slowly and takes a screenshot before Enter, on a shared runner.
            after(9000, 15, 0);
        }
        16 => {
            window.send_key_press('L' as c_int, EVENTFLAG_CONTROL_DOWN);
            fact("S8", json!({ "step": "attempt", "attempt": "send_key_press", "page_before": counters(&view) }));
            after(300, 17, 0);
        }
        17 => {
            fact("S8", json!({ "step": "after_attempt", "attempt": "send_key_press", "cef": cef_view_of(&window, &view), "focus": os::focus_facts(deck, tab) }));
            phase("keys-address-2", json!({ "send": ["about:blank#a2", "enter"] }));
            after(8000, 18, 0);
        }
        // The keyboard back to the interface.
        18 => {
            let url = url_now(&view);
            fact("S8", json!({ "step": "result", "attempt": "send_key_press", "url": url, "ok": url.ends_with("#a2") }));
            if let Some(frame) = view.browser().and_then(|b| b.main_frame()) {
                frame.load_url(Some(&CefString::from(page_url().as_str())));
            }
            after(1200, 19, 0);
        }
        19 => {
            deck_page("window.__spike = 0; window.addEventListener('keydown', function (e) { history.replaceState(null, '', '#spike-' + (++window.__spike) + '-' + e.key); }, true);", false);
            let before = os::focus_facts(deck, tab);
            let given = os::keys_to_deck(mode, deck, tab);
            fact("S10", json!({ "step": "give_keys_to_deck", "before": before, "facts": given, "after": os::focus_facts(deck, tab) }));
            keep(json!({ "t": ACCEL_T.load(Ordering::Relaxed), "page": counters(&view) }));
            phase("keys-deck", json!({ "send": ["z", "ctrl+t"] }));
            after(5000, 20, 0);
        }
        20 => {
            let (was, now) = (kept(), counters(&view));
            fact("S10", json!({
                "step": "result",
                "focus": os::focus_facts(deck, tab),
                "ctrl_t_accelerator": ACCEL_T.load(Ordering::Relaxed) as i64 - was["t"].as_i64().unwrap_or(0),
                "page_keys": now["keys"].as_i64().unwrap_or(-1) - was["page"]["keys"].as_i64().unwrap_or(0),
                "cef": cef_view_of(&window, &view),
            }));
            // The address of the interface says which keys it got (see the listener of step 19).
            deck_page("", true);
            after(1500, 21, 0);
        }
        _ => fact("END", json!({ "ok": true })),
    }
}

/// Runs `code` in the page of the interface, or logs its address (S10). From a thread of its own:
/// a handler of Chromium must not wait for the Tauri runtime.
fn deck_page(code: &'static str, read: bool) {
    let Some(app) = APP.get().cloned() else { return };
    std::thread::spawn(move || {
        let Some(window) = app.get_webview_window(crate::WINDOW) else {
            fact("S10", json!({ "step": "deck_page", "error": "no app window" }));
            return;
        };
        if read {
            let url = window.url().map(|u| u.to_string()).unwrap_or_default();
            let keys = url.split_once("#spike-").map(|(_, rest)| rest.to_string());
            fact("S10", json!({ "step": "deck_page", "deck_got_keys": keys.is_some(), "keys": keys, "fragment": url.split_once('#').map(|(_, f)| f.to_string()) }));
        } else {
            let done = window.eval(code);
            fact("S10", json!({ "step": "deck_listener", "ok": done.is_ok() }));
        }
    });
}

// ---- os: windows ----
#[cfg(windows)]
mod os {
    use std::ptr::null_mut;

    use serde_json::{json, Value as Json};
    use windows_sys::Win32::Foundation::{GetLastError, SetLastError, HWND, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetActiveWindow, GetFocus, SetActiveWindow, SetFocus};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetClientRect, GetForegroundWindow, GetParent, GetWindow, GetWindowLongPtrW, GetWindowRect, IsChild, IsWindow,
        IsWindowVisible, SetLayeredWindowAttributes, SetParent, SetWindowLongPtrW, SetWindowPos, ShowWindow, GA_ROOT, GWLP_HWNDPARENT,
        GWL_EXSTYLE, GWL_STYLE, GW_OWNER, HWND_TOP, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        SW_SHOWNOACTIVATE, WS_CHILD, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP,
    };

    pub const MODES: [&str; 2] = ["owned", "child"];

    fn h(handle: usize) -> HWND {
        handle as HWND
    }

    pub fn hex(handle: usize) -> String {
        format!("0x{handle:x}")
    }

    fn styles(tab: usize) -> (u32, u32) {
        unsafe { (GetWindowLongPtrW(h(tab), GWL_STYLE) as u32, GetWindowLongPtrW(h(tab), GWL_EXSTYLE) as u32) }
    }

    /// Owner (`owned`) or parent (`child`) = the app window, and alpha 0 before the first show.
    /// `None`: the window does not exist yet.
    pub fn attach(mode: &str, deck: usize, tab: usize) -> Option<Json> {
        unsafe {
            if IsWindow(h(tab)) == 0 {
                return None;
            }
            let (style, ex) = styles(tab);
            let (previous, error);
            if mode == "child" {
                SetWindowLongPtrW(h(tab), GWL_STYLE, ((style & !WS_POPUP) | WS_CHILD) as isize);
                SetLastError(0);
                previous = SetParent(h(tab), h(deck)) as usize;
                error = GetLastError();
            } else {
                SetLastError(0);
                previous = SetWindowLongPtrW(h(tab), GWLP_HWNDPARENT, deck as isize) as usize;
                error = GetLastError();
            }
            let tool = if mode == "child" { 0 } else { WS_EX_TOOLWINDOW };
            SetWindowLongPtrW(h(tab), GWL_EXSTYLE, ((ex & !WS_EX_APPWINDOW) | WS_EX_LAYERED | tool) as isize);
            SetLastError(0);
            let layered = SetLayeredWindowAttributes(h(tab), 0, 0, LWA_ALPHA);
            let layered_error = GetLastError();
            SetWindowPos(h(tab), null_mut(), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
            let (style_now, ex_now) = styles(tab);
            Some(json!({
                "previous": hex(previous), "error": error,
                "style_before": hex(style as usize), "ex_before": hex(ex as usize),
                "style": hex(style_now as usize), "ex": hex(ex_now as usize),
                "alpha0": layered != 0, "alpha_error": layered_error,
            }))
        }
    }

    pub fn attached(mode: &str, deck: usize, tab: usize) -> Json {
        unsafe {
            let owner = GetWindow(h(tab), GW_OWNER) as usize;
            let parent = GetParent(h(tab)) as usize;
            let root = GetAncestor(h(tab), GA_ROOT) as usize;
            let (style, ex) = styles(tab);
            let ok = if mode == "child" { root == deck && style & WS_CHILD != 0 } else { owner == deck };
            json!({
                "ok": ok, "owner": hex(owner), "parent": hex(parent), "root": hex(root), "deck": hex(deck),
                "style": hex(style as usize), "ex": hex(ex as usize),
                "appwindow": ex & WS_EX_APPWINDOW != 0, "layered": ex & WS_EX_LAYERED != 0, "visible": IsWindowVisible(h(tab)) != 0,
            })
        }
    }

    /// The first show, without the keyboard and without bringing the app to the front.
    pub fn show_quiet(tab: usize) -> Option<Json> {
        unsafe {
            let was = ShowWindow(h(tab), SW_SHOWNOACTIVATE);
            Some(json!({ "call": "ShowWindow(SW_SHOWNOACTIVATE)", "was_visible": was != 0, "visible": IsWindowVisible(h(tab)) != 0 }))
        }
    }

    pub fn focus_facts(deck: usize, tab: usize) -> Json {
        unsafe {
            let (foreground, active, focus) = (GetForegroundWindow() as usize, GetActiveWindow() as usize, GetFocus() as usize);
            let within = |window: usize, top: usize| window != 0 && (window == top || IsChild(h(top), h(window)) != 0);
            json!({
                "foreground": hex(foreground), "active": hex(active), "focus": hex(focus),
                "foreground_is_tab": foreground == tab, "foreground_is_deck": foreground == deck,
                "on_tab": within(focus, tab), "on_deck": within(focus, deck) && !within(focus, tab),
            })
        }
    }

    /// The content of the app window on the screen: [x, y, width, height] in physical pixels.
    pub fn deck_content(deck: usize) -> Option<[i32; 4]> {
        unsafe {
            let mut client = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            let mut origin = POINT { x: 0, y: 0 };
            if GetClientRect(h(deck), &mut client) == 0 || ClientToScreen(h(deck), &mut origin) == 0 {
                return None;
            }
            Some([origin.x, origin.y, client.right - client.left, client.bottom - client.top])
        }
    }

    pub fn scale(deck: usize) -> Option<f64> {
        Some(unsafe { GetDpiForWindow(h(deck)) } as f64 / 96.0)
    }

    fn set_alpha(tab: usize, alpha: u8, through: bool) -> bool {
        unsafe {
            let ex = GetWindowLongPtrW(h(tab), GWL_EXSTYLE) as u32;
            let want = if through { ex | WS_EX_TRANSPARENT } else { ex & !WS_EX_TRANSPARENT } | WS_EX_LAYERED;
            if want != ex {
                SetWindowLongPtrW(h(tab), GWL_EXSTYLE, want as isize);
            }
            SetLayeredWindowAttributes(h(tab), 0, alpha, LWA_ALPHA) != 0
        }
    }

    fn move_to(mode: &str, deck: usize, tab: usize, rect: [i32; 4]) -> (bool, u32) {
        unsafe {
            SetLastError(0);
            let done = if mode == "child" {
                // A child is placed against the content of its parent, above the page of the interface.
                let origin = deck_content(deck).unwrap_or([0, 0, 0, 0]);
                SetWindowPos(h(tab), HWND_TOP, rect[0] - origin[0], rect[1] - origin[1], rect[2], rect[3], SWP_NOACTIVATE)
            } else {
                SetWindowPos(h(tab), null_mut(), rect[0], rect[1], rect[2], rect[3], SWP_NOZORDER | SWP_NOACTIVATE)
            };
            (done != 0, GetLastError())
        }
    }

    /// Puts the window over `rect` (screen, physical pixels), seen (alpha 255) or not (alpha 0, clicks pass).
    pub fn place(mode: &str, deck: usize, tab: usize, rect: [i32; 4], seen: bool) -> Json {
        let (moved, error) = move_to(mode, deck, tab, rect);
        let alpha = set_alpha(tab, if seen { 255 } else { 0 }, !seen);
        json!({ "call": "SetWindowPos", "ok": moved, "error": error, "alpha_ok": alpha, "seen": seen })
    }

    /// Out of sight. 0: in its place with alpha 0 and no clicks (the plan). 1: opaque, far off the screen.
    pub fn park(mode: &str, deck: usize, tab: usize, rect: [i32; 4], variant: u32) -> Json {
        if variant == 0 {
            let mut facts = place(mode, deck, tab, rect, false);
            facts["how"] = json!("alpha 0 + WS_EX_TRANSPARENT, in its place");
            return facts;
        }
        let (moved, error) = move_to(mode, deck, tab, [-32000, -32000, rect[2], rect[3]]);
        let alpha = set_alpha(tab, 255, false);
        json!({ "how": "opaque at -32000,-32000", "ok": moved, "error": error, "alpha_ok": alpha })
    }

    pub fn rect(tab: usize) -> Option<[i32; 4]> {
        unsafe {
            let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            (GetWindowRect(h(tab), &mut r) != 0).then_some([r.left, r.top, r.right - r.left, r.bottom - r.top])
        }
    }

    pub fn move_deck(deck: usize, dx: i32, dy: i32) -> Json {
        let before = rect(deck);
        let Some([x, y, _, _]) = before else { return json!({ "ok": false, "error": "no rectangle for the app window" }) };
        let done = unsafe { SetWindowPos(h(deck), null_mut(), x + dx, y + dy, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE) };
        json!({ "call": "SetWindowPos", "ok": done != 0, "before": before, "after": rect(deck) })
    }

    /// `None`: Chromium does it (`Window::activate`).
    pub fn keys_to_tab(_mode: &str, _tab: usize) -> Option<Json> {
        None
    }

    pub fn keys_to_deck(mode: &str, deck: usize, _tab: usize) -> Json {
        unsafe {
            SetLastError(0);
            let previous = SetActiveWindow(h(deck)) as usize;
            let error = GetLastError();
            let mut facts = json!({ "call": "SetActiveWindow", "previous": hex(previous), "error": error });
            if mode == "child" {
                // The tab is a child of the app window, which is then the active window already: the call above
                // changes nothing. The other way of the design, in the same run.
                SetLastError(0);
                let had = SetFocus(h(deck)) as usize;
                let error = GetLastError();
                facts["set_focus"] = json!({ "previous": hex(had), "error": error });
            }
            facts
        }
    }
}

// ---- os: linux ----
#[cfg(target_os = "linux")]
mod os {
    use std::os::raw::{c_int, c_uint, c_ulong};
    use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
    use std::sync::OnceLock;

    use serde_json::{json, Value as Json};
    use x11_dl::xlib::{CurrentTime, Display, IsViewable, RevertToParent, XErrorEvent, XWindowAttributes, Xlib};

    pub const MODES: [&str; 2] = ["reparent", "transient"];

    /// Xlib and a connection of our own (Chromium and GTK each have theirs). Used on the main thread only.
    static X: OnceLock<Option<(Xlib, usize)>> = OnceLock::new();
    /// The X window of the runtime that holds the page of the interface, inside the app window.
    static HOST: AtomicUsize = AtomicUsize::new(0);
    /// The last X error of our own requests: (error code << 8) | request code. 0: none.
    static ERROR: AtomicU32 = AtomicU32::new(0);

    type Conn = (&'static Xlib, *mut Display);

    pub fn hex(handle: usize) -> String {
        format!("0x{handle:x}")
    }

    fn x() -> Option<Conn> {
        X.get_or_init(|| {
            let lib = Xlib::open().ok()?;
            let display = unsafe { (lib.XOpenDisplay)(std::ptr::null()) };
            (!display.is_null()).then_some((lib, display as usize))
        })
        .as_ref()
        .map(|(lib, display)| (lib, *display as *mut Display))
    }

    /// Xlib's own handler stops the process on any error (a window that is gone, a focus on a
    /// window that is not viewable). This one keeps the error and goes on.
    unsafe extern "C" fn on_error(_display: *mut Display, event: *mut XErrorEvent) -> c_int {
        if !event.is_null() {
            ERROR.store((((*event).error_code as u32) << 8) | (*event).request_code as u32, Ordering::Relaxed);
        }
        0
    }

    /// Runs `work` on our connection with the non-fatal handler, and gives the X error it met (0: none).
    /// The handler is process-wide in Xlib: the one that was there comes back at the end.
    fn trap<R>(work: impl FnOnce(Conn) -> R) -> Option<(R, u32)> {
        let conn = x()?;
        let (lib, display) = conn;
        unsafe {
            (lib.XSync)(display, 0);
            ERROR.store(0, Ordering::Relaxed);
            let before = (lib.XSetErrorHandler)(Some(on_error));
            let result = work(conn);
            (lib.XSync)(display, 0);
            (lib.XSetErrorHandler)(before);
            Some((result, ERROR.load(Ordering::Relaxed)))
        }
    }

    /// (parent, children) of `window`.
    unsafe fn tree((lib, display): Conn, window: usize) -> Option<(usize, Vec<usize>)> {
        let (mut root, mut parent): (c_ulong, c_ulong) = (0, 0);
        let mut list: *mut c_ulong = std::ptr::null_mut();
        let mut count: c_uint = 0;
        if (lib.XQueryTree)(display, window as c_ulong, &mut root, &mut parent, &mut list, &mut count) == 0 {
            return None;
        }
        let mut children = Vec::new();
        if !list.is_null() {
            children = std::slice::from_raw_parts(list, count as usize).iter().map(|c| *c as usize).collect();
            (lib.XFree)(list.cast());
        }
        Some((parent as usize, children))
    }

    unsafe fn attributes((lib, display): Conn, window: usize) -> Option<XWindowAttributes> {
        let mut attributes: XWindowAttributes = std::mem::zeroed();
        ((lib.XGetWindowAttributes)(display, window as c_ulong, &mut attributes) != 0).then_some(attributes)
    }

    /// [x, y, width, height] of `window` on the screen (the root window), in pixels.
    unsafe fn on_screen(conn: Conn, window: usize) -> Option<[i32; 4]> {
        let (lib, display) = conn;
        let attrs = attributes(conn, window)?;
        let (mut x, mut y): (c_int, c_int) = (0, 0);
        let mut child: c_ulong = 0;
        if (lib.XTranslateCoordinates)(display, window as c_ulong, attrs.root, 0, 0, &mut x, &mut y, &mut child) == 0 {
            return None;
        }
        Some([x, y, attrs.width, attrs.height])
    }

    /// True when `window` is `top` or inside it.
    unsafe fn within(conn: Conn, window: usize, top: usize) -> bool {
        let mut at = window;
        for _ in 0..32 {
            if at == 0 || top == 0 {
                return false;
            }
            if at == top {
                return true;
            }
            match tree(conn, at) {
                Some((parent, _)) => at = parent,
                None => return false,
            }
        }
        false
    }

    /// The host of the interface: the child of the app window that has a child itself (the browser
    /// of the interface). Its children too, for the facts.
    unsafe fn find_host(conn: Conn, deck: usize) -> (usize, Json) {
        let known = HOST.load(Ordering::Relaxed);
        if known != 0 {
            return (known, json!({ "host": hex(known) }));
        }
        let children = tree(conn, deck).map(|(_, c)| c).unwrap_or_default();
        let with_child: Vec<usize> = children.iter().copied().filter(|c| tree(conn, *c).is_some_and(|(_, inner)| !inner.is_empty())).collect();
        let host = with_child.first().or(children.first()).copied().unwrap_or(0);
        HOST.store(host, Ordering::Relaxed);
        let list = |l: &[usize]| l.iter().map(|c| hex(*c)).collect::<Vec<_>>();
        (host, json!({ "host": hex(host), "deck_children": list(&children), "with_a_child": list(&with_child), "ambiguous": with_child.len() != 1 }))
    }

    /// `reparent`: the window becomes a child of the host, parked with one pixel in sight, before
    /// its first map. `transient`: it stays a top-level window, transient for the app window.
    /// `None`: the window does not exist yet on our connection.
    pub fn attach(mode: &str, deck: usize, tab: usize) -> Option<Json> {
        let Some((result, error)) = trap(|conn| unsafe {
            let (lib, display) = conn;
            let attrs = attributes(conn, tab)?;
            let before = tree(conn, tab).map(|(p, _)| p).unwrap_or(0);
            let mut facts = json!({ "parent_before": hex(before), "override_redirect": attrs.override_redirect != 0, "mapped_before": attrs.map_state != 0 });
            if mode == "transient" {
                (lib.XSetTransientForHint)(display, tab as c_ulong, deck as c_ulong);
                facts["call"] = json!("XSetTransientForHint");
            } else {
                let (host, found) = find_host(conn, deck);
                facts["host"] = found;
                if host == 0 {
                    facts["error"] = json!("no host window inside the app window");
                    return Some(facts);
                }
                let (w, h) = attributes(conn, host).map(|a| (a.width, a.height)).unwrap_or((1, 1));
                (lib.XReparentWindow)(display, tab as c_ulong, host as c_ulong, w - 1, h - 1);
                (lib.XSync)(display, 0);
                facts["call"] = json!("XReparentWindow");
                facts["parked_at"] = json!([w - 1, h - 1]);
            }
            Some(facts)
        }) else {
            return Some(json!({ "error": "no X connection (libX11 or XOpenDisplay)" }));
        };
        let mut facts = result?;
        facts["x_error"] = json!(error);
        Some(facts)
    }

    pub fn attached(mode: &str, deck: usize, tab: usize) -> Json {
        let Some((mut facts, error)) = trap(|conn| unsafe {
            let (lib, display) = conn;
            let parent = tree(conn, tab).map(|(p, _)| p).unwrap_or(0);
            let (host, _) = find_host(conn, deck);
            let mut transient: c_ulong = 0;
            let has = (lib.XGetTransientForHint)(display, tab as c_ulong, &mut transient);
            let attrs = attributes(conn, tab);
            let ok = if mode == "transient" { has != 0 && transient as usize == deck } else { host != 0 && parent == host };
            json!({
                "ok": ok, "parent": hex(parent), "host": hex(host), "deck": hex(deck),
                "transient_for": if has != 0 { json!(hex(transient as usize)) } else { Json::Null },
                "inside_deck": within(conn, tab, deck),
                "viewable": attrs.map(|a| a.map_state == IsViewable), "override_redirect": attrs.map(|a| a.override_redirect != 0),
            })
        }) else {
            return json!({ "ok": false, "error": "no X connection" });
        };
        facts["x_error"] = json!(error);
        facts
    }

    /// `None`: Chromium maps the window (`Window::show`). An X child takes no keyboard when it is mapped.
    pub fn show_quiet(_tab: usize) -> Option<Json> {
        None
    }

    pub fn focus_facts(deck: usize, tab: usize) -> Json {
        let Some((mut facts, error)) = trap(|conn| unsafe {
            let (lib, display) = conn;
            let mut focus: c_ulong = 0;
            let mut revert: c_int = 0;
            (lib.XGetInputFocus)(display, &mut focus, &mut revert);
            let focus = focus as usize;
            // 0 is None and 1 is PointerRoot: no window to look for.
            let (on_tab, on_deck) = if focus > 1 { (within(conn, focus, tab), within(conn, focus, deck)) } else { (false, false) };
            json!({ "focus": hex(focus), "revert_to": revert, "on_tab": on_tab, "on_deck": on_deck && !on_tab })
        }) else {
            return json!({ "error": "no X connection" });
        };
        facts["x_error"] = json!(error);
        facts
    }

    /// The content of the app window on the screen: the host of the interface, in pixels.
    pub fn deck_content(deck: usize) -> Option<[i32; 4]> {
        trap(|conn| unsafe {
            let (host, _) = find_host(conn, deck);
            on_screen(conn, if host != 0 { host } else { deck })
        })?
        .0
    }

    /// X has no scale of its own: Chromium's one is in the facts of CEF.
    pub fn scale(_deck: usize) -> Option<f64> {
        None
    }

    /// Moves the window to `rect` (screen pixels): against its parent when it is a child of the host.
    unsafe fn move_to(conn: Conn, mode: &str, deck: usize, tab: usize, rect: [i32; 4], raise: bool) {
        let (lib, display) = conn;
        let (mut x, mut y) = (rect[0], rect[1]);
        if mode != "transient" {
            let (host, _) = find_host(conn, deck);
            if let Some(origin) = on_screen(conn, host) {
                x -= origin[0];
                y -= origin[1];
            }
        }
        (lib.XMoveResizeWindow)(display, tab as c_ulong, x, y, rect[2].max(1) as c_uint, rect[3].max(1) as c_uint);
        if raise {
            (lib.XRaiseWindow)(display, tab as c_ulong);
        }
    }

    pub fn place(mode: &str, deck: usize, tab: usize, rect: [i32; 4], _seen: bool) -> Json {
        match trap(|conn| unsafe { move_to(conn, mode, deck, tab, rect, true) }) {
            Some((_, error)) => json!({ "call": "XMoveResizeWindow + XRaiseWindow", "ok": error == 0, "x_error": error }),
            None => json!({ "ok": false, "error": "no X connection" }),
        }
    }

    /// Out of sight. 0: one pixel left in sight, at the bottom right corner of the host (`reparent`)
    /// or of the screen (`transient`). 1: fully out, at the left.
    pub fn park(mode: &str, deck: usize, tab: usize, rect: [i32; 4], variant: u32) -> Json {
        let done = trap(|conn| unsafe {
            let (lib, display) = conn;
            let area = if mode == "transient" {
                let screen = (lib.XDefaultScreen)(display);
                Some([0, 0, (lib.XDisplayWidth)(display, screen), (lib.XDisplayHeight)(display, screen)])
            } else {
                let (host, _) = find_host(conn, deck);
                on_screen(conn, host)
            };
            let area = area?;
            let to = if variant == 0 { [area[0] + area[2] - 1, area[1] + area[3] - 1] } else { [area[0] - rect[2] - 100, area[1]] };
            move_to(conn, mode, deck, tab, [to[0], to[1], rect[2], rect[3]], false);
            Some(to)
        });
        match done {
            Some((to, error)) => json!({ "how": if variant == 0 { "one pixel in sight" } else { "fully out" }, "to": to, "ok": to.is_some() && error == 0, "x_error": error }),
            None => json!({ "ok": false, "error": "no X connection" }),
        }
    }

    pub fn rect(tab: usize) -> Option<[i32; 4]> {
        trap(|conn| unsafe { on_screen(conn, tab) })?.0
    }

    pub fn move_deck(deck: usize, dx: i32, dy: i32) -> Json {
        let moved = trap(|conn| unsafe {
            let (lib, display) = conn;
            let before = on_screen(conn, deck)?;
            // A request to the window manager: it may place the window a little differently (its frame).
            (lib.XMoveWindow)(display, deck as c_ulong, before[0] + dx, before[1] + dy);
            Some(before)
        });
        match moved {
            Some((before, error)) => json!({ "call": "XMoveWindow", "ok": before.is_some() && error == 0, "before": before, "x_error": error }),
            None => json!({ "ok": false, "error": "no X connection" }),
        }
    }

    fn focus_on(window: usize) -> Json {
        match trap(|(lib, display)| unsafe { (lib.XSetInputFocus)(display, window as c_ulong, RevertToParent, CurrentTime) }) {
            Some((_, error)) => json!({ "call": "XSetInputFocus", "window": hex(window), "ok": error == 0, "x_error": error }),
            None => json!({ "ok": false, "error": "no X connection" }),
        }
    }

    /// `None` (`transient`): the window manager manages the tab, so Chromium asks it (`Window::activate`,
    /// `_NET_ACTIVE_WINDOW`), as plan B would. `reparent`: the window manager does not know the tab.
    pub fn keys_to_tab(mode: &str, tab: usize) -> Option<Json> {
        if mode == "transient" {
            return None;
        }
        Some(focus_on(tab))
    }

    /// The keyboard to the browser of the interface: the first child of the host.
    pub fn keys_to_deck(_mode: &str, deck: usize, tab: usize) -> Json {
        let target = trap(|conn| unsafe {
            let (host, _) = find_host(conn, deck);
            tree(conn, host).and_then(|(_, children)| children.into_iter().find(|c| *c != tab && attributes(conn, *c).is_some_and(|a| a.map_state == IsViewable)))
        })
        .and_then(|(found, _)| found)
        .unwrap_or(deck);
        focus_on(target)
    }
}
// ---- end os ----
