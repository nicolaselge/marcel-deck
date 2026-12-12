//! The built-in browser (macOS): real pages in the app's own Chromium, inside the app window.
//!
//! Each tab is a frameless Chromium window with the real Chrome toolbar, attached to the app
//! window and placed over the room the interface gives it (`desktop_browser_place`). The tab that
//! is not on show is taken off screen. The developer tools get an attached window of their own,
//! on one side of the page.
//!
//! The server reaches the pages through a socket in the data folder (file mode 600): it opens and
//! closes tabs and sends DevTools commands for Claude's browser tools. No debugging port is open.
//!
//! Everything that touches a tab runs on the main thread. Chromium calls the handlers below from
//! its own loop: they must not wait for the Tauri runtime (it would never answer), so the app
//! window is found once, from another thread, and the messages for the interface leave through a
//! queue.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::os::raw::c_int;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, AtomicU16, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};

use cef::*;
use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use serde_json::{json, Value as Json};
use tauri::{AppHandle, Manager};

/// Share of the room that the developer tools take.
const MAX_TABS: u8 = 8;
const ROLE_TAB: i32 = 1;
const ROLE_DEVTOOLS: i32 = 2;
/// The hidden chrome://extensions page that installs the theme of the organization.
const ROLE_THEME: i32 = 3;
/// The colors of Chromium that follow the accent of the organization: the seed of the profile button,
/// and the focus ring of the address field and of the list of suggestions.
const ACCENT_COLORS: [cef::sys::cef_color_id_t; 5] = [
    cef::sys::cef_color_id_t::CEF_ColorSysPrimary,
    cef::sys::cef_color_id_t::CEF_ColorSysStateFocusRing,
    cef::sys::cef_color_id_t::CEF_ColorFocusableBorderFocused,
    cef::sys::cef_color_id_t::CEF_ColorAccent,
    cef::sys::cef_color_id_t::CEF_ColorOmniboxResultsFocusIndicator,
];
/// The title that the theme page takes when its work is done.
const THEME_DONE: &str = "marcel-theme-done";

static HANDLE: OnceLock<AppHandle> = OnceLock::new();
/// The NSWindow of the app, as an address (0 until it is known).
static PARENT: AtomicUsize = AtomicUsize::new(0);
/// Port of the deck's own server: pages of the built-in browser must not reach it.
static DECK_PORT: AtomicU16 = AtomicU16::new(0);
static NEXT_MESSAGE: AtomicI32 = AtomicI32::new(1);
/// Each attached window has its own number: a window that Chromium destroys late must not take
/// away a newer window that has the same tab id.
static NEXT_WINDOW: AtomicUsize = AtomicUsize::new(1);
static TO_PAGE: OnceLock<Mutex<Sender<String>>> = OnceLock::new();
static SOCKET: OnceLock<PathBuf> = OnceLock::new();
/// The listener for the helper extension, bound before Chromium starts (its port is in the extension).
static BRIDGE: Mutex<Option<(TcpListener, String)>> = Mutex::new(None);
/// The data folder of the app: the themes of the browser are written there.
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// The NSWindow of a tab or of the developer tools, kept alive while the state holds it: Chromium frees
/// it when the window closes (on quit too), and a message to a freed window aborts the app.
#[derive(Clone, Default)]
struct Native(Option<objc2::rc::Retained<AnyObject>>);

impl Native {
    fn new(ns: *mut AnyObject) -> Self {
        Native(unsafe { objc2::rc::Retained::retain(ns) })
    }
    fn ptr(&self) -> *mut AnyObject {
        self.0.as_ref().map_or(std::ptr::null_mut(), |r| objc2::rc::Retained::as_ptr(r) as *mut AnyObject)
    }
}

struct Tab {
    id: String,
    serial: usize,
    window: Window,
    view: BrowserView,
    native: Native,
    /// Keeps the DevTools observer of the page alive.
    observer: Option<Registration>,
    url: String,
    title: String,
    loading: bool,
}

impl Tab {
    fn browser_id(&self) -> Option<c_int> {
        self.view.browser().map(|b| b.identifier())
    }
    fn public(&self) -> Json {
        json!({ "tab": self.id, "url": if self.url == "about:blank" { "" } else { self.url.as_str() }, "title": self.title, "loading": self.loading })
    }
}

struct Tools {
    window: Window,
    serial: usize,
    native: Native,
    /// The tab these developer tools inspect.
    tab: String,
}

#[derive(Default)]
struct State {
    tabs: Vec<Tab>,
    /// The tab on show, and its room in the app window (CSS pixels from the top left corner).
    shown: Option<String>,
    room: [f64; 4],
    /// The last tab that was on show: a page opened by an extension joins its tabs.
    last: String,
    tools: Option<Tools>,
    /// The tab that asked for the developer tools, until their window exists.
    tools_for: String,
    /// The room of the developer tools beside the page (CSS pixels), that the interface gives with the page's.
    tools_room: Option<[f64; 4]>,
    /// A tab that is not on show but must paint: the server takes a picture of it.
    peek: Option<String>,
    /// The theme of the browser: the folder of the one to install next, the one being installed,
    /// the hidden page that installs it, and the color of the bar around the toolbar (ARGB).
    theme_next: Option<PathBuf>,
    theme_loading: Option<PathBuf>,
    theme_page: Option<(Window, BrowserView)>,
    bar: u32,
    /// The accent of the organization (ARGB): the focus rings and the profile button take it.
    accent: u32,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
    /// DevTools commands that wait for their answer: message id -> (where to answer, id of the request).
    static WAITING: RefCell<HashMap<i32, (Sender<String>, Json)>> = RefCell::new(HashMap::new());
}

