//! The built-in browser (macOS): real pages in the app's own Chromium, inside the app window.
//!
//! Each tab is a frameless Chromium window with the real Chrome toolbar, attached to the app
//! window and placed over the room the interface gives it (`desktop_browser_place`). The tab that
//! is not on show is taken off screen. The developer tools get an attached window of their own,
//! on one side of the page.
//!
//! Each organization has a Chromium profile of its own (`<chromium>/Org-<org>`): its sign-ins,
//! cookies, history, passwords and extensions stay with it. The tabs of a session use the profile
//! of the organization of the session. The menus of Chrome open their pages as tabs of the app, and
//! the parts of Chrome that only work in Google Chrome (profiles, sync) are hidden.
//!
//! The server reaches the pages through a socket in the data folder (file mode 600): it opens and
//! closes tabs and sends DevTools commands for Claude's browser tools. No debugging port is open.
//!
//! Everything that touches a tab runs on the main thread. Chromium calls the handlers below from
//! its own loop: they must not wait for the Tauri runtime (it would never answer), so the app
//! window is found once, from another thread, and the messages for the interface leave through a
//! queue.

use std::cell::RefCell;
use std::ffi::CStr;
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
/// The folder of the Chromium profiles (the root cache path of the app).
static PROFILES: OnceLock<PathBuf> = OnceLock::new();
/// The port of the helper extension: its requests get the organization of their profile.
static BRIDGE_PORT: AtomicU16 = AtomicU16::new(0);
/// The header that tells the bridge which organization's profile a request comes from.
const ORG_HEADER: &str = "X-Marcel-Org";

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
    /// The organization of each session that has tabs ("org:<org>" carries its own).
    orgs: HashMap<String, String>,
    /// The Chromium profile of each organization that was opened.
    profiles: HashMap<String, Profile>,
    /// The theme of each organization: its folder, and whether it is dark.
    themes: HashMap<String, (PathBuf, bool)>,
    /// The themes to install (organization, folder), the one being installed, the hidden page that
    /// installs it, and the color of the bar around the toolbar (ARGB).
    theme_queue: Vec<(String, PathBuf)>,
    theme_loading: Option<(String, PathBuf)>,
    theme_page: Option<(Window, BrowserView)>,
    bar: u32,
    /// The accent of the organization (ARGB): the focus rings and the profile button take it.
    accent: u32,
}

/// Work for the profile of an organization, once it is ready.
type ProfileJob = Box<dyn FnOnce(&mut RequestContext)>;