// ---------- Tab ids ----------

// The same form as the interface and the server: "<session>" or "org:<org>", then "~2" … "~8".
fn base_of(id: &str) -> &str {
    match id.rsplit_once('~') {
        Some((base, n)) if n.len() == 1 && matches!(n.as_bytes()[0], b'2'..=b'8') => base,
        _ => id,
    }
}

fn tab_id(base: &str, n: u8) -> String {
    if n > 1 { format!("{base}~{n}") } else { base.to_string() }
}

/// A tab id of `base` that no page uses.
fn free_id(base: &str) -> Option<String> {
    STATE.with(|s| {
        let state = s.borrow();
        (1..=MAX_TABS).map(|n| tab_id(base, n)).find(|id| !state.tabs.iter().any(|t| &t.id == id))
    })
}

fn tab_of_browser(browser: Option<&mut Browser>) -> Option<String> {
    let id = browser?.identifier();
    STATE.with(|s| s.borrow().tabs.iter().find(|t| t.browser_id() == Some(id)).map(|t| t.id.clone()))
}

// ---------- Messages for the interface ----------

/// Sends a `marcel:browser` event to the interface (web/browser.js). Never waits.
fn tell(detail: Json) {
    if let Some(tx) = TO_PAGE.get() {
        let _ = tx.lock().map(|tx| tx.send(detail.to_string()));
    }
}

fn tell_tabs() {
    let tabs: Vec<Json> = STATE.with(|s| s.borrow().tabs.iter().map(Tab::public).collect());
    tell(json!({ "type": "tabs", "tabs": tabs }));
}

/// Changes what is known of a page, then tells the interface.
fn touch(browser: Option<&mut Browser>, change: impl FnOnce(&mut Tab)) {
    let Some(id) = browser.map(|b| b.identifier()) else { return };
    let state = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let tab = state.tabs.iter_mut().find(|t| t.browser_id() == Some(id))?;
        change(tab);
        Some(tab.public())
    });
    if let Some(mut state) = state {
        state["type"] = "state".into();
        tell(state);
    }
}

// ---------- Addresses ----------

fn is_deck(url: &str) -> bool {
    let port = DECK_PORT.load(Ordering::Relaxed);
    let Ok(url) = tauri::Url::parse(url) else { return false };
    port != 0 && url.port_or_known_default() == Some(port) && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0"))
}

/// An address the app accepts to open by itself: the web, and the pages of extensions.
fn may_open(url: &str) -> bool {
    (url.starts_with("http://") || url.starts_with("https://") || url.starts_with("chrome-extension://") || url == "about:blank") && !is_deck(url)
}

// ---------- Chromium handlers ----------

wrap_life_span_handler! {
    struct PageLife {
        _unused: u8,
    }

    impl LifeSpanHandler {
        /// A link that asks for a new tab opens as a tab of the app.
        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: i32,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            _user_gesture: i32,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut i32>,
        ) -> i32 {
            let as_tab = target_disposition == WindowOpenDisposition::NEW_FOREGROUND_TAB || target_disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB;
            let url = target_url.map(|u| u.to_string()).unwrap_or_default();
            if !as_tab || url.is_empty() {
                return 0;
            }
            if !may_open(&url) {
                return 1;
            }
            let frame = browser.as_ref().and_then(|b| b.main_frame());
            match tab_of_browser(browser).and_then(|from| free_id(base_of(&from))) {
                Some(id) => {
                    open_tab(&id, &url);
                    tell(json!({ "type": "opened", "tab": id, "select": true }));
                }
                // Every tab is taken: the page loads in the tab of the link.
                None => {
                    if let Some(frame) = frame {
                        frame.load_url(Some(&CefString::from(url.as_str())));
                    }
                }
            }
            1
        }

        /// The page closed itself (`window.close()`): its tab goes away.
        fn on_before_close(&self, browser: Option<&mut Browser>) {
            if let Some(id) = tab_of_browser(browser) {
                close(&id);
            }
        }
    }
}

wrap_display_handler! {
    struct PageDisplay {
        _unused: u8,
    }

    impl DisplayHandler {
        fn on_address_change(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, url: Option<&CefString>) {
            if frame.map(|f| f.is_main() != 0).unwrap_or(false) {
                let url = url.map(|u| u.to_string()).unwrap_or_default();
                touch(browser, |tab| tab.url = url);
            }
        }

        fn on_title_change(&self, browser: Option<&mut Browser>, title: Option<&CefString>) {
            let title = title.map(|t| t.to_string()).unwrap_or_default();
            if is_theme_page(browser.as_deref()) {
                if title == THEME_DONE {
                    theme_done();
                }
                return;
            }
            touch(browser, |tab| tab.title = title);
        }
    }
}

wrap_load_handler! {
    struct PageLoad {
        _unused: u8,
    }

    impl LoadHandler {
        fn on_loading_state_change(&self, browser: Option<&mut Browser>, is_loading: c_int, _can_go_back: c_int, _can_go_forward: c_int) {
            if is_theme_page(browser.as_deref()) {
                if is_loading == 0 {
                    if let Some(frame) = browser.and_then(|b| b.main_frame()) {
                        theme_install(&frame);
                    }
                }
                return;
            }
            touch(browser, |tab| tab.loading = is_loading != 0);
        }
    }
}

wrap_resource_request_handler! {
    struct Refuse {
        _unused: u8,
    }

    impl ResourceRequestHandler {
        fn on_before_resource_load(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>, _callback: Option<&mut Callback>) -> ReturnValue {
            ReturnValue::CANCEL
        }
    }
}

wrap_request_handler! {
    struct PageRequests {
        _unused: u8,
    }

    impl RequestHandler {
        /// The deck serves its own API on this machine: a page, or Claude, must not reach it through the browser.
        fn resource_request_handler(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            _is_navigation: c_int,
            _is_download: c_int,
            _request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut c_int>,
        ) -> Option<ResourceRequestHandler> {
            let url = request.map(|r| CefString::from(&r.url()).to_string())?;
            is_deck(&url).then(|| Refuse::new(0))
        }
    }
}

wrap_dialog_handler! {
    struct PageDialogs {
        _unused: u8,
    }

    impl DialogHandler {
        /// The theme page asks for the folder of the theme: the app gives it. Other pages get the
        /// dialog of the system.
        fn on_file_dialog(
            &self,
            browser: Option<&mut Browser>,
            _mode: FileDialogMode,
            _title: Option<&CefString>,
            _default_file_path: Option<&CefString>,
            _accept_filters: Option<&mut CefStringList>,
            _accept_extensions: Option<&mut CefStringList>,
            _accept_descriptions: Option<&mut CefStringList>,
            callback: Option<&mut FileDialogCallback>,
        ) -> c_int {
            if !is_theme_page(browser.as_deref()) {
                return 0;
            }
            let folder = STATE.with(|s| s.borrow().theme_loading.clone());
            let Some(callback) = callback else { return 0 };
            let mut list = CefStringList::default();
            if let Some(folder) = folder {
                list.append(&folder.to_string_lossy());
            }
            callback.cont(Some(&mut list));
            1
        }
    }
}

wrap_client! {
    struct PageClient {
        _unused: u8,
    }

    impl Client {
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(PageLife::new(0))
        }
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(PageDisplay::new(0))
        }
        fn load_handler(&self) -> Option<LoadHandler> {
            Some(PageLoad::new(0))
        }
        fn request_handler(&self) -> Option<RequestHandler> {
            Some(PageRequests::new(0))
        }
        fn dialog_handler(&self) -> Option<DialogHandler> {
            Some(PageDialogs::new(0))
        }
    }
}

wrap_dev_tools_message_observer! {
    struct Answers {
        _unused: u8,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(&self, _browser: Option<&mut Browser>, message_id: c_int, success: c_int, result: Option<&[u8]>) {
            let Some((out, id)) = WAITING.with(|w| w.borrow_mut().remove(&message_id)) else { return };
            let body: Json = result.and_then(|b| serde_json::from_slice(b).ok()).unwrap_or(Json::Null);
            let answer = if success != 0 {
                json!({ "id": id, "ok": true, "result": body })
            } else {
                json!({ "id": id, "ok": false, "error": body["message"].as_str().unwrap_or("The page refused the command.") })
            };
            let _ = out.send(answer.to_string());
        }
    }
}

wrap_browser_view_delegate! {
    struct PageView {
        toolbar: bool,
    }

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn chrome_toolbar_type(&self, _browser_view: Option<&mut BrowserView>) -> ChromeToolbarType {
            if self.toolbar { ChromeToolbarType::NORMAL } else { ChromeToolbarType::NONE }
        }

        fn browser_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }

        fn delegate_for_popup_browser_view(
            &self,
            _browser_view: Option<&mut BrowserView>,
            _settings: Option<&BrowserSettings>,
            _client: Option<&mut Client>,
            is_devtools: i32,
        ) -> Option<BrowserViewDelegate> {
            Some(PageView::new(is_devtools == 0))
        }

        /// A window that a page opens (a sign-in pop-up), or the developer tools.
        fn on_popup_browser_view_created(
            &self,
            browser_view: Option<&mut BrowserView>,
            popup_browser_view: Option<&mut BrowserView>,
            is_devtools: i32,
        ) -> i32 {
            let (role, id) = if is_devtools != 0 {
                (ROLE_DEVTOOLS, STATE.with(|s| s.borrow().tools_for.clone()))
            } else {
                let from = browser_view.and_then(|v| v.browser()).map(|b| b.identifier());
                let from = STATE.with(|s| s.borrow().tabs.iter().find(|t| from.is_some() && t.browser_id() == from).map(|t| t.id.clone()));
                // No tab left for it: Chromium shows the window by itself.
                let Some(id) = from.and_then(|from| free_id(base_of(&from))) else { return 0 };
                (ROLE_TAB, id)
            };
            let mut delegate = AttachedWindow::new(RefCell::new(popup_browser_view.cloned()), role, id.clone(), NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
            window_create_top_level(Some(&mut delegate));
            if role == ROLE_TAB {
                tell(json!({ "type": "opened", "tab": id, "select": true }));
            }
            1
        }
    }
}