/// The profile of an organization: its context once Chromium has it ready, and the work that waits for it.
#[derive(Default)]
struct Profile {
    context: Option<RequestContext>,
    waiting: Vec<ProfileJob>,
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

/// The pages of Chrome that its menus open: the app opens them as tabs, for the user only (Claude
/// and the extensions keep to `may_open`).
fn is_chrome_page(url: &str) -> bool {
    const PAGES: [&str; 6] = ["extensions", "settings", "history", "downloads", "bookmarks", "password-manager"];
    let Some(rest) = url.strip_prefix("chrome://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    PAGES.contains(&host)
}

/// An address the user may open in a tab.
fn may_show(url: &str) -> bool {
    may_open(url) || is_chrome_page(url)
}

// ---------- Profiles: one for each organization ----------

fn valid_org(org: &str) -> bool {
    !org.is_empty() && org.len() <= 64 && org.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The organization of the tabs `base`: "org:<org>", or the organization of the session.
fn org_of(base: &str) -> Option<String> {
    match base.strip_prefix("org:") {
        Some(org) => valid_org(org).then(|| org.to_string()),
        None => STATE.with(|s| s.borrow().orgs.get(base).cloned()),
    }
}

/// Remembers the organization of a session, from the interface or the server.
fn note_org(base: &str, org: Option<&str>) {
    if let Some(org) = org.filter(|o| valid_org(o) && !base.is_empty() && !base.starts_with("org:")) {
        STATE.with(|s| s.borrow_mut().orgs.insert(base.to_string(), org.to_string()));
    }
}

/// Runs `job` with the context of the profile of `org`, at once when it is ready, or once Chromium
/// has it ready (a new profile takes a moment: a page cannot open in it before).
fn with_profile(org: &str, job: impl FnOnce(&mut RequestContext) + 'static) {
    let mut job: Option<ProfileJob> = Some(Box::new(job));
    let (ready, create) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let create = !state.profiles.contains_key(org);
        let profile = state.profiles.entry(org.to_string()).or_default();
        match &profile.context {
            Some(context) => (Some(context.clone()), false),
            None => {
                profile.waiting.extend(job.take());
                (None, create)
            }
        }
    });
    if let (Some(mut context), Some(job)) = (ready, job) {
        return job(&mut context);
    }
    if !create {
        return;
    }
    let Some(root) = PROFILES.get() else { return profile_failed(org) };
    // A direct child of the root: Chromium makes any other path a profile that forgets everything.
    let path = root.join(format!("Org-{org}"));
    let settings = RequestContextSettings { cache_path: CefString::from(path.to_string_lossy().as_ref()), ..Default::default() };
    let mut handler = OrgProfile::new(org.to_string());
    if request_context_create_context(Some(&settings), Some(&mut handler)).is_none() {
        profile_failed(org);
    }
}

/// Chromium did not make the profile: the work that waited for it is dropped (a later request
/// tries again), and the theme being installed in it gives its place to the next one.
fn profile_failed(org: &str) {
    let theme = STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.profiles.remove(org);
        let theme = state.theme_loading.as_ref().is_some_and(|(o, _)| o == org) && state.theme_page.is_none();
        if theme {
            state.theme_loading = None;
        }
        theme
    });
    if theme {
        theme_next();
    }
}

/// The profile of `org` is ready: its theme, then the pages that waited for it.
fn profile_ready(org: &str, context: RequestContext) {
    let (jobs, theme) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let profile = state.profiles.entry(org.to_string()).or_default();
        profile.context = Some(context.clone());
        let jobs = std::mem::take(&mut profile.waiting);
        (jobs, state.themes.get(org).cloned())
    });
    if let Some((folder, dark)) = theme {
        apply_theme(org, &context, folder, dark);
    }
    let mut context = context;
    for job in jobs {
        job(&mut context);
    }
}

wrap_request_context_handler! {
    struct OrgProfile {
        org: String,
    }

    impl RequestContextHandler {
        fn on_request_context_initialized(&self, request_context: Option<&mut RequestContext>) {
            if let Some(context) = request_context.map(|c| c.clone()) {
                profile_ready(&self.org, context);
            }
        }

        /// The helper extension of this profile hands a page over: the app learns its organization.
        /// Called on the IO thread (the state of the tabs is not there).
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
            let port = BRIDGE_PORT.load(Ordering::Relaxed);
            let url = request.map(|r| CefString::from(&r.url()).to_string())?;
            (port != 0 && url.starts_with(&format!("http://127.0.0.1:{port}/open/"))).then(|| NameOrg::new(self.org.clone()))
        }
    }
}

wrap_resource_request_handler! {
    struct NameOrg {
        org: String,
    }

    impl ResourceRequestHandler {
        fn on_before_resource_load(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, request: Option<&mut Request>, _callback: Option<&mut Callback>) -> ReturnValue {
            if let Some(request) = request {
                request.set_header_by_name(Some(&CefString::from(ORG_HEADER)), Some(&CefString::from(self.org.as_str())), 1);
            }
            ReturnValue::CONTINUE
        }
    }
}

/// The file of the profile folders to delete at the next start: Chromium keeps the files of an
/// open profile in use until it quits.
pub const TRASH: &str = "marcel-trash";