wrap_window_delegate! {
    struct AttachedWindow {
        browser_view: RefCell<Option<BrowserView>>,
        role: i32,
        // The id of the tab, or of the tab that the developer tools inspect.
        tab: String,
        serial: usize,
    }

    impl ViewDelegate {
        /// Chromium resets the colors of the window and of its toolbar when a theme changes: they
        /// are painted again once every view of the window has its new theme.
        fn on_theme_changed(&self, _view: Option<&mut View>) {
            if self.role == ROLE_TAB {
                post_task(ThreadId::UI, Some(&mut RepaintBars::new()));
            }
        }
    }
    impl PanelDelegate {}

    impl WindowDelegate {
        /// A theme of the browser takes neither the focus rings nor the profile button: Chromium draws
        /// them from its own blue. CEF clears these colors before each call, so they are set every time.
        fn on_theme_colors_changed(&self, window: Option<&mut Window>, _chrome_theme: c_int) {
            let (Some(window), true) = (window, self.role == ROLE_TAB) else { return };
            let accent = STATE.with(|s| s.borrow().accent);
            if accent == 0 {
                return;
            }
            for id in ACCENT_COLORS {
                window.set_theme_color(id as c_int, accent);
            }
        }

        fn on_window_created(&self, window: Option<&mut Window>) {
            let browser_view = self.browser_view.borrow();
            let (Some(window), Some(browser_view)) = (window, browser_view.as_ref()) else { return };
            // The page (and the toolbar of a tab) fills its window: without a layout the view has no size.
            let mut view = View::from(browser_view);
            let settings = BoxLayoutSettings { horizontal: 0, cross_axis_alignment: AxisAlignment::STRETCH, ..Default::default() };
            let layout = window.set_to_box_layout(Some(&settings));
            window.add_child_view(Some(&mut view));
            if let Some(layout) = &layout {
                layout.set_flex_for_view(Some(&mut view), 1);
            }
            if self.role == ROLE_TAB {
                if let Some(toolbar) = browser_view.chrome_toolbar().as_mut() {
                    window.add_child_view_at(Some(toolbar), 0);
                    toolbar.set_visible(1);
                }
                paint_bar(window, browser_view, STATE.with(|s| s.borrow().bar));
            }
            view.set_visible(1);
            window.layout();
            // The theme page works out of sight: it is never shown.
            if self.role == ROLE_THEME {
                STATE.with(|s| s.borrow_mut().theme_page = Some((window.clone(), browser_view.clone())));
                return;
            }
            // The window is shown once so that Chromium paints the page, but nobody sees it before
            // `arrange` puts it in its place: a tab that Claude opens stays out of sight.
            let native = || -> *mut AnyObject { unsafe { msg_send![window.window_handle() as *mut AnyObject, window] } };
            let mut ns = native();
            if !ns.is_null() {
                let _: () = unsafe { msg_send![ns, setAlphaValue: 0.0f64] };
            }
            window.show();
            if ns.is_null() {
                ns = native();
            }
            STATE.with(|s| {
                let mut state = s.borrow_mut();
                if self.role == ROLE_TAB {
                    state.tabs.push(Tab { id: self.tab.clone(), serial: self.serial, window: window.clone(), view: browser_view.clone(), native: Native::new(ns), observer: None, url: String::new(), title: String::new(), loading: true });
                } else {
                    // Other developer tools (opened from the page itself) give their place to these ones.
                    if let Some(old) = state.tools.replace(Tools { window: window.clone(), serial: self.serial, native: Native::new(ns), tab: self.tab.clone() }) {
                        let _: () = unsafe { msg_send![old.native.ptr(), orderOut: std::ptr::null_mut::<AnyObject>()] };
                        old.window.close();
                    }
                }
            });
            if self.role == ROLE_DEVTOOLS {
                tell(json!({ "type": "devtools", "tab": self.tab, "open": true }));
            }
            arrange();
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            if self.role == ROLE_THEME {
                STATE.with(|s| s.borrow_mut().theme_page = None);
                theme_next();
                return;
            }
            if self.role == ROLE_DEVTOOLS {
                let mine = STATE.with(|s| {
                    let mut state = s.borrow_mut();
                    let mine = state.tools.as_ref().is_some_and(|t| t.serial == self.serial);
                    if mine {
                        state.tools = None;
                    }
                    mine
                });
                if mine {
                    tell(json!({ "type": "devtools", "tab": self.tab, "open": false }));
                    arrange();
                }
            } else {
                // Closed by Chromium itself: the tab leaves the list. `close` already took it out otherwise.
                let gone = STATE.with(|s| {
                    let mut state = s.borrow_mut();
                    let before = state.tabs.len();
                    state.tabs.retain(|t| t.serial != self.serial);
                    before != state.tabs.len()
                });
                if gone {
                    tell(json!({ "type": "closed", "tab": self.tab }));
                }
            }
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_resize(&self, _window: Option<&mut Window>) -> i32 { 0 }
        fn can_close(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn initial_bounds(&self, _window: Option<&mut Window>) -> Rect { Rect { x: 0, y: 0, width: 1100, height: 760 } }
        fn window_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
    }
}

// ---------- Placing the windows ----------

/// `rect`: where the window goes, and whether the user sees it there (a window that only paints for
/// a picture is transparent and takes no click).
unsafe fn set_on_screen(parent: *mut AnyObject, native: *mut AnyObject, rect: Option<(NSRect, bool)>) {
    if native.is_null() {
        return;
    }
    unsafe {
        match rect {
            Some((rect, seen)) => {
                let _: () = msg_send![native, setFrame: rect, display: true];
                let _: () = msg_send![native, setAlphaValue: if seen { 1.0f64 } else { 0.0f64 }];
                let _: () = msg_send![native, setIgnoresMouseEvents: !seen];
                // NSWindowAbove = 1
                let _: () = msg_send![parent, addChildWindow: native, ordered: 1isize];
            }
            None => {
                let _: () = msg_send![parent, removeChildWindow: native];
                let _: () = msg_send![native, orderOut: std::ptr::null_mut::<AnyObject>()];
            }
        }
    }
}

/// Puts the tab on show, and its developer tools, over their room; takes the other tabs off screen.
pub fn arrange() {
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    if parent.is_null() {
        return;
    }
    let plan: Vec<(Native, Option<(NSRect, bool)>)> = STATE.with(|s| {
        let state = s.borrow();
        let [x, y, w, h] = state.room;
        let shown = state.shown.as_deref().filter(|_| w >= 80.0 && h >= 80.0);
        // macOS: the origin of a window is its bottom left corner.
        let content: NSRect = unsafe {
            let frame: NSRect = msg_send![parent, frame];
            msg_send![parent, contentRectForFrameRect: frame]
        };
        let rect = |x: f64, y: f64, w: f64, h: f64| NSRect::new(NSPoint::new((content.origin.x + x).round(), (content.origin.y + content.size.height - y - h).round()), NSSize::new(w.round(), h.round()));
        let page = rect(x, y, w, h);
        let with_tools = state.tools.as_ref().is_some_and(|t| Some(t.tab.as_str()) == shown);
        let tools = state.tools_room.filter(|r| with_tools && r[2] >= 80.0 && r[3] >= 80.0).map(|[x, y, w, h]| rect(x, y, w, h));
        let place = |t: &Tab| {
            if Some(t.id.as_str()) == shown {
                Some((page, true))
            } else if Some(&t.id) == state.peek.as_ref() {
                // Its last room, or a plain one when no page was ever on show.
                Some((if w >= 80.0 && h >= 80.0 { page } else { NSRect::new(content.origin, NSSize::new(1100.0, 760.0)) }, false))
            } else {
                None
            }
        };
        // A window that Chromium has closed takes no message any more.
        let open = |w: &Window| w.is_closed() == 0;
        let mut plan: Vec<_> = state.tabs.iter().filter(|t| open(&t.window)).map(|t| (t.native.clone(), place(t))).collect();
        if let Some(t) = state.tools.as_ref().filter(|t| open(&t.window)) {
            plan.push((t.native.clone(), tools.map(|r| (r, true))));
        }
        plan
    });
    for (native, rect) in plan {
        unsafe { set_on_screen(parent, native.ptr(), rect) };
    }
}

// ---------- Tabs ----------

fn exists(id: &str) -> bool {
    STATE.with(|s| s.borrow().tabs.iter().any(|t| t.id == id))
}

fn open_tab(id: &str, url: &str) {
    let mut delegate = PageView::new(true);
    let mut client = PageClient::new(0);
    let view = browser_view_create(Some(&mut client), Some(&CefString::from(url)), Some(&BrowserSettings::default()), None, None, Some(&mut delegate));
    let mut window = AttachedWindow::new(RefCell::new(view), ROLE_TAB, id.to_string(), NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
    window_create_top_level(Some(&mut window));
}

fn close_tools() {
    if let Some((window, native)) = STATE.with(|s| s.borrow().tools.as_ref().map(|t| (t.window.clone(), t.native.clone()))) {
        let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
        if !parent.is_null() && window.is_closed() == 0 {
            unsafe { set_on_screen(parent, native.ptr(), None) };
        }
        window.close();
    }
}

fn close(id: &str) {
    let (tab, tools) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let tab = state.tabs.iter().position(|t| t.id == id).map(|i| state.tabs.remove(i));
        if state.shown.as_deref() == Some(id) {
            state.shown = None;
        }
        (tab, state.tools.as_ref().is_some_and(|t| t.tab == id))
    });
    let Some(tab) = tab else { return };
    if tools {
        close_tools();
    }
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    if !parent.is_null() && tab.window.is_closed() == 0 {
        unsafe { set_on_screen(parent, tab.native.ptr(), None) };
    }
    tab.window.close();
    tell(json!({ "type": "closed", "tab": id }));
    arrange();
}

/// Closes the tab `id` and its other tabs ("<id>~2" …): the session or the organization is gone.
fn close_all_of(base: &str) {
    let ids: Vec<String> = STATE.with(|s| s.borrow().tabs.iter().filter(|t| base_of(&t.id) == base).map(|t| t.id.clone()).collect());
    for id in ids {
        close(&id);
    }
}

/// Opens or closes the developer tools of the tab `tab`. Only one tab has them: opening them for
/// another tab closes the first ones. They show only beside their tab, in the room the interface gives.
fn devtools(open: bool, tab: &str) {
    let of = STATE.with(|s| s.borrow().tools.as_ref().map(|t| t.tab.clone()));
    if !open {
        if of.as_deref() == Some(tab) {
            close_tools();
        }
        STATE.with(|s| { let mut s = s.borrow_mut(); if s.tools_for == tab { s.tools_for.clear(); } });
        return;
    }
    if of.as_deref() == Some(tab) {
        return arrange();
    }
    if of.is_some() {
        close_tools();
    }
    let host = STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.tools_for = tab.to_string();
        state.tabs.iter().find(|t| t.id == tab).and_then(|t| t.view.browser()).and_then(|b| b.host())
    });
    // The interface asks again until the window exists (a page that just opened has no tools yet);
    // Chromium shows the same tools when a request is already on its way.
    if let Some(host) = host {
        host.show_dev_tools(None, None, None, None);
    }
}

// ---------- Commands of the interface (web/browser.js, through web/desktop.js) ----------

fn on_main(app: &AppHandle, work: impl FnOnce() + Send + 'static) {
    let _ = app.run_on_main_thread(work);
}

/// Shows the tab `tab` over `room` ([x, y, width, height] in CSS pixels), and its developer tools
/// over `tools` when they are open. Without a tab or a room, no page is on show. `url` opens the tab
/// when it has no page yet.
#[tauri::command]
pub fn desktop_browser_place(app: AppHandle, tab: Option<String>, room: Option<[f64; 4]>, url: Option<String>, tools: Option<[f64; 4]>) {
    on_main(&app, move || {
        let shown = tab.filter(|_| room.is_some());
        let create = STATE.with(|s| {
            let mut state = s.borrow_mut();
            if let Some(room) = room {
                state.room = room;
            }
            state.tools_room = tools;
            if let Some(id) = &shown {
                state.last = id.clone();
            }
            state.shown = shown.clone();
            shown.clone().filter(|id| !state.tabs.iter().any(|t| &t.id == id))
        });
        match (create, url) {
            (Some(id), Some(url)) if may_open(&url) => open_tab(&id, &url),
            _ => arrange(),
        }
    });
}

#[tauri::command]
pub fn desktop_browser_close(app: AppHandle, tab: String) {
    on_main(&app, move || close(&tab));
}