/// Deletes the profiles (and their themes) of the organizations that are not in `keep`: they were
/// deleted. A profile that is not open goes at once; an open one loses its tabs and goes at the next start.
fn keep_profiles(keep: &[String]) {
    let Some(root) = PROFILES.get() else { return };
    let mut later = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root) {
        for path in entries.flatten().map(|e| e.path()) {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let Some(org) = name.strip_prefix("Org-").filter(|o| valid_org(o) && path.is_dir()) else { continue };
            if keep.iter().any(|k| k == org) {
                continue;
            }
            if forget_profile(org) {
                later.push(name.clone());
            } else {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }
    if !later.is_empty() {
        let old = std::fs::read_to_string(root.join(TRASH)).unwrap_or_default();
        let mut lines: Vec<&str> = old.lines().filter(|l| !l.is_empty()).collect();
        lines.extend(later.iter().map(String::as_str).filter(|n| !old.lines().any(|l| l == *n)));
        let _ = std::fs::write(root.join(TRASH), lines.join("\n") + "\n");
    }
    if let Some(themes) = DATA_DIR.get().map(|d| d.join("browser-theme")) {
        if let Ok(entries) = std::fs::read_dir(&themes) {
            for path in entries.flatten().map(|e| e.path()) {
                let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                if name.strip_prefix("org-").is_some_and(|org| !keep.iter().any(|k| k == org)) {
                    let _ = std::fs::remove_dir_all(&path);
                }
            }
        }
    }
}

/// Closes the tabs of `org` and lets its profile go. True when the profile was open.
fn forget_profile(org: &str) -> bool {
    let ids: Vec<String> = STATE.with(|s| s.borrow().tabs.iter().map(|t| t.id.clone()).collect());
    for id in ids.iter().filter(|id| org_of(base_of(id)).as_deref() == Some(org)) {
        close(id);
    }
    STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.orgs.retain(|_, o| o != org);
        state.themes.remove(org);
        state.theme_queue.retain(|(o, _)| o != org);
        state.profiles.remove(org).is_some()
    })
}

// ---------- The menus of Chrome ----------

/// What the app does with a command of Chrome: open a page as a tab, open an empty tab, or nothing.
#[derive(Clone, Copy, PartialEq)]
enum Act {
    Page(&'static str),
    NewTab,
    Block,
}

/// The commands the app takes over, by their id in this version of Chromium (they change between versions).
fn acts() -> &'static HashMap<c_int, Act> {
    static ACTS: OnceLock<HashMap<c_int, Act>> = OnceLock::new();
    ACTS.get_or_init(|| {
        let table: [(&CStr, Act); 34] = [
            // Chrome opens these in a window of its own: the app opens them as tabs.
            (c"IDC_NEW_TAB", Act::NewTab),
            (c"IDC_NEW_WINDOW", Act::NewTab),
            (c"IDC_SHOW_HISTORY", Act::Page("chrome://history/")),
            (c"IDC_SHOW_DOWNLOADS", Act::Page("chrome://downloads/")),
            (c"IDC_SHOW_BOOKMARK_MANAGER", Act::Page("chrome://bookmarks/")),
            (c"IDC_MANAGE_EXTENSIONS", Act::Page("chrome://extensions/")),
            (c"IDC_EXTENSIONS_SUBMENU_MANAGE_EXTENSIONS", Act::Page("chrome://extensions/")),
            (c"IDC_EXTENSIONS_SUBMENU_VISIT_CHROME_WEB_STORE", Act::Page("https://chromewebstore.google.com/")),
            (c"IDC_FIND_EXTENSIONS", Act::Page("https://chromewebstore.google.com/")),
            (c"IDC_OPTIONS", Act::Page("chrome://settings/")),
            (c"IDC_CLEAR_BROWSING_DATA", Act::Page("chrome://settings/clearBrowserData")),
            (c"IDC_IMPORT_SETTINGS", Act::Page("chrome://settings/importData")),
            (c"IDC_SHOW_PASSWORD_MANAGER", Act::Page("chrome://password-manager/passwords")),
            (c"IDC_VIEW_PASSWORDS", Act::Page("chrome://password-manager/passwords")),
            (c"IDC_PERFORMANCE", Act::Page("chrome://settings/performance")),
            (c"IDC_OPEN_SAFETY_HUB", Act::Page("chrome://settings/safetyCheck")),
            (c"IDC_ABOUT", Act::Page("chrome://settings/help")),
            (c"IDC_HELP_PAGE_VIA_MENU", Act::Page("https://support.google.com/chrome/")),
            // Chrome profiles, sign-in to Chrome and sync only work in Google Chrome; each
            // organization already has its own profile. Private and new windows have no place in the app.
            (c"IDC_PROFILE_MENU_IN_APP_MENU", Act::Block),
            (c"IDC_SHOW_AVATAR_MENU", Act::Block),
            (c"IDC_SHOW_SIGNIN", Act::Block),
            (c"IDC_TURN_ON_SYNC", Act::Block),
            (c"IDC_SHOW_SYNC_SETTINGS", Act::Block),
            (c"IDC_MANAGE_GOOGLE_ACCOUNT", Act::Block),
            (c"IDC_MANAGE_CHROME_PROFILES", Act::Block),
            (c"IDC_OPEN_GUEST_PROFILE", Act::Block),
            (c"IDC_ADD_NEW_PROFILE", Act::Block),
            (c"IDC_CLOSE_PROFILE", Act::Block),
            (c"IDC_NEW_INCOGNITO_WINDOW", Act::Block),
            (c"IDC_NEW_ISOLATED_WINDOW", Act::Block),
            (c"IDC_RESTORE_TAB", Act::Block),
            // The theme comes from the organization; quitting is the app's.
            (c"IDC_CUSTOMIZE_CHROME", Act::Block),
            (c"IDC_SET_BROWSER_AS_DEFAULT", Act::Block),
            (c"IDC_EXIT", Act::Block),
        ];
        table
            .into_iter()
            .filter_map(|(name, act)| {
                let id = unsafe { cef::sys::cef_id_for_command_id_name(name.as_ptr()) };
                (id >= 0).then_some((id, act))
            })
            .collect()
    })
}