/// Developer tools of the tab `tab`: `action` is "open" or "close".
#[tauri::command]
pub fn desktop_browser_devtools(app: AppHandle, action: String, tab: String) {
    if matches!(action.as_str(), "open" | "close") {
        on_main(&app, move || devtools(action == "open", &tab));
    }
}

/// The browser takes the theme of the organization on show. `colors` holds the colors of the deck
/// ("#rrggbb"): bg, deck, sunken, line, text, muted, accent. The app writes a Chrome theme with them,
/// in a folder of its own for each set of colors, and Chromium installs it: the toolbar, the address
/// field, the menus and the new tab page take the colors of the deck. The bar around the toolbar
/// takes the color of the deck at once.
#[tauri::command]
pub fn desktop_browser_theme(app: AppHandle, dark: bool, colors: HashMap<String, String>) {
    let rgb = |name: &str| -> Option<[u8; 3]> {
        let hex = colors.get(name)?.strip_prefix('#')?;
        let v = u32::from_str_radix(hex, 16).ok().filter(|_| hex.len() == 6)?;
        Some([(v >> 16) as u8, (v >> 8) as u8, v as u8])
    };
    let (Some(deck), Some(sunken), Some(text), Some(muted), Some(accent)) = (rgb("deck"), rgb("sunken"), rgb("text"), rgb("muted"), rgb("accent")) else { return };
    let bg = rgb("bg").unwrap_or(deck);
    // The address field once focused, and the list of suggestions under it: a raised surface of the deck.
    let raised = rgb("deck2").unwrap_or(deck);
    let line = rgb("line").unwrap_or(muted);
    let theme = json!({
        "manifest_version": 3,
        "name": "Marcel Deck",
        "version": "1.0",
        "description": "The colors of the organization on show in Marcel Deck.",
        "theme": {
            "colors": {
                "frame": deck, "frame_inactive": deck, "frame_incognito": deck, "frame_incognito_inactive": deck,
                "toolbar": sunken, "toolbar_text": text, "toolbar_button_icon": muted,
                "omnibox_background": raised, "omnibox_text": text,
                "tab_text": text, "tab_background_text": muted, "bookmark_text": text,
                "ntp_background": bg, "ntp_text": text, "ntp_link": accent, "ntp_header": deck,
                "button_background": line,
            },
            "properties": { "ntp_background_alignment": "bottom" },
        },
    });
    let argb = |c: [u8; 3]| 0xFF00_0000 | (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32;
    let (bar, accent) = (argb(deck), argb(accent));
    on_main(&app, move || set_theme(dark, theme, bar, accent));
}

fn set_theme(dark: bool, theme: Json, bar: u32, accent: u32) {
    // The bar around the toolbar is the window of the tab: it changes at once.
    let windows: Vec<Window> = STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.bar = bar;
        state.accent = accent;
        state.tabs.iter().map(|t| t.window.clone()).collect()
    });
    repaint_bars();
    // The accent reaches the windows on show through on_theme_colors_changed.
    for window in &windows {
        window.theme_changed();
    }
    if let Some(context) = request_context_get_global_context() {
        context.set_chrome_color_scheme(if dark { ColorVariant::DARK } else { ColorVariant::LIGHT }, 0);
    }
    // A folder per set of colors: Chromium installs a theme it does not know yet, then removes the old one.
    let Some(root) = DATA_DIR.get().map(|d| d.join("browser-theme")) else { return };
    let body = serde_json::to_string_pretty(&theme).unwrap_or_default();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&body, &mut hasher);
    let folder = root.join(format!("{:016x}", std::hash::Hasher::finish(&hasher)));
    if std::fs::read_to_string(root.join("current")).ok().as_deref() == Some(&*folder.to_string_lossy()) {
        return;
    }
    if std::fs::create_dir_all(&folder).and_then(|_| std::fs::write(folder.join("manifest.json"), body)).is_err() {
        return;
    }
    STATE.with(|s| s.borrow_mut().theme_next = Some(folder));
    theme_next();
}

wrap_task! {
    struct RepaintBars;

    impl Task {
        fn execute(&self) {
            repaint_bars();
        }
    }
}

fn repaint_bars() {
    let (bar, windows): (u32, Vec<(Window, BrowserView)>) = STATE.with(|s| {
        let state = s.borrow();
        (state.bar, state.tabs.iter().map(|t| (t.window.clone(), t.view.clone())).collect())
    });
    for (window, view) in &windows {
        paint_bar(window, view, bar);
    }
}

/// Paints the bar around the toolbar of a tab.
fn paint_bar(window: &Window, view: &BrowserView, bar: u32) {
    if bar == 0 {
        return;
    }
    window.set_background_color(bar);
    if let Some(toolbar) = view.chrome_toolbar() {
        toolbar.set_background_color(bar);
    }
}

fn is_theme_page(browser: Option<&Browser>) -> bool {
    let Some(id) = browser.map(|b| b.identifier()) else { return false };
    STATE.with(|s| s.borrow().theme_page.as_ref().and_then(|(_, v)| v.browser()).is_some_and(|b| b.identifier() == id))
}

/// Installs the next theme, unless one is being installed: its page opens out of sight.
fn theme_next() {
    let next = STATE.with(|s| {
        let mut state = s.borrow_mut();
        if state.theme_page.is_some() || state.theme_loading.is_some() {
            return None;
        }
        let next = state.theme_next.take()?;
        state.theme_loading = Some(next.clone());
        Some(next)
    });
    if next.is_none() {
        return;
    }
    let mut delegate = PageView::new(false);
    let mut client = PageClient::new(0);
    let view = browser_view_create(Some(&mut client), Some(&CefString::from("chrome://extensions")), Some(&BrowserSettings::default()), None, None, Some(&mut delegate));
    let mut window = AttachedWindow::new(RefCell::new(view), ROLE_THEME, String::new(), NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
    window_create_top_level(Some(&mut window));
}

/// The extensions page is ready: it installs the theme (the folder comes from `PageDialogs`).
fn theme_install(frame: &Frame) {
    let code = format!(
        "(async () => {{ const d = chrome.developerPrivate; \
           try {{ await d.updateProfileConfiguration({{ inDeveloperMode: true }}); await d.loadUnpacked({{ failQuietly: true }}); }} catch (e) {{}} \
           document.title = '{THEME_DONE}'; }})();"
    );
    frame.execute_java_script(Some(&CefString::from(code.as_str())), Some(&CefString::from("chrome://extensions/")), 0);
}

/// The theme is installed: the page closes, the old folders go, and the next theme (if the colors
/// changed meanwhile) comes.
fn theme_done() {
    let (page, folder) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        (state.theme_page.as_ref().map(|(w, _)| w.clone()), state.theme_loading.take())
    });
    if let (Some(folder), Some(root)) = (folder, DATA_DIR.get().map(|d| d.join("browser-theme"))) {
        let _ = std::fs::write(root.join("current"), folder.to_string_lossy().as_bytes());
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() && path != folder {
                    let _ = std::fs::remove_dir_all(path);
                }
            }
        }
    }
    match page {
        Some(window) => window.close(),
        None => theme_next(),
    }
}

/// Asks for the list of the pages: it comes as a `marcel:browser` event of type "tabs".
#[tauri::command]
pub fn desktop_browser_tabs(app: AppHandle) {
    on_main(&app, tell_tabs);
}

// ---------- The socket of the server ----------

/// One request of the server, on the main thread. The answer leaves through `out`, as one line.
fn serve(request: Json, out: Sender<String>) {
    let id = request["id"].clone();
    let tab = request["tab"].as_str().unwrap_or_default().to_string();
    let answer = |mut body: Json| {
        body["id"] = id.clone();
        let _ = out.send(body.to_string());
    };
    match request["op"].as_str() {
        Some("list") => {
            let tabs: Vec<Json> = STATE.with(|s| s.borrow().tabs.iter().map(Tab::public).collect());
            answer(json!({ "ok": true, "tabs": tabs }));
        }
        Some("open") => {
            if tab.is_empty() {
                return answer(json!({ "ok": false, "error": "no tab" }));
            }
            if !exists(&tab) {
                let url = request["url"].as_str().filter(|u| may_open(u)).unwrap_or("about:blank").to_string();
                open_tab(&tab, &url);
                tell(json!({ "type": "opened", "tab": tab, "select": false }));
            }
            answer(json!({ "ok": true }));
        }
        Some("close") => {
            if request["all"].as_bool().unwrap_or(false) {
                close_all_of(&tab);
            } else {
                close(&tab);
            }
            answer(json!({ "ok": true }));
        }
        // The page paints while the server takes a picture of it, even when it is not on show.
        Some("peek") => {
            STATE.with(|s| s.borrow_mut().peek = request["on"].as_bool().unwrap_or(false).then(|| tab.clone()));
            arrange();
            answer(json!({ "ok": true }));
        }
        Some("cdp") => {
            let host = STATE.with(|s| {
                let mut state = s.borrow_mut();
                let t = state.tabs.iter_mut().find(|t| t.id == tab)?;
                let host = t.view.browser()?.host()?;
                if t.observer.is_none() {
                    let mut observer = Answers::new(0);
                    t.observer = host.add_dev_tools_message_observer(Some(&mut observer));
                }
                Some(host)
            });
            let Some(host) = host else { return answer(json!({ "ok": false, "error": "no page" })) };
            let message = NEXT_MESSAGE.fetch_add(1, Ordering::Relaxed);
            let body = json!({ "id": message, "method": request["method"], "params": if request["params"].is_object() { request["params"].clone() } else { json!({}) } }).to_string();
            WAITING.with(|w| w.borrow_mut().insert(message, (out.clone(), id.clone())));
            if host.send_dev_tools_message(Some(body.as_bytes())) == 0 {
                WAITING.with(|w| w.borrow_mut().remove(&message));
                answer(json!({ "ok": false, "error": "The page did not take the command." }));
            }
        }
        _ => answer(json!({ "ok": false, "error": "unknown request" })),
    }
}

fn start_socket(handle: &AppHandle, path: &Path) -> std::io::Result<()> {
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    let handle = handle.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let Ok(mut writer) = stream.try_clone() else { continue };
            let (tx, rx) = channel::<String>();
            std::thread::spawn(move || {
                for line in rx {
                    if writeln!(writer, "{line}").is_err() {
                        break;
                    }
                }
            });
            let handle = handle.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    let Ok(request) = serde_json::from_str::<Json>(&line) else { continue };
                    let tx = tx.clone();
                    let _ = handle.run_on_main_thread(move || serve(request, tx));
                }
            });
        }
    });
    Ok(())
}