wrap_command_handler! {
    struct PageCommands {
        _unused: u8,
    }

    // cef-rs answers 0 for a method it is not given (C++ answers true): each one is here, and
    // answers 1 for everything the app leaves to Chrome.
    impl CommandHandler {
        fn on_chrome_command(&self, browser: Option<&mut Browser>, command_id: c_int, _disposition: WindowOpenDisposition) -> c_int {
            let Some(act) = acts().get(&command_id).copied() else { return 0 };
            // The developer tools share this client: their commands stay theirs.
            let Some(from) = tab_of_browser(browser) else { return 0 };
            match act {
                Act::Page(url) => post_open(from, url.to_string(), true),
                Act::NewTab => post_open(from, "about:blank".to_string(), true),
                Act::Block => {}
            }
            1
        }
        fn is_chrome_app_menu_item_visible(&self, _browser: Option<&mut Browser>, command_id: c_int) -> c_int {
            (acts().get(&command_id) != Some(&Act::Block)) as c_int
        }
        fn is_chrome_app_menu_item_enabled(&self, _browser: Option<&mut Browser>, command_id: c_int) -> c_int {
            (acts().get(&command_id) != Some(&Act::Block)) as c_int
        }
        fn is_chrome_page_action_icon_visible(&self, _icon_type: ChromePageActionIconType) -> c_int {
            1
        }
        fn is_chrome_toolbar_button_visible(&self, button_type: ChromeToolbarButtonType) -> c_int {
            (button_type != ChromeToolbarButtonType::AVATAR) as c_int
        }
    }
}

wrap_task! {
    struct OpenFrom {
        from: String,
        url: String,
        select: bool,
    }

    impl Task {
        fn execute(&self) {
            open_from(&self.from, &self.url, self.select);
        }
    }
}

wrap_task! {
    struct LoadStart {
        view: BrowserView,
        url: String,
        tries: u32,
    }

    impl Task {
        fn execute(&self) {
            match self.view.browser().and_then(|b| b.main_frame()) {
                Some(frame) => frame.load_url(Some(&CefString::from(self.url.as_str()))),
                // Not there yet: again a little later, for at most 5 seconds.
                None if self.tries < 100 => {
                    post_delayed_task(ThreadId::UI, Some(&mut LoadStart::new(self.view.clone(), self.url.clone(), self.tries + 1)), 50);
                }
                None => {}
            }
        }
    }
}