// ---------- Pages that Chromium opens in a window of its own ----------

/// Binds the port of the helper extension and writes the extension (its port and a secret are in
/// its script). Called before Chromium starts. Returns the folder to load as an extension.
pub fn prepare_bridge(data_dir: &Path) -> Option<PathBuf> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let port = listener.local_addr().ok()?.port();
    let mut secret = [0u8; 16];
    std::fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut secret)).ok()?;
    let secret: String = secret.iter().map(|b| format!("{b:02x}")).collect();
    let dir = data_dir.join("browser-bridge");
    std::fs::create_dir_all(&dir).ok()?;
    let manifest = json!({
        "manifest_version": 3, "name": "Marcel Deck", "version": "1.0.0",
        "description": "Opens the pages that ask for a window of their own as tabs of Marcel Deck.",
        "permissions": ["tabs"], "host_permissions": ["http://127.0.0.1/*"], "background": { "service_worker": "bridge.js" }
    });
    let script = format!(
        r#"// Written by Marcel Deck at each start. A page that Chromium opens in a window of its own is
// closed there and handed to the app, which opens it as a tab.
chrome.tabs.onCreated.addListener(async tab => {{
  try {{
    const win = await chrome.windows.get(tab.windowId);
    if (win.type !== 'normal') return;
    let url = tab.pendingUrl || tab.url || '';
    if (!url) {{ await new Promise(r => setTimeout(r, 150)); const t = await chrome.tabs.get(tab.id); url = t.pendingUrl || t.url || ''; }}
    await chrome.tabs.remove(tab.id);
    if (/^(https?|chrome-extension):/.test(url)) fetch('http://127.0.0.1:{port}/open/{secret}?u=' + encodeURIComponent(url), {{ mode: 'no-cors' }});
  }} catch (e) {{ console.warn('Marcel Deck', e); }}
}});
"#
    );
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).ok()?;
    std::fs::write(dir.join("bridge.js"), script).ok()?;
    *BRIDGE.lock().unwrap() = Some((listener, secret));
    Some(dir)
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let (mut out, mut i) = (Vec::with_capacity(bytes.len()), 0);
    while i < bytes.len() {
        let hex = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
        match (bytes[i], hex) {
            (b'%', Some(byte)) => {
                out.push(byte);
                i += 3;
            }
            (byte, _) => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn start_bridge(handle: &AppHandle) {
    let Some((listener, secret)) = BRIDGE.lock().unwrap().take() else { return };
    let handle = handle.clone();
    let prefix = format!("/open/{secret}?u=");
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut line = String::new();
            let _ = BufReader::new(&stream).read_line(&mut line);
            let _ = (&stream).write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
            let Some(encoded) = line.split_whitespace().nth(1).and_then(|path| path.strip_prefix(prefix.as_str())) else { continue };
            let url = percent_decode(encoded);
            if !may_open(&url) || url == "about:blank" {
                continue;
            }
            let _ = handle.run_on_main_thread(move || {
                // The page joins the tabs of the browser that was last on show.
                let base = STATE.with(|s| base_of(&s.borrow().last).to_string());
                if base.is_empty() {
                    return;
                }
                if let Some(id) = free_id(&base) {
                    open_tab(&id, &url);
                    tell(json!({ "type": "opened", "tab": id, "select": true }));
                }
            });
        }
    });
}

// ---------- Start ----------

/// The folders of unpacked extensions that the user put in `<data>/extensions`.
pub fn user_extensions(data_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(data_dir.join("extensions")) else { return Vec::new() };
    entries.flatten().map(|e| e.path()).filter(|p| p.join("manifest.json").is_file()).collect()
}

pub fn set_deck_port(port: u16) {
    DECK_PORT.store(port, Ordering::Relaxed);
}

/// The socket the server uses for the built-in browser, when it started.
pub fn socket() -> Option<&'static Path> {
    SOCKET.get().map(PathBuf::as_path)
}

pub fn setup(handle: &AppHandle, data_dir: &Path, log: impl Fn(&str)) {
    let _ = HANDLE.set(handle.clone());
    let _ = DATA_DIR.set(data_dir.to_path_buf());
    // Events for the interface leave from a thread of their own (see the top of this file).
    let (tx, rx) = channel::<String>();
    let _ = TO_PAGE.set(Mutex::new(tx));
    let (page, finder) = (handle.clone(), handle.clone());
    std::thread::spawn(move || {
        for detail in rx {
            if let Some(w) = page.get_webview_window(crate::WINDOW) {
                let _ = w.eval(&format!("window.dispatchEvent(new CustomEvent('marcel:browser', {{ detail: {detail} }}))"));
            }
        }
    });
    std::thread::spawn(move || {
        if let Some(ns) = finder.get_webview_window(crate::WINDOW).and_then(|w| w.ns_window().ok()) {
            // Kept for the life of the app: the tabs are placed against it until the very end, on quit too.
            std::mem::forget(unsafe { objc2::rc::Retained::retain(ns as *mut AnyObject) });
            PARENT.store(ns as usize, Ordering::Relaxed);
        }
    });
    let path = data_dir.join("browser.sock");
    match start_socket(handle, &path) {
        Ok(()) => {
            let _ = SOCKET.set(path);
        }
        Err(e) => log(&format!("built-in browser: no socket for the server ({e}); Claude's browser tools are off")),
    }
    start_bridge(handle);
}