/// Opens `url` as a tab next to the tab `from`, after the command of Chrome that asks for it.
fn post_open(from: String, url: String, select: bool) {
    post_task(ThreadId::UI, Some(&mut OpenFrom::new(from, url, select)));
}

/// Opens `url` in a new tab of the same session or organization as `from`; when every tab is
/// taken, in the tab `from` itself.
fn open_from(from: &str, url: &str, select: bool) {
    if let Some(id) = free_id(base_of(from)) {
        if open_tab(&id, url) {
            tell(json!({ "type": "opened", "tab": id, "select": select }));
        }
        return;
    }
    let frame = STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == from).and_then(|t| t.view.browser()).and_then(|b| b.main_frame()));
    if let Some(frame) = frame {
        frame.load_url(Some(&CefString::from(url)));
    }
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
            if !may_show(&url) {
                return 1;
            }
            if let Some(from) = tab_of_browser(browser) {
                open_from(&from, &url, target_disposition != WindowOpenDisposition::NEW_BACKGROUND_TAB);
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
                // Google refuses its sign-in in browsers built into apps: the interface says so.
                let mut browser = browser;
                if url.starts_with("https://accounts.google.com/v3/signin/rejected") {
                    if let Some(tab) = tab_of_browser(browser.as_deref_mut()) {
                        tell(json!({ "type": "google-refused", "tab": tab }));
                    }
                }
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
                // The page is blank until the extensions page loads in it.
                if is_loading == 0 {
                    if let Some(frame) = browser.and_then(|b| b.main_frame()).filter(|f| CefString::from(&f.url()).to_string().starts_with("chrome://extensions")) {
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

        /// A link opened with a modifier, or a page of Chrome, asks for a new tab: Chrome would open it
        /// in a window of its own. It opens as a tab of the app. Windows (sign-in pop-ups) stay as they are.
        fn on_open_urlfrom_tab(&self, browser: Option<&mut Browser>, _frame: Option<&mut Frame>, target_url: Option<&CefString>, target_disposition: WindowOpenDisposition, _user_gesture: c_int) -> c_int {
            let d = target_disposition;
            let as_tab = [WindowOpenDisposition::NEW_FOREGROUND_TAB, WindowOpenDisposition::NEW_BACKGROUND_TAB, WindowOpenDisposition::SINGLETON_TAB, WindowOpenDisposition::SWITCH_TO_TAB].contains(&d);
            let url = target_url.map(|u| u.to_string()).unwrap_or_default();
            if !as_tab || url.is_empty() {
                return 0;
            }
            let Some(from) = tab_of_browser(browser) else { return 0 };
            if may_show(&url) {
                post_open(from, url, d != WindowOpenDisposition::NEW_BACKGROUND_TAB);
            }
            1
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
            let folder = STATE.with(|s| s.borrow().theme_loading.as_ref().map(|(_, f)| f.clone()));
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
        fn command_handler(&self) -> Option<CommandHandler> {
            Some(PageCommands::new(0))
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
            let mut delegate = AttachedWindow::new(RefCell::new(popup_browser_view.cloned()), role, id.clone(), NEXT_WINDOW.fetch_add(1, Ordering::Relaxed), String::new());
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
        // The address the page loads once its window exists ("" for a window that Chromium fills).
        url: String,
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
            // A page made in the profile of an organization does not load the address it is made with:
            // it loads it once its browser exists.
            if !self.url.is_empty() {
                post_task(ThreadId::UI, Some(&mut LoadStart::new(browser_view.clone(), self.url.clone(), 0)));
            }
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

/// Opens the tab `id` in the profile of its organization. False when its organization is not known:
/// a page never opens in a profile that is not its organization's.
fn open_tab(id: &str, url: &str) -> bool {
    let Some(org) = org_of(base_of(id)) else { return false };
    let (id, url) = (id.to_string(), url.to_string());
    with_profile(&org, move |context| {
        let mut delegate = PageView::new(true);
        let mut client = PageClient::new(0);
        let view = browser_view_create(Some(&mut client), None, Some(&BrowserSettings::default()), None, Some(context), Some(&mut delegate));
        let mut window = AttachedWindow::new(RefCell::new(view), ROLE_TAB, id, NEXT_WINDOW.fetch_add(1, Ordering::Relaxed), url);
        window_create_top_level(Some(&mut window));
    });
    true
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
pub fn desktop_browser_place(app: AppHandle, tab: Option<String>, org: Option<String>, room: Option<[f64; 4]>, url: Option<String>, tools: Option<[f64; 4]>) {
    on_main(&app, move || {
        if let Some(tab) = &tab {
            note_org(base_of(tab), org.as_deref());
        }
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
            (Some(id), Some(url)) if may_show(&url) => {
                open_tab(&id, &url);
            }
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

/// The browser takes the theme of the organization on show (`org`, whose profile takes the theme). `colors` holds the colors of the deck
/// ("#rrggbb"): bg, deck, sunken, line, text, muted, accent. The app writes a Chrome theme with them,
/// in a folder of its own for each set of colors, and Chromium installs it: the toolbar, the address
/// field, the menus and the new tab page take the colors of the deck. The bar around the toolbar
/// takes the color of the deck at once.
#[tauri::command]
pub fn desktop_browser_theme(app: AppHandle, org: Option<String>, dark: bool, colors: HashMap<String, String>) {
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
    on_main(&app, move || set_theme(org.filter(|o| valid_org(o)), dark, theme, bar, accent));
}

fn set_theme(org: Option<String>, dark: bool, theme: Json, bar: u32, accent: u32) {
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
    // A folder per set of colors: Chromium installs a theme it does not know yet, then removes the old one.
    let Some(org) = org else { return };
    let Some(root) = theme_root(&org) else { return };
    let body = serde_json::to_string_pretty(&theme).unwrap_or_default();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    std::hash::Hash::hash(&body, &mut hasher);
    let folder = root.join(format!("{:016x}", std::hash::Hasher::finish(&hasher)));
    if !folder.join("manifest.json").is_file() && std::fs::create_dir_all(&folder).and_then(|_| std::fs::write(folder.join("manifest.json"), body)).is_err() {
        return;
    }
    // The profile takes it now if it is open, or when it opens.
    let context = STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.themes.insert(org.clone(), (folder.clone(), dark));
        state.profiles.get(&org).and_then(|p| p.context.clone())
    });
    if let Some(context) = context {
        apply_theme(&org, &context, folder, dark);
    }
}

/// The folder of the themes of an organization.
fn theme_root(org: &str) -> Option<PathBuf> {
    DATA_DIR.get().map(|d| d.join("browser-theme").join(format!("org-{org}")))
}

/// The profile of `org` takes the theme in `folder`: the light or dark mode at once, the colors
/// through the hidden extensions page when the profile does not have them yet.
fn apply_theme(org: &str, context: &RequestContext, folder: PathBuf, dark: bool) {
    context.set_chrome_color_scheme(if dark { ColorVariant::DARK } else { ColorVariant::LIGHT }, 0);
    let Some(root) = theme_root(org) else { return };
    if std::fs::read_to_string(root.join("current")).ok().as_deref() == Some(&*folder.to_string_lossy()) {
        return;
    }
    STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.theme_queue.retain(|(o, _)| o != org);
        state.theme_queue.push((org.to_string(), folder));
    });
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
        if state.theme_queue.is_empty() {
            return None;
        }
        let next = state.theme_queue.remove(0);
        state.theme_loading = Some(next.clone());
        Some(next)
    });
    let Some((org, _)) = next else { return };
    // The theme goes to the profile that runs the page: the one of the organization.
    with_profile(&org, |context| {
        let mut delegate = PageView::new(false);
        let mut client = PageClient::new(0);
        let view = browser_view_create(Some(&mut client), None, Some(&BrowserSettings::default()), None, Some(context), Some(&mut delegate));
        let mut window = AttachedWindow::new(RefCell::new(view), ROLE_THEME, String::new(), NEXT_WINDOW.fetch_add(1, Ordering::Relaxed), "chrome://extensions/".to_string());
        window_create_top_level(Some(&mut window));
    });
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

/// The theme is installed: the page closes, the old folders of the organization go, and the next
/// theme (if the colors changed meanwhile, or for another organization) comes.
fn theme_done() {
    let (page, loading) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        (state.theme_page.as_ref().map(|(w, _)| w.clone()), state.theme_loading.take())
    });
    if let Some((org, folder, root)) = loading.and_then(|(org, folder)| { let root = theme_root(&org)?; Some((org, folder, root)) }) {
        let _ = std::fs::write(root.join("current"), folder.to_string_lossy().as_bytes());
        // The colors may have changed meanwhile: the folders still to install stay.
        let keep: Vec<PathBuf> = STATE.with(|s| {
            let state = s.borrow();
            state.theme_queue.iter().filter(|(o, _)| *o == org).map(|(_, f)| f.clone()).chain(state.themes.get(&org).map(|(f, _)| f.clone())).collect()
        });
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() && path != folder && !keep.contains(&path) {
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
            note_org(base_of(&tab), request["org"].as_str());
            if !exists(&tab) {
                let url = request["url"].as_str().filter(|u| may_open(u)).unwrap_or("about:blank").to_string();
                if !open_tab(&tab, &url) {
                    return answer(json!({ "ok": false, "error": "The organization of this session is not known." }));
                }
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
        // The organizations that exist: the profiles of the others are deleted. Never with an empty list.
        Some("profiles") => {
            let keep: Vec<String> = request["keep"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).filter(|o| valid_org(o)).map(String::from).collect()).unwrap_or_default();
            if keep.is_empty() {
                return answer(json!({ "ok": false, "error": "no organization" }));
            }
            keep_profiles(&keep);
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
    if (/^(https?|chrome-extension):|^chrome:\/\/(extensions|settings|history|downloads|bookmarks|password-manager)\b/.test(url)) fetch('http://127.0.0.1:{port}/open/{secret}?u=' + encodeURIComponent(url), {{ mode: 'no-cors' }});
  }} catch (e) {{ console.warn('Marcel Deck', e); }}
}});
"#
    );
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).ok()?;
    std::fs::write(dir.join("bridge.js"), script).ok()?;
    BRIDGE_PORT.store(port, Ordering::Relaxed);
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
            // The request line, then the headers: the profile names its organization (OrgProfile).
            // A connection that stops half way does not hold the bridge.
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
            let mut reader = BufReader::new(&stream);
            let mut line = String::new();
            let _ = reader.read_line(&mut line);
            let mut org = None;
            for _ in 0..64 {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap_or(0) == 0 || header.trim().is_empty() {
                    break;
                }
                if let Some((name, value)) = header.split_once(':') {
                    if name.trim().eq_ignore_ascii_case(ORG_HEADER) {
                        org = Some(value.trim().to_string()).filter(|o| valid_org(o));
                    }
                }
            }
            let _ = (&stream).write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
            let Some(encoded) = line.split_whitespace().nth(1).and_then(|path| path.strip_prefix(prefix.as_str())) else { continue };
            let url = percent_decode(encoded);
            if !may_show(&url) || url == "about:blank" {
                continue;
            }
            let _ = handle.run_on_main_thread(move || {
                // The page joins the tabs that were last on show, when they belong to its organization;
                // otherwise the tabs of its organization.
                let last = STATE.with(|s| base_of(&s.borrow().last).to_string());
                let base = match org {
                    Some(org) if org_of(&last).as_deref() != Some(org.as_str()) => format!("org:{org}"),
                    _ => last,
                };
                if base.is_empty() {
                    return;
                }
                if let Some(id) = free_id(&base) {
                    if open_tab(&id, &url) {
                        tell(json!({ "type": "opened", "tab": id, "select": true }));
                    }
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
    let _ = PROFILES.set(crate::chromium_root(data_dir));
    // Before 0.6.1 every tab shared one profile, and its themes sat at the top of this folder.
    if let Ok(entries) = std::fs::read_dir(data_dir.join("browser-theme")) {
        for path in entries.flatten().map(|e| e.path()) {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if path.is_dir() && !name.starts_with("org-") {
                let _ = std::fs::remove_dir_all(&path);
            } else if name == "current" {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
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
