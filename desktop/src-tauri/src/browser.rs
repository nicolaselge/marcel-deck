//! The built-in browser (macOS): real pages in the app's own Chromium, inside the app window.
//!
//! Each tab is a frameless Chromium window with the real Chrome toolbar, attached to the app
//! window and placed over the room the interface gives it (`desktop_browser_place`). The tab that
//! is not on show is taken off screen. The developer tools get an attached window of their own,
//! on one side of the page, and so does the side panel of the app, at its right ("The side panel").
//!
//! Each organization has a Chromium profile of its own (`<chromium>/Org-<org>`): its sign-ins,
//! cookies, history, passwords and extensions stay with it. The tabs of a session use the profile
//! of the organization of the session. The menus of Chrome open their pages as tabs of the app, and
//! the parts of Chrome that cannot work in a tab of the app are hidden: the ones that only work in
//! Google Chrome (profiles, sync), private windows, web app windows and Chrome's own side panel (the
//! app has its own). Chrome shows
//! no bookmarks bar in a tab of the app: the app draws one under the toolbar ("The bookmarks bar").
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
use std::net::{TcpListener, TcpStream};
use std::os::raw::c_int;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU16, AtomicUsize, Ordering};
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
/// The side panel of the app (see "The side panel").
const ROLE_SIDE: i32 = 4;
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
/// The file name of the script of the helper extension, which follows its content (`prepare_bridge`).
static BRIDGE_WORKER: OnceLock<String> = OnceLock::new();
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
    /// The icon of the page, as a data URL for the tab strip of the interface ("" without one), and
    /// the address it comes from: an answer for an icon the page no longer shows is dropped.
    icon: String,
    icon_url: String,
    /// The page has said which icon it has, and that icon is in `icon` ("" when it has none).
    icon_done: bool,
    /// The bookmarks bar under the toolbar (see "The bookmarks bar").
    bar: Option<Bar>,
}

impl Tab {
    fn browser_id(&self) -> Option<c_int> {
        self.view.browser().map(|b| b.identifier())
    }
    fn public(&self) -> Json {
        json!({ "tab": self.id, "url": if self.url == "about:blank" { "" } else { self.url.as_str() }, "title": self.title, "loading": self.loading, "icon": self.icon, "iconDone": self.icon_done })
    }
}

struct Tools {
    window: Window,
    /// The page of the developer tools: its links and its keys are told apart from the tabs' by it.
    view: BrowserView,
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
    /// The tabs that are not on show but must paint: the server takes a picture of them. A count for each
    /// tab: two pictures of the same tab at once each keep it painting until they are done.
    peek: HashMap<String, usize>,
    /// The tab that the view shows, with or without a page (an empty tab has none on show): a link of
    /// the side panel opens in it.
    current: Option<String>,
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
    /// The style that gives Chrome's bookmarks and history pages the colors of the organization ("" before
    /// the interface sends its colors). See `page_theme`.
    page_css: String,
    /// The pages (by browser) that run `early_theme` at the start of each document. A page joins the first
    /// time it goes to one of these pages of Chrome: the script needs a DevTools session, and Chromium stops
    /// watching a page with one for hangs (its "Page unresponsive" dialog), so the others keep none.
    themed: std::collections::HashSet<c_int>,
    /// The color of the text of the organization (ARGB): a button of the bookmarks bar takes it under the
    /// mouse (its text is muted otherwise, as the deck's tabs are).
    bar_text: u32,
    /// The tab that takes the keyboard once it is on show (see `want_focus`).
    focus: Option<Wish>,
    /// The tab whose window had the keyboard last: it keeps it when the app comes back to the front.
    key_tab: Option<String>,
    /// The developer tools or the side panel had the keyboard after that tab (their role): they keep
    /// it when the app comes back to the front, and the page gets it back when they close.
    key_aux: Option<i32>,
    /// Whether the page Chromium is making for a link comes on show (false: Cmd+click, a tab in the background).
    popup_select: Option<bool>,
    /// The pages of the tabs closed last (base, address), the newest at the end: Cmd+Shift+T opens them again.
    closed: Vec<(String, String)>,
    /// For each session or organization, the tabs that the interface keeps for a page still to come
    /// back (restored at start, not shown yet): a new page never takes their place.
    held: HashMap<String, Vec<u8>>,
    /// The bookmarks of each organization, as its helper extension last sent them.
    marks: HashMap<String, Marks>,
    /// The side panel, its room beside the page (CSS pixels), the panel the interface wants, and the
    /// organization whose panel is being made (with when it started).
    side: Option<Side>,
    side_room: Option<[f64; 4]>,
    side_want: Option<SideWant>,
    side_making: Option<(String, std::time::Instant)>,
}

/// What takes the keyboard in a tab that comes on show.
#[derive(Clone, Copy, PartialEq)]
enum Aim {
    /// The page: a tab the user just opened.
    Page,
    /// The address field: an empty tab, as in Chrome.
    Address,
    /// What had it in that tab before: Chromium remembers it.
    Back,
    /// A tab the user chose: the address field of an empty tab, its page otherwise.
    Chosen,
}

/// A wish that a tab takes the keyboard once it is on show. No tab: the next tab on show of `base`
/// (a page of another session or organization never takes the keyboard for it).
#[derive(Clone)]
struct Wish {
    tab: Option<String>,
    base: Option<String>,
    aim: Aim,
    until: std::time::Instant,
}

/// Work for the profile of an organization, once it is ready.
type ProfileJob = Box<dyn FnOnce(&mut RequestContext)>;

/// The profile of an organization: its context once Chromium has it ready, and the work that waits for it.
#[derive(Default)]
struct Profile {
    context: Option<RequestContext>,
    waiting: Vec<ProfileJob>,
    /// The tabs whose page waits for the profile: the interface hears of them if it never comes.
    tabs: Vec<String>,
    /// When Chromium was asked for the profile.
    asked: Option<std::time::Instant>,
    /// Keeps the watch on "Show bookmarks bar" of the profile alive.
    bar_watch: Option<Registration>,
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

/// A tab id of `base` that no page uses, that no page waits for (its profile is not ready yet), and
/// that the interface does not keep for a page to come.
fn free_id(base: &str) -> Option<String> {
    free_ids(base).into_iter().next()
}

/// Every tab id of `base` that `free_id` may give, in order.
fn free_ids(base: &str) -> Vec<String> {
    STATE.with(|s| {
        let state = s.borrow();
        let held = state.held.get(base);
        (1..=MAX_TABS)
            .filter(|n| !held.is_some_and(|h| h.contains(n)))
            .map(|n| tab_id(base, n))
            .filter(|id| !state.tabs.iter().any(|t| &t.id == id) && !state.profiles.values().any(|p| p.tabs.contains(id)))
            .collect()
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
    if let Some(id) = browser.map(|b| b.identifier()) {
        touch_id(id, change);
    }
}

/// Changes the tab of the page `id`, then tells the interface.
fn touch_id(id: c_int, change: impl FnOnce(&mut Tab)) {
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

/// The pages of Chrome that act on the whole browser (quit it, crash it, hang it): never opened.
const CHROME_ACTIONS: [&str; 22] = [
    "quit", "restart", "kill", "crash", "crashdump", "hang", "shorthang", "gpucrash", "gpuhang", "gpuclean",
    "memory-exhaust", "memory-pressure-critical", "memory-pressure-moderate", "badcastcrash", "checkcrash",
    "inducebrowsercrashforrealz", "inducebrowserdcheckforrealz", "inducebrowserheapcorruption", "webuijserror",
    "ppapiflashcrash", "ppapiflashhang", "nooopcrash",
];

/// The host of a page of Chrome ("settings" for chrome://settings/…), in lower case.
fn chrome_host(url: &str) -> Option<String> {
    let rest = url.strip_prefix("chrome://")?;
    Some(rest.split(['/', '?', '#']).next().unwrap_or_default().to_ascii_lowercase()).filter(|h| !h.is_empty())
}

/// The pages of Chrome (settings, history, flags…): the app opens them as tabs, for the user only
/// (Claude and the extensions keep to `may_open`). Every page but the ones that act on the whole browser,
/// and the parts of Chrome's own window (*.top-chrome): they look for a window of Chrome that a tab has not.
fn is_chrome_page(url: &str) -> bool {
    chrome_host(url).is_some_and(|host| !CHROME_ACTIONS.contains(&host.as_str()) && !host.ends_with(".top-chrome"))
}

/// The source of a web page (view-source:https://…), as Chrome shows it.
fn is_source(url: &str) -> bool {
    url.strip_prefix("view-source:").is_some_and(|page| (page.starts_with("http://") || page.starts_with("https://")) && !is_deck(page))
}

/// An address the user may open in a tab.
fn may_show(url: &str) -> bool {
    may_open(url) || is_chrome_page(url) || is_source(url)
}

/// An address the user may open again in a tab: also a file of this Mac that Chrome opened after
/// its download (a PDF), as Chrome reopens it. Claude and the pages keep to `may_open`.
fn may_show_user(url: &str) -> bool {
    may_show(url) || url.starts_with("file://")
}

/// An address that a page may open in a new tab: the web, and its own blob: pages. A page of Chrome
/// may also open the other pages of Chrome (the settings open chrome://certificate-manager); a web
/// page may not, as in Chrome. A file of this Mac that the user opened (a folder listing) may open
/// its other files (Cmd+click); a web page never opens one.
fn may_open_from(from: &str, url: &str) -> bool {
    let blob = url.strip_prefix("blob:").is_some_and(|page| page.starts_with("http://") || page.starts_with("https://"));
    let here = url_of(from);
    may_open(url) || blob || (may_show(url) && here.starts_with("chrome://")) || (url.starts_with("file://") && here.starts_with("file://"))
}

/// What Chrome's address field does and CEF left out: chrome://help is the "About" page of the
/// settings, and "about:settings" is chrome://settings.
fn chrome_url(url: String) -> String {
    let url = match url.strip_prefix("about:") {
        Some(rest) if !rest.is_empty() && !rest.starts_with("blank") && !rest.starts_with("srcdoc") => format!("chrome://{rest}"),
        _ => url,
    };
    match url.strip_prefix("chrome://help") {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '?', '#']) => format!("chrome://settings/help{}", rest.trim_start_matches('/')),
        _ => url,
    }
}

/// An address that no tab shows: a mail link, or the link of another app (zoommtg:, slack:…).
fn is_external(url: &str) -> bool {
    const PAGES: [&str; 15] = ["http", "https", "chrome", "chrome-extension", "chrome-untrusted", "devtools", "about", "blob", "data", "file", "filesystem", "view-source", "javascript", "ws", "wss"];
    let scheme = url.split_once(':').map(|(s, _)| s.to_ascii_lowercase()).unwrap_or_default();
    !scheme.is_empty() && scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b)) && !PAGES.contains(&scheme.as_str())
}

/// A mail link, or the link of another app (zoommtg:, slack:…), that asks for a new tab: no tab shows
/// it. The frame that has the link follows it itself, as for a plain click: Chrome then opens the mail
/// site the user chose (Gmail) or the mail app of the system, and asks before it opens another app, with
/// its "Always allow <site>" choice (it knows the site that asks).
fn hand_out(frame: Option<&mut Frame>, from: &str, url: &str) {
    let frame = frame.map(|f| f.clone()).or_else(|| main_frame_of(from));
    if let (Some(frame), Ok(url)) = (frame, serde_json::to_string(url)) {
        frame.execute_java_script(Some(&CefString::from(format!("location.href = {url};").as_str())), None, 0);
    }
}

/// The address of the page of the tab `id` ("" when there is none yet).
fn url_of(id: &str) -> String {
    STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == id).map(|t| t.url.clone())).unwrap_or_default()
}

fn main_frame_of(id: &str) -> Option<Frame> {
    STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == id).and_then(|t| t.view.browser()).and_then(|b| b.main_frame()))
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
    // A profile that Chromium never made ready (a folder that is locked or damaged): this request tries again.
    let stale = STATE.with(|s| s.borrow().profiles.get(org).is_some_and(|p| p.context.is_none() && p.asked.is_some_and(|t| t.elapsed() >= PROFILE_WAIT)));
    if stale {
        profile_failed(org);
    }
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
    let asked = std::time::Instant::now();
    STATE.with(|s| {
        if let Some(profile) = s.borrow_mut().profiles.get_mut(org) {
            profile.asked = Some(asked);
        }
    });
    if request_context_create_context(Some(&settings), Some(&mut handler)).is_none() {
        return profile_failed(org);
    }
    post_delayed_task(ThreadId::UI, Some(&mut ProfileLate::new(org.to_string(), asked)), PROFILE_WAIT.as_millis() as i64);
}

/// How long Chromium gets to make the profile of an organization ready.
const PROFILE_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

wrap_task! {
    struct ProfileLate {
        org: String,
        asked: std::time::Instant,
    }

    impl Task {
        /// The profile asked at `asked` is still not ready: its pages give up, and the user is told.
        fn execute(&self) {
            let late = STATE.with(|s| s.borrow().profiles.get(&self.org).is_some_and(|p| p.context.is_none() && p.asked == Some(self.asked)));
            if late {
                profile_failed(&self.org);
            }
        }
    }
}

/// Chromium did not make the profile: the work that waited for it is dropped (a later request
/// tries again), the tabs that waited for it leave the strip with a note, and the theme being
/// installed in it gives its place to the next one.
fn profile_failed(org: &str) {
    let (theme, tabs) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let tabs = state.profiles.remove(org).map(|p| p.tabs).unwrap_or_default();
        let theme = state.theme_loading.as_ref().is_some_and(|(o, _)| o == org) && state.theme_page.is_none();
        if theme {
            state.theme_loading = None;
        }
        (theme, tabs)
    });
    eprintln!("built-in browser: the profile of {org} did not open");
    for tab in tabs {
        tell(json!({ "type": "profile-failed", "tab": tab }));
    }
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
        profile.tabs.clear();
        let jobs = std::mem::take(&mut profile.waiting);
        (jobs, state.themes.get(org).cloned())
    });
    tune_profile(org, &context);
    watch_bar(org, &context);
    renew_bridge(org);
    if let Some((folder, dark)) = theme {
        apply_theme(org, &context, folder, dark);
    }
    let mut context = context;
    for job in jobs {
        job(&mut context);
    }
}

/// The parts of Chrome that would leave the app: private windows open outside it (the helper
/// extension does not run there), and a toolbar button pinned to the side panel does nothing in a
/// tab (the side panel never shows there).
fn tune_profile(org: &str, context: &RequestContext) {
    let set = |name: &str, value: &mut Value| {
        // A string of its own: the default one is a null pointer, and CEF then refuses the call.
        let mut error = CefString::from("");
        if context.set_preference(Some(&CefString::from(name)), Some(value), Some(&mut error)) == 0 {
            eprintln!("built-in browser: {name} stays as it is for {org} ({error})");
        }
    };
    // 1 = IncognitoModeAvailability::kDisabled: Chrome hides "Open link in incognito window" too.
    if let Some(mut off) = value_create().filter(|v| v.set_int(1) != 0) {
        set("incognito.mode_availability", &mut off);
    }
    const SIDE: [&str; 4] = ["SidePanel", "TabSearch", "Glic", "ReadingMode"];
    let name = CefString::from("toolbar.pinned_actions");
    let Some(pins) = context.preference(Some(&name)).and_then(|v| v.list()) else { return };
    let all: Vec<String> = (0..pins.size()).map(|i| CefString::from(&pins.string(i)).to_string()).collect();
    let keep: Vec<&String> = all.iter().filter(|a| !SIDE.iter().any(|s| a.contains(s))).collect();
    if keep.len() == all.len() {
        return;
    }
    let (Some(mut list), Some(mut value)) = (list_value_create(), value_create()) else { return };
    for (i, action) in keep.iter().enumerate() {
        list.set_string(i, Some(&CefString::from(action.as_str())));
    }
    if value.set_list(Some(&mut list)) != 0 {
        set("toolbar.pinned_actions", &mut value);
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

        /// The helper extension of this profile hands a page over, or sends its bookmarks: the app learns
        /// its organization. Called on the IO thread (the state of the tabs is not there).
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
            (port != 0 && url.starts_with(&format!("http://127.0.0.1:{port}/"))).then(|| NameOrg::new(self.org.clone()))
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
        close_now(id);
    }
    if STATE.with(|s| s.borrow().side.as_ref().is_some_and(|p| p.org == org)) {
        side_close();
    }
    STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.orgs.retain(|_, o| o != org);
        state.themes.remove(org);
        state.marks.remove(org);
        state.theme_queue.retain(|(o, _)| o != org);
        state.profiles.remove(org).is_some()
    })
}

// ---------- The menus of Chrome ----------

/// What the app does with a command of Chrome: open a page as a tab (the tab that already shows
/// it comes on show instead), open an empty tab, show the source of the page, close the tab or
/// open the last closed one again, quit the app, put the app window in full screen, show or hide the
/// bookmarks bar, bookmark the page or all the pages of the tabs, show the app's side panel, or nothing.
#[derive(Clone, Copy, PartialEq)]
enum Act {
    Page(&'static str),
    /// The side panel of the app, with this content ("bookmarks", "history").
    Side(&'static str),
    NewTab,
    ViewSource,
    CloseTab,
    RestoreTab,
    Quit,
    Fullscreen,
    BookmarksBar,
    Bookmark,
    BookmarkAll,
    Block,
}

impl Act {
    /// The commands of the bookmarks: the app runs them itself (see "The bookmarks bar").
    fn of_bookmarks(self) -> bool {
        matches!(self, Act::BookmarksBar | Act::Bookmark | Act::BookmarkAll)
    }
}

/// The commands the app takes over, by their id in this version of Chromium (they change between versions).
fn acts() -> &'static HashMap<c_int, Act> {
    static ACTS: OnceLock<HashMap<c_int, Act>> = OnceLock::new();
    ACTS.get_or_init(|| {
        let table: &[(&CStr, Act)] = &[
            // Chrome opens these in a window of its own: the app opens them as tabs.
            (c"IDC_NEW_TAB", Act::NewTab),
            (c"IDC_NEW_TAB_TO_RIGHT", Act::NewTab),
            (c"IDC_NEW_WINDOW", Act::NewTab),
            (c"IDC_VIEW_SOURCE", Act::ViewSource),
            (c"IDC_SHOW_PAYMENT_METHODS", Act::Page("chrome://settings/payments")),
            (c"IDC_SHOW_ADDRESSES", Act::Page("chrome://settings/addresses")),
            (c"IDC_SHOW_CONTACT_INFO", Act::Page("chrome://settings/autofill")),
            (c"IDC_SHOW_IDENTITY_DOCS", Act::Page("chrome://settings/autofill")),
            (c"IDC_SHOW_TRAVEL", Act::Page("chrome://settings/autofill")),
            (c"IDC_SAFETY_HUB_SHOW_PASSWORD_CHECKUP", Act::Page("chrome://password-manager/checkup")),
            (c"IDC_SAFETY_HUB_MANAGE_EXTENSIONS", Act::Page("chrome://extensions/")),
            (c"IDC_EDIT_SEARCH_ENGINES", Act::Page("chrome://settings/searchEngines")),
            (c"IDC_SHOW_MANAGEMENT_PAGE", Act::Page("chrome://management/")),
            (c"IDC_HELP_PAGE_VIA_KEYBOARD", Act::Page("https://support.google.com/chrome/")),
            // Chrome's side panel never shows in a tab (CEF makes every tab a pop-up window of Chrome):
            // the app's own side panel takes its place, or the entry goes.
            (c"IDC_SHOW_BOOKMARK_SIDE_PANEL", Act::Side("bookmarks")),
            (c"IDC_SHOW_HISTORY_SIDE_PANEL", Act::Side("history")),
            (c"IDC_SHOW_HISTORY_CLUSTERS_SIDE_PANEL", Act::Side("history")),
            (c"IDC_SHOW_READING_MODE_SIDE_PANEL", Act::Block),
            (c"IDC_SHOW_READING_MODE_KEYBOARD", Act::Block),
            (c"IDC_SHOW_CUSTOMIZE_CHROME_SIDE_PANEL", Act::Block),
            (c"IDC_SHOW_CUSTOMIZE_CHROME_TOOLBAR", Act::Block),
            (c"IDC_SHOW_COMMENTS_SIDE_PANEL", Act::Block),
            (c"IDC_SHOW_TABS_FROM_OTHER_DEVICES_SIDE_PANEL", Act::Block),
            (c"IDC_SHOW_GOOGLE_LENS_SHORTCUT", Act::Block),
            (c"IDC_OPEN_GLIC", Act::Block),
            // The reading list only shows in the side panel, and Chrome greys it out in a tab of the app.
            (c"IDC_READING_LIST_MENU", Act::Block),
            (c"IDC_READING_LIST_MENU_ADD_TAB", Act::Block),
            (c"IDC_READING_LIST_MENU_SHOW_UI", Act::Block),
            // Chrome's own tabs and windows: each tab of the app is a window of Chrome with one tab.
            (c"IDC_NEW_SPLIT_TAB", Act::Block),
            (c"IDC_MOVE_TAB_TO_NEW_WINDOW", Act::Block),
            (c"IDC_TAB_SEARCH", Act::Block),
            (c"IDC_TOGGLE_VERTICAL_TABS", Act::Block),
            (c"IDC_NAME_WINDOW", Act::Block),
            (c"IDC_SAVED_TAB_GROUPS_MENU", Act::Block),
            // Web apps open in windows of their own, outside the app.
            (c"IDC_INSTALL_PWA", Act::Block),
            (c"IDC_OPEN_IN_PWA_WINDOW", Act::Block),
            (c"IDC_CREATE_SHORTCUT", Act::Block),
            // Google services that need sync, or that report on Google Chrome rather than on the app.
            (c"IDC_SEND_TAB_TO_SELF", Act::Block),
            (c"IDC_RECENT_TABS_LOGIN_FOR_DEVICE_TABS", Act::Block),
            (c"IDC_RECENT_TABS_SEE_DEVICE_TABS", Act::Block),
            (c"IDC_SHOW_SIGNIN_WHEN_PAUSED", Act::Block),
            (c"IDC_SHOW_SYNC_PASSPHRASE_DIALOG", Act::Block),
            (c"IDC_CHROME_WHATS_NEW", Act::Block),
            (c"IDC_FEEDBACK", Act::Block),
            (c"IDC_SHOW_HISTORY", Act::Page("chrome://history/")),
            (c"IDC_SHOW_DOWNLOADS", Act::Page("chrome://downloads/")),
            (c"IDC_SHOW_BOOKMARK_MANAGER", Act::Page("chrome://bookmarks/")),
            // Chrome shows no bookmarks bar in a tab of the app, and greys out "Bookmark this tab" there
            // (it only bookmarks in its own windows): the app draws the bar and bookmarks the pages.
            (c"IDC_SHOW_BOOKMARK_BAR", Act::BookmarksBar),
            (c"IDC_BOOKMARK_THIS_TAB", Act::Bookmark),
            (c"IDC_BOOKMARK_ALL_TABS", Act::BookmarkAll),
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
            // Cmd+W comes as "close the window" (the menu of the app has it): the tab closes. Chrome
            // never restores the tabs of the app (they are pop-up windows to it): the app does.
            (c"IDC_CLOSE_TAB", Act::CloseTab),
            (c"IDC_CLOSE_WINDOW", Act::CloseTab),
            (c"IDC_RESTORE_TAB", Act::RestoreTab),
            // A window of a tab cannot fill the screen (it is attached to the app window): the app window does.
            (c"IDC_FULLSCREEN", Act::Fullscreen),
            // The theme comes from the organization. Quitting (Cmd+Q) is the app's: Chromium alone must
            // not end, the app stops its server first.
            (c"IDC_CUSTOMIZE_CHROME", Act::Block),
            (c"IDC_SET_BROWSER_AS_DEFAULT", Act::Block),
            (c"IDC_EXIT", Act::Quit),
        ];
        table
            .iter()
            .filter_map(|&(name, act)| {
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
            // Cmd+Q, from any window of Chromium (the developer tools too).
            if act == Act::Quit {
                quit();
                return 1;
            }
            let mut browser = browser;
            // The side panel: Cmd+W closes it, the other commands act for the tab beside it.
            if let Some(from) = side_from(browser.as_deref_mut()) {
                match act {
                    Act::CloseTab => later(side_closed),
                    Act::Page(url) => post_open(from, url.to_string(), true, true),
                    Act::NewTab => post_open(from, "about:blank".to_string(), true, false),
                    Act::RestoreTab => post_key(from, Key::Reopen),
                    Act::Fullscreen => post_key(from, Key::Fullscreen),
                    Act::Side(src) => tell(json!({ "type": "side", "tab": from, "src": src })),
                    Act::BookmarksBar | Act::Bookmark | Act::BookmarkAll => later(move || bookmarks_act(&from, act)),
                    Act::ViewSource => {
                        let url = url_of(&from);
                        view_source(from, &url);
                    }
                    Act::Quit | Act::Block => {}
                }
                return 1;
            }
            // The developer tools share this client: their commands act for the tab they inspect (Chrome
            // would open its pages in a window of its own), but Cmd+W closes them.
            let from = match tab_of_browser(browser.as_deref_mut()) {
                Some(tab) => tab,
                None if act == Act::CloseTab => return 0,
                None => match inspected_by(browser) {
                    Some(tab) => tab,
                    None => return 0,
                },
            };
            match act {
                Act::Page(url) => post_open(from, url.to_string(), true, true),
                Act::Side(src) => tell(json!({ "type": "side", "tab": from, "src": src })),
                Act::NewTab => post_open(from, "about:blank".to_string(), true, false),
                Act::ViewSource => {
                    let url = url_of(&from);
                    view_source(from, &url);
                }
                // Not while Chrome is still running the command.
                Act::CloseTab => post_key(from, Key::Close),
                Act::RestoreTab => post_key(from, Key::Reopen),
                Act::Fullscreen => post_key(from, Key::Fullscreen),
                Act::BookmarksBar | Act::Bookmark | Act::BookmarkAll => later(move || bookmarks_act(&from, act)),
                Act::Quit | Act::Block => {}
            }
            1
        }
        /// "Bookmark this tab" and "Bookmark all tabs" stay greyed out in a tab (Chrome enables them only
        /// in its own windows): they go. Cmd+D, Cmd+Shift+D, the star and the bar do their work.
        fn is_chrome_app_menu_item_visible(&self, _browser: Option<&mut Browser>, command_id: c_int) -> c_int {
            (!matches!(acts().get(&command_id), Some(Act::Block | Act::Quit | Act::Bookmark | Act::BookmarkAll))) as c_int
        }
        fn is_chrome_app_menu_item_enabled(&self, _browser: Option<&mut Browser>, command_id: c_int) -> c_int {
            (acts().get(&command_id) != Some(&Act::Block)) as c_int
        }
        /// The icons of the address field that open the side panel (it never shows in a tab), or
        /// that install a web app in a window of its own, would do nothing.
        fn is_chrome_page_action_icon_visible(&self, icon_type: ChromePageActionIconType) -> c_int {
            const HIDDEN: [ChromePageActionIconType; 6] = [
                ChromePageActionIconType::CONTEXTUAL_SIDE_PANEL,
                ChromePageActionIconType::READING_MODE,
                ChromePageActionIconType::LENS_OVERLAY,
                ChromePageActionIconType::LENS_OVERLAY_HOMEWORK,
                ChromePageActionIconType::GLIC,
                ChromePageActionIconType::PWA_INSTALL,
            ];
            (!HIDDEN.contains(&icon_type)) as c_int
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
        single: bool,
    }

    impl Task {
        fn execute(&self) {
            open_from(&self.from, &self.url, self.select, self.single);
        }
    }
}

thread_local! {
    /// The address that each new tab (by its browser) loads once its empty page is there (see `LoadStart`).
    /// "" once that load is asked for: its page clears the history when it comes (`first_commit`).
    static FIRST_LOAD: RefCell<HashMap<c_int, String>> = RefCell::new(HashMap::new());
}

wrap_task! {
    struct LoadStart {
        view: BrowserView,
        url: String,
        tries: u32,
    }

    impl Task {
        fn execute(&self) {
            match self.view.browser() {
                // The first page of a tab that Chromium makes with a web address paints no white under
                // itself: a page with no background of its own showed dark grey (Chromium's own color).
                // An empty page comes first, and the address follows once it is loaded (`first_load`).
                // The app asks for it, as Chrome does for a typed address: the request goes as the
                // user's own (no site sent it), with all its cookies. "Back" has no entry for the empty
                // page: the history is cleared when the address comes (`first_commit`).
                Some(browser) if self.url.starts_with("http://") || self.url.starts_with("https://") => {
                    FIRST_LOAD.with(|f| f.borrow_mut().insert(browser.identifier(), self.url.clone()));
                    if let Some(frame) = browser.main_frame() {
                        frame.load_url(Some(&CefString::from("about:blank")));
                    }
                }
                Some(browser) => {
                    if let Some(frame) = browser.main_frame() {
                        frame.load_url(Some(&CefString::from(self.url.as_str())));
                    }
                }
                // Not there yet: again a little later, for at most 5 seconds.
                None if self.tries < 100 => {
                    post_delayed_task(ThreadId::UI, Some(&mut LoadStart::new(self.view.clone(), self.url.clone(), self.tries + 1)), 50);
                }
                None => {}
            }
        }
    }
}

/// The empty page of a new tab is loaded: the tab loads its address (see `LoadStart`).
fn first_load(browser: Option<&mut Browser>, frame: Option<&mut Frame>) {
    let (Some(browser), Some(frame)) = (browser, frame) else { return };
    if frame.is_main() == 0 || CefString::from(&frame.url()).to_string() != "about:blank" {
        return;
    }
    let url = FIRST_LOAD.with(|f| f.borrow_mut().get_mut(&browser.identifier()).filter(|u| !u.is_empty()).map(std::mem::take));
    if let Some(url) = url {
        frame.load_url(Some(&CefString::from(url.as_str())));
    }
}

/// The first address of a new tab is there: the history forgets the empty page before it.
fn first_commit(browser: &Browser, url: &str) {
    if url == "about:blank" || FIRST_LOAD.with(|f| f.borrow().get(&browser.identifier()).is_none_or(|u| !u.is_empty())) {
        return;
    }
    FIRST_LOAD.with(|f| f.borrow_mut().remove(&browser.identifier()));
    if let Some(host) = browser.host() {
        let body = json!({ "id": NEXT_MESSAGE.fetch_add(1, Ordering::Relaxed), "method": "Page.resetNavigationHistory", "params": {} }).to_string();
        host.send_dev_tools_message(Some(body.as_bytes()));
    }
}

/// The tab of this browser is still on its way to its first address (see `LoadStart`).
fn first_pending(id: Option<c_int>) -> bool {
    id.is_some_and(|id| FIRST_LOAD.with(|f| f.borrow().contains_key(&id)))
}

/// Opens `url` as a tab next to the tab `from`, after the command of Chrome that asks for it.
/// `single`: a page that Chrome keeps once (see `open_in`).
fn post_open(from: String, url: String, select: bool, single: bool) {
    post_task(ThreadId::UI, Some(&mut OpenFrom::new(from, url, select, single)));
}

/// Opens `url` in a new tab of the same session or organization as `from`. When every tab is taken,
/// the interface says so: the page of `from` stays (it may hold a form the user is filling in).
fn open_from(from: &str, url: &str, select: bool, single: bool) {
    if !open_in(base_of(from), url, select, single, Some(from)) {
        tell(json!({ "type": "full", "tab": from }));
    }
}

/// Opens `url` in a new tab of `base`. `single`: as Chrome does for its own pages (settings,
/// history…) and for "switch to this tab", the tab that already shows the page comes on show
/// instead. `from`: the tab it is opened from, that comes back on show when the new tab closes, as
/// in Chrome. False when every tab is taken.
fn open_in(base: &str, url: &str, select: bool, single: bool, from: Option<&str>) -> bool {
    if let Some(id) = single.then(|| find_like(base, url)).flatten() {
        bring(&id, url);
        return true;
    }
    let Some(id) = free_id(base) else { return false };
    if open_tab(&id, url) {
        // A tab in the background (Cmd+click) leaves the keyboard where it is.
        if select {
            want_focus(Some(&id), if url == "about:blank" { Aim::Address } else { Aim::Page }, NEW_TAB_WAIT);
        }
        tell(json!({ "type": "opened", "tab": id, "select": select, "from": from }));
    }
    true
}

/// A tab of `base` that already shows `url`, or another part of the same page of Chrome.
fn find_like(base: &str, url: &str) -> Option<String> {
    let same = |u: &str| u.trim_end_matches('/') == url.trim_end_matches('/') || chrome_host(u).is_some_and(|h| Some(h) == chrome_host(url));
    STATE.with(|s| s.borrow().tabs.iter().find(|t| base_of(&t.id) == base && same(&t.url)).map(|t| t.id.clone()))
}

/// The tab `id` comes on show with the page `url` (it loads it when it shows another part of the
/// same page), and takes the keyboard.
fn bring(id: &str, url: &str) {
    if url_of(id).trim_end_matches('/') != url.trim_end_matches('/') {
        if let Some(frame) = main_frame_of(id) {
            frame.load_url(Some(&CefString::from(url)));
        }
    }
    want_focus(Some(id), Aim::Page, NEW_TAB_WAIT);
    tell(json!({ "type": "select", "tab": id }));
    // Already on show: nothing moves, so the keyboard is given at once.
    take_focus();
}

/// What a page of Chrome writes in its console when the user presses its "Relaunch" button (see `hold_relaunch`).
const RELAUNCH_ASK: &str = "marcel:relaunch";

/// The "Relaunch" buttons of chrome://flags and chrome://settings (a flag, the graphics acceleration,
/// the language) would make Chromium restart itself, around the app: the app's server would not stop
/// first, and the app might not come back. The page asks the app instead (`on_console_message`), which
/// restarts itself once the user agrees.
fn hold_relaunch(browser: Option<&mut Browser>) {
    let Some(frame) = browser.and_then(|b| b.main_frame()) else { return };
    let url = CefString::from(&frame.url()).to_string();
    if !url.starts_with("chrome://") {
        return;
    }
    let code = format!(
        "(() => {{ if (!window.chrome || typeof chrome.send !== 'function' || chrome.send.marcel) return; \
         const send = chrome.send; \
         const held = function (name) {{ if (name === 'restartBrowser' || name === 'relaunch' || name === 'restart') return console.log({ask}); return send.apply(this, arguments); }}; \
         held.marcel = true; chrome.send = held; }})();",
        ask = json!(RELAUNCH_ASK)
    );
    frame.execute_java_script(Some(&CefString::from(code.as_str())), Some(&CefString::from(url.as_str())), 0);
}

/// The source of the web page `url` in a new tab: Chrome would show it in a window of its own.
fn view_source(from: String, url: &str) {
    if url.starts_with("http://") || url.starts_with("https://") {
        post_open(from, format!("view-source:{url}"), true, false);
    }
}

// ---------- Keyboard shortcuts ----------
//
// On macOS Chrome finds most of its shortcuts (Cmd+T, Cmd+L, Cmd+F…) in the menus of its own app,
// and the app's menus do not have them: the app reads them itself. A page reads its keys first
// (`PageKeys`), as in Chrome; the keys that Chrome keeps from pages (a new tab, another tab) never
// reach it, and neither do the keys typed in Chrome's toolbar (the address field): the app reads
// those before Chromium does (`watch_keys`). Cmd+W and Cmd+Q reach Chrome through the menu of the
// app: `on_chrome_command` takes them.

/// A key pressed: its modifiers, the character it types without them (lower case), its place on the
/// keyboard (macOS key code), and whether it repeats (the key is held down).
struct Press {
    cmd: bool,
    shift: bool,
    ctrl: bool,
    alt: bool,
    ch: char,
    code: u16,
    repeat: bool,
}

impl Press {
    /// The key of an NSEvent, when it is a key pressed down.
    fn from_ns(event: *mut AnyObject) -> Option<Press> {
        if event.is_null() {
            return None;
        }
        unsafe {
            // A modifier pressed alone comes as another type of event, which has no character.
            let kind: usize = msg_send![event, type];
            // NSEventTypeKeyDown
            if kind != 10 {
                return None;
            }
            let flags: usize = msg_send![event, modifierFlags];
            let code: u16 = msg_send![event, keyCode];
            let repeat: bool = msg_send![event, isARepeat];
            let chars: *mut AnyObject = msg_send![event, charactersIgnoringModifiers];
            let text: *const std::os::raw::c_char = if chars.is_null() { std::ptr::null() } else { msg_send![chars, UTF8String] };
            let ch = if text.is_null() { None } else { CStr::from_ptr(text).to_str().ok().and_then(|s| s.chars().next()) };
            // NSEventModifierFlagShift, Control, Option, Command.
            let has = |bit: u32| flags & (1 << bit) != 0;
            Some(Press { cmd: has(20), shift: has(17), ctrl: has(18), alt: has(19), ch: lower(ch.unwrap_or('\0')), code, repeat })
        }
    }

    /// The key of a CEF event: its NSEvent, or what CEF read of it when there is none.
    fn of(event: Option<&KeyEvent>, os_event: *mut u8) -> Option<Press> {
        let e = event?;
        if e.type_ != KeyEventType::RAWKEYDOWN && e.type_ != KeyEventType::KEYDOWN {
            return None;
        }
        Press::from_ns(os_event as *mut AnyObject).or_else(|| {
            use cef::sys::cef_event_flags_t as F;
            let has = |flag: F| e.modifiers & flag.0 != 0;
            let ch = char::from_u32(e.unmodified_character as u32).unwrap_or('\0');
            Some(Press {
                cmd: has(F::EVENTFLAG_COMMAND_DOWN),
                shift: has(F::EVENTFLAG_SHIFT_DOWN),
                ctrl: has(F::EVENTFLAG_CONTROL_DOWN),
                alt: has(F::EVENTFLAG_ALT_DOWN),
                ch: lower(ch),
                code: e.native_key_code as u16,
                repeat: false,
            })
        })
    }
}

fn lower(ch: char) -> char {
    ch.to_lowercase().next().unwrap_or(ch)
}

/// What a shortcut does in the tab where it is typed.
#[derive(Clone, Copy, PartialEq)]
enum Key {
    /// A command of Chrome, run in the tab: it passes through `on_chrome_command` (its pages open as tabs).
    Chrome(&'static CStr),
    NewTab,
    Close,
    /// Cmd+Shift+W: all the tabs of the view close, and the view (Chrome closes its window).
    CloseAll,
    /// The page of the last tab closed in this session or organization opens again.
    Reopen,
    /// Another tab of the app comes on show.
    Select(To),
    /// The app window: AppKit would send these to the window of the tab, which can do neither.
    Minimize,
    Fullscreen,
}

/// The tab that a shortcut chooses: its number (1 to 8), the last one, the next or the one before (round the list).
#[derive(Clone, Copy, PartialEq)]
enum To {
    Nth(u8),
    Last,
    Next,
    Prev,
}

impl Key {
    /// Chrome keeps these from the page, so that no page holds the user in it.
    fn reserved(self) -> bool {
        matches!(self, Key::NewTab | Key::CloseAll | Key::Reopen | Key::Select(To::Next | To::Prev))
    }

    /// A key held down does these once, as Chrome does for a new tab.
    fn once(self) -> bool {
        matches!(self, Key::NewTab | Key::Close | Key::CloseAll | Key::Reopen | Key::Minimize | Key::Fullscreen)
    }
}

/// The shortcut of Chrome for macOS that `p` is. Letters are read from their character, as the menus
/// of macOS read them (the T of an AZERTY keyboard is elsewhere); digits, arrows and brackets from
/// their place on the keyboard, as Chrome reads them. Cmd+Alt+C (inspect) is left to Chrome: it
/// knows it.
fn shortcut(p: &Press) -> Option<Key> {
    // macOS key codes: the digit row and the keypad (1 to 9), then the other keys read by their place.
    const DIGITS: [u16; 18] = [18, 19, 20, 21, 23, 22, 26, 28, 25, 83, 84, 85, 86, 87, 88, 89, 91, 92];
    const TAB: u16 = 48;
    const DELETE: u16 = 51;
    const LEFT: u16 = 123;
    const RIGHT: u16 = 124;
    const PAGE_UP: u16 = 116;
    const PAGE_DOWN: u16 = 121;
    const LEFT_BRACKET: u16 = 33;
    const RIGHT_BRACKET: u16 = 30;
    const ZERO: u16 = 29;
    const KEYPAD_ZERO: u16 = 82;
    const KEYPAD_PLUS: u16 = 69;
    const KEYPAD_MINUS: u16 = 78;
    const F12: u16 = 111;
    let run = |name: &'static CStr| Some(Key::Chrome(name));
    let digit = DIGITS.iter().position(|c| *c == p.code).map(|i| (i % 9) as u8 + 1);
    match (p.cmd, p.shift, p.ctrl, p.alt) {
        (true, false, false, false) => match (p.ch, digit) {
            (_, Some(9)) => Some(Key::Select(To::Last)),
            (_, Some(n)) => Some(Key::Select(To::Nth(n))),
            ('t' | 'n', _) => Some(Key::NewTab),
            ('m', _) => Some(Key::Minimize),
            ('l', _) => run(c"IDC_FOCUS_LOCATION"),
            ('r', _) => run(c"IDC_RELOAD"),
            ('f', _) => run(c"IDC_FIND"),
            ('g', _) => run(c"IDC_FIND_NEXT"),
            ('d', _) => run(c"IDC_BOOKMARK_THIS_TAB"),
            ('p', _) => run(c"IDC_PRINT"),
            ('s', _) => run(c"IDC_SAVE_PAGE"),
            ('o', _) => run(c"IDC_OPEN_FILE"),
            ('y', _) => run(c"IDC_SHOW_HISTORY"),
            (',', _) => run(c"IDC_OPTIONS"),
            ('[', _) => run(c"IDC_BACK"),
            (']', _) => run(c"IDC_FORWARD"),
            ('=' | '+', _) => run(c"IDC_ZOOM_PLUS"),
            ('-', _) => run(c"IDC_ZOOM_MINUS"),
            ('0', _) => run(c"IDC_ZOOM_NORMAL"),
            _ => match p.code {
                KEYPAD_PLUS => run(c"IDC_ZOOM_PLUS"),
                KEYPAD_MINUS => run(c"IDC_ZOOM_MINUS"),
                ZERO | KEYPAD_ZERO => run(c"IDC_ZOOM_NORMAL"),
                _ => None,
            },
        },
        (true, true, false, false) => match p.ch {
            't' => Some(Key::Reopen),
            'w' => Some(Key::CloseAll),
            'r' => run(c"IDC_RELOAD_BYPASSING_CACHE"),
            'g' => run(c"IDC_FIND_PREVIOUS"),
            'd' => run(c"IDC_BOOKMARK_ALL_TABS"),
            'b' => run(c"IDC_SHOW_BOOKMARK_BAR"),
            'j' => run(c"IDC_SHOW_DOWNLOADS"),
            '+' | '=' => run(c"IDC_ZOOM_PLUS"),
            _ => match p.code {
                LEFT_BRACKET => Some(Key::Select(To::Prev)),
                RIGHT_BRACKET => Some(Key::Select(To::Next)),
                DELETE => run(c"IDC_CLEAR_BROWSING_DATA"),
                _ => None,
            },
        },
        (true, false, false, true) => match p.ch {
            'i' => run(c"IDC_DEV_TOOLS_TOGGLE"),
            'j' => run(c"IDC_DEV_TOOLS_CONSOLE"),
            'u' => run(c"IDC_VIEW_SOURCE"),
            'b' => run(c"IDC_SHOW_BOOKMARK_MANAGER"),
            // Print with the dialog of the system, and the downloads: items of Chrome's menus on macOS.
            'p' => run(c"IDC_BASIC_PRINT"),
            'l' => run(c"IDC_SHOW_DOWNLOADS"),
            _ => match p.code {
                LEFT => Some(Key::Select(To::Prev)),
                RIGHT => Some(Key::Select(To::Next)),
                _ => None,
            },
        },
        (true, false, true, false) if p.ch == 'f' => Some(Key::Fullscreen),
        (false, false, false, false) if p.code == F12 => run(c"IDC_DEV_TOOLS_TOGGLE"),
        (false, false, true, false) => match p.code {
            TAB | PAGE_DOWN => Some(Key::Select(To::Next)),
            PAGE_UP => Some(Key::Select(To::Prev)),
            _ => None,
        },
        (false, true, true, false) if p.code == TAB => Some(Key::Select(To::Prev)),
        _ => None,
    }
}

/// The tab whose developer tools are the page of `browser`.
fn inspected_by(browser: Option<&mut Browser>) -> Option<String> {
    let id = browser?.identifier();
    STATE.with(|s| s.borrow().tools.as_ref().filter(|t| t.view.browser().map(|b| b.identifier()) == Some(id)).map(|t| t.tab.clone()))
}

/// A shortcut typed in the window of `browser`: a tab, or the developer tools of one. False when the
/// app does not take it there: the page, or Chrome, gets the key.
fn take_key(browser: Option<&mut Browser>, press: &Press, key: Key) -> bool {
    let mut browser = browser;
    // The side panel keeps the search (Cmd+F searches in it); Cmd+W closes it. The other commands of
    // Chrome act on the tab beside it, as in Chrome (Cmd+R reloads the page, Cmd+L goes to its address).
    if let Some(tab) = side_from(browser.as_deref_mut()) {
        if matches!(key, Key::Chrome(name) if [c"IDC_FIND", c"IDC_FIND_NEXT", c"IDC_FIND_PREVIOUS"].contains(&name)) {
            return false;
        }
        if !(press.repeat && key.once()) {
            if key == Key::Close { later(side_closed) } else { post_key(tab, key) }
        }
        return true;
    }
    let tab = match tab_of_browser(browser.as_deref_mut()) {
        Some(tab) => tab,
        // The developer tools keep the commands of Chrome (Cmd+F searches in them, Cmd+R reloads the page),
        // but the one that closes them (F12, Cmd+Alt+I) goes to the tab they inspect, and so do the bookmarks
        // and the pages of Chrome (history, settings…), which open as tabs.
        None if matches!(key, Key::Chrome(name) if name != c"IDC_DEV_TOOLS_TOGGLE" && !act_of(name).is_some_and(|a| a.of_bookmarks() || matches!(a, Act::Page(_) | Act::Side(_) | Act::ViewSource))) => return false,
        None => match inspected_by(browser) {
            Some(tab) => tab,
            None => return false,
        },
    };
    if !(press.repeat && key.once()) {
        post_key(tab, key);
    }
    true
}

/// Runs `key` for the tab `tab` a moment later: not while Chromium is still handling the key or the command.
fn post_key(tab: String, key: Key) {
    post_task(ThreadId::UI, Some(&mut RunKey::new(tab, key)));
}

wrap_task! {
    struct RunKey {
        tab: String,
        key: Key,
    }

    impl Task {
        fn execute(&self) {
            run_key(&self.tab, self.key);
        }
    }
}

/// What the app does with the command of Chrome named `name`, when it takes it over.
fn act_of(name: &CStr) -> Option<Act> {
    let id = unsafe { cef::sys::cef_id_for_command_id_name(name.as_ptr()) };
    acts().get(&id).copied()
}

fn run_key(tab: &str, key: Key) {
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    let nil = std::ptr::null_mut::<AnyObject>();
    match key {
        Key::Chrome(name) => {
            let id = unsafe { cef::sys::cef_id_for_command_id_name(name.as_ptr()) };
            // The app runs the commands of the bookmarks itself: Chrome would not run them in a tab.
            if let Some(act) = acts().get(&id).copied().filter(|a| a.of_bookmarks()) {
                return bookmarks_act(tab, act);
            }
            // F12, Cmd+Alt+I: Chrome's command opens the tools, but the app holds them: it closes them.
            if name == c"IDC_DEV_TOOLS_TOGGLE" && STATE.with(|s| s.borrow().tools.as_ref().is_some_and(|t| t.tab == tab)) {
                return devtools(false, tab);
            }
            // Cmd+L: Chrome's command does not reach the address field (see `focus_address`).
            if name == c"IDC_FOCUS_LOCATION" {
                let native = STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == tab).map(|t| t.native.clone()));
                if native.is_some_and(|n| focus_address(n.ptr())) {
                    return;
                }
            }
            let host = STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == tab).and_then(|t| t.view.browser()).and_then(|b| b.host()));
            if let (true, Some(host)) = (id >= 0, host) {
                host.execute_chrome_command(id, WindowOpenDisposition::CURRENT_TAB);
            }
        }
        Key::NewTab => open_from(tab, "about:blank", true, false),
        Key::Close => close(tab),
        // The interface closes them: it keeps the list of the tabs, and closes the view after the last one.
        Key::CloseAll => tell(json!({ "type": "close-all", "tab": tab })),
        Key::Reopen => reopen(tab),
        Key::Select(to) => {
            let to = match to {
                To::Nth(n) => json!(n),
                To::Last => json!("last"),
                To::Next => json!("next"),
                To::Prev => json!("prev"),
            };
            tell(json!({ "type": "select", "tab": tab, "to": to }));
        }
        Key::Minimize if !parent.is_null() => {
            let _: () = unsafe { msg_send![parent, miniaturize: nil] };
        }
        Key::Fullscreen if !parent.is_null() => {
            let _: () = unsafe { msg_send![parent, toggleFullScreen: nil] };
        }
        Key::Minimize | Key::Fullscreen => {}
    }
}

/// How many closed pages Cmd+Shift+T can open again.
const CLOSED_MAX: usize = 25;

/// The file that keeps the closed pages from one run of the app to the next, as Chrome does.
const CLOSED_FILE: &str = "browser-closed.json";

/// Keeps the page of a tab that closes, so that Cmd+Shift+T opens it again, also after a restart.
/// The tabs that close because the app quits are not kept: they come back by themselves at the next start.
fn remember_closed(id: &str, url: &str) {
    if url == "about:blank" || !may_show_user(url) || QUITTING.load(Ordering::Relaxed) {
        return;
    }
    STATE.with(|s| {
        let closed = &mut s.borrow_mut().closed;
        closed.push((base_of(id).to_string(), url.to_string()));
        if closed.len() > CLOSED_MAX {
            closed.remove(0);
        }
    });
    save_closed();
}

/// Writes the list of the closed pages in the data folder.
fn save_closed() {
    let Some(file) = DATA_DIR.get().map(|d| d.join(CLOSED_FILE)) else { return };
    let list: Vec<Json> = STATE.with(|s| s.borrow().closed.iter().map(|(base, url)| json!([base, url])).collect());
    let _ = std::fs::write(file, Json::Array(list).to_string());
}

/// Reads the list of the closed pages that the last run of the app left.
fn load_closed(data_dir: &Path) {
    let Some(list) = read_json(&data_dir.join(CLOSED_FILE)) else { return };
    let closed: Vec<(String, String)> = list
        .as_array()
        .map(|a| a.iter().filter_map(|e| Some((e[0].as_str()?.to_string(), e[1].as_str()?.to_string()))).collect())
        .unwrap_or_default();
    let mut closed: Vec<(String, String)> = closed.into_iter().filter(|(base, url)| !base.is_empty() && may_show_user(url) && url != "about:blank").collect();
    STATE.with(|s| {
        let state = &mut s.borrow_mut().closed;
        // Before the pages closed in this run, if any.
        closed.append(state);
        let skip = closed.len().saturating_sub(CLOSED_MAX);
        *state = closed.into_iter().skip(skip).collect();
    });
}

/// The page of the last tab closed among the tabs of `from`'s session or organization opens again,
/// in a new tab (Cmd+Shift+T, History > Reopen closed tab).
fn reopen(from: &str) {
    let base = base_of(from);
    if free_id(base).is_none() {
        tell(json!({ "type": "full", "tab": from }));
        return;
    }
    let url = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let i = state.closed.iter().rposition(|(b, _)| b == base)?;
        Some(state.closed.remove(i).1)
    });
    if let Some(url) = url {
        save_closed();
        open_from(from, &url, true, false);
    }
}

/// The pages `urls` of the tabs that Cmd+Shift+W closed, in their order, open again in `from`'s session
/// or organization, as Chrome reopens a window. `at`: the place of the page that was on show (with
/// none, the last page comes on show). Only the pages that the app kept come back (a page that the
/// user kept open, at "Leave site?", did not close), and each one leaves the list of closed pages.
/// When there are too few free tabs, the pages that do not fit stay in that list.
fn reopen_all(from: &str, urls: Vec<String>, at: Option<usize>) {
    let base = base_of(from);
    let room = free_ids(base).len();
    let (urls, at) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let mut back = Vec::new();
        let mut shown = None;
        for (i, url) in urls.into_iter().enumerate() {
            if back.len() == room {
                break;
            }
            if let Some(k) = state.closed.iter().rposition(|(b, u)| b == base && *u == url) {
                state.closed.remove(k);
                if Some(i) == at {
                    shown = Some(back.len());
                }
                back.push(url);
            }
        }
        (back, shown)
    });
    if urls.is_empty() {
        if room == 0 {
            tell(json!({ "type": "full", "tab": from }));
        }
        return;
    }
    save_closed();
    let at = at.unwrap_or(urls.len() - 1);
    for (i, url) in urls.iter().enumerate() {
        if !open_in(base, url, i == at, false, None) {
            // No room after all: this page and the next ones stay closed.
            STATE.with(|s| s.borrow_mut().closed.extend(urls[i..].iter().map(|u| (base.to_string(), u.clone()))));
            save_closed();
            tell(json!({ "type": "full", "tab": from }));
            return;
        }
    }
}

/// The app is quitting: the tabs close without asking their pages ("Leave site?"), as Cmd+Q did
/// before Chrome asked.
static QUITTING: AtomicBool = AtomicBool::new(false);

/// The app is about to quit (Cmd+Q, the menu of the tray, an update): its tabs close at once.
pub fn quitting() {
    QUITTING.store(true, Ordering::Relaxed);
}

/// Quits the app as its own menu does: the app stops its server, then Chromium.
fn quit() {
    quitting();
    if let Some(handle) = HANDLE.get().cloned() {
        // Never waited for here: Chromium calls from its own loop (see the top of this file).
        std::thread::spawn(move || handle.exit(0));
    }
}

/// Whether the view that has the keyboard in a window is a page of Chromium. When Chromium's class
/// is not found, the page is taken to have it: the app then takes no key from a page.
fn is_page_view(responder: *mut AnyObject) -> bool {
    let Some(class) = objc2::runtime::AnyClass::get(c"RenderWidgetHostViewCocoa") else { return true };
    !responder.is_null() && unsafe { msg_send![responder, isKindOfClass: class] }
}

/// A key typed in the window of a tab: the app runs the shortcuts that Chrome keeps from the page
/// (Chromium would take those of another tab before the page sees them, and do nothing with them),
/// and all of them while the page does not have the keyboard (the address field, the find bar).
/// True when it took the key.
fn app_key(event: *mut AnyObject) -> bool {
    let window: *mut AnyObject = unsafe { msg_send![event, window] };
    if window.is_null() {
        return false;
    }
    // Never in the middle of a change of the state (the event can come from a loop nested in one).
    let tab = STATE.with(|s| s.try_borrow().ok().and_then(|state| state.tabs.iter().find(|t| t.native.ptr() == window).map(|t| t.id.clone())));
    // The side panel: only the keys that Chromium would swallow there (another tab, a new tab).
    let side = STATE.with(|s| s.try_borrow().ok().and_then(|state| state.side.as_ref().filter(|p| p.native.ptr() == window).map(|p| side_tab(&state, p))));
    let Some(tab) = tab.or_else(|| side.clone()) else { return false };
    let Some(press) = Press::from_ns(event) else { return false };
    let Some(key) = shortcut(&press) else { return false };
    let responder: *mut AnyObject = unsafe { msg_send![window, firstResponder] };
    if !key.reserved() && (side.is_some() || is_page_view(responder)) {
        return false;
    }
    if !(press.repeat && key.once()) {
        post_key(tab, key);
    }
    true
}

/// Reads the keys of the app before AppKit and Chromium do (`app_key`).
fn watch_keys() {
    let handler = block2::RcBlock::new(|event: NonNull<AnyObject>| -> *mut AnyObject {
        let event = event.as_ptr();
        if app_key(event) { std::ptr::null_mut() } else { event }
    });
    // NSEventMaskKeyDown
    let mask: u64 = 1 << 10;
    let monitor: *mut AnyObject = unsafe { msg_send![objc2::class!(NSEvent), addLocalMonitorForEventsMatchingMask: mask, handler: &*handler] };
    // Kept for the life of the app.
    std::mem::forget(unsafe { objc2::rc::Retained::retain(monitor) });
}

wrap_keyboard_handler! {
    struct PageKeys {
        _unused: u8,
    }

    impl KeyboardHandler {
        /// The keys that Chrome keeps from the page (a new tab, another tab), when `app_key` did not
        /// see them (a key sent by Claude's browser tools, the developer tools).
        fn on_pre_key_event(&self, browser: Option<&mut Browser>, event: Option<&KeyEvent>, os_event: *mut u8, _is_keyboard_shortcut: Option<&mut c_int>) -> c_int {
            let Some(press) = Press::of(event, os_event) else { return 0 };
            match shortcut(&press).filter(|k| k.reserved()) {
                Some(key) => take_key(browser, &press, key) as c_int,
                None => 0,
            }
        }

        /// The other shortcuts, once the page has let them go (a web app may keep Cmd+S or Cmd+F).
        fn on_key_event(&self, browser: Option<&mut Browser>, event: Option<&KeyEvent>, os_event: *mut u8) -> c_int {
            let Some(press) = Press::of(event, os_event) else { return 0 };
            match shortcut(&press).filter(|k| !k.reserved()) {
                Some(key) => take_key(browser, &press, key) as c_int,
                None => 0,
            }
        }
    }
}

// ---------- Chromium handlers ----------

wrap_life_span_handler! {
    struct PageLife {
        _unused: u8,
    }

    impl LifeSpanHandler {
        /// A link that asks for a new tab or a window (target=_blank, window.open): Chromium makes
        /// the page, and `on_popup_browser_view_created` turns it into a tab of the app. Made by
        /// Chromium, the page keeps `window.opener` (payments, sign-ins) and its blob: address.
        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _popup_id: i32,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            user_gesture: i32,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut i32>,
        ) -> i32 {
            let d = target_disposition;
            let as_tab = d == WindowOpenDisposition::NEW_FOREGROUND_TAB || d == WindowOpenDisposition::NEW_BACKGROUND_TAB;
            let url = target_url.map(|u| u.to_string()).unwrap_or_default();
            let mut browser = browser;
            // A link of the side panel (Cmd+click, target=_blank): a tab beside the page. A sign-in
            // window of an extension shows on its own, with its `window.opener`.
            if let Some(from) = side_from(browser.as_deref_mut()) {
                if d == WindowOpenDisposition::NEW_POPUP {
                    return 0;
                }
                let background = d == WindowOpenDisposition::NEW_BACKGROUND_TAB;
                later(move || side_link(&from, &url, if background { How::Behind } else { How::Front }));
                return 1;
            }
            let Some(from) = tab_of_browser(browser.as_deref_mut()) else {
                // A link of the developer tools (the documentation, a file of the page): a tab beside the
                // page they inspect. Other windows they open stay with Chromium.
                if let Some(tab) = inspected_by(browser) {
                    if as_tab && may_open(&url) && url != "about:blank" {
                        post_open(tab, url, d != WindowOpenDisposition::NEW_BACKGROUND_TAB, false);
                    }
                    return as_tab as i32;
                }
                // A window that Chromium shows by itself (a sign-in window opened when every tab was taken,
                // or by an extension of the side panel): its links open there, as in Chrome.
                return 0;
            };
            if is_external(&url) {
                if user_gesture != 0 {
                    hand_out(frame, &from, &url);
                }
                return 1;
            }
            if free_id(base_of(&from)).is_none() {
                // Every tab is taken: a link says so, also one opened in a new window (Shift+click); a
                // sign-in window shows on its own, as before.
                if as_tab || d == WindowOpenDisposition::NEW_WINDOW {
                    tell(json!({ "type": "full", "tab": from }));
                    return 1;
                }
                return 0;
            }
            STATE.with(|s| s.borrow_mut().popup_select = Some(d != WindowOpenDisposition::NEW_BACKGROUND_TAB));
            0
        }

        /// The developer tools that Chrome opens itself (F12, Cmd+Alt+C, Inspect, its menu) belong to
        /// this tab: they take their place beside it, as the ones the app opens (`devtools`).
        fn on_before_dev_tools_popup(
            &self,
            browser: Option<&mut Browser>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _use_default_window: Option<&mut c_int>,
        ) {
            if let Some(tab) = tab_of_browser(browser) {
                STATE.with(|s| s.borrow_mut().tools_for = tab);
            }
        }

        /// The page closed: it closed itself (`window.close()`), or the user closed its tab and the page
        /// agreed. Its tab goes away, with its window.
        fn on_before_close(&self, browser: Option<&mut Browser>) {
            let Some(id) = browser.map(|b| b.identifier()) else { return };
            let serial = STATE.with(|s| {
                let mut state = s.borrow_mut();
                state.themed.remove(&id);
                state.tabs.iter().find(|t| t.browser_id() == Some(id)).map(|t| t.serial)
            });
            if let Some(window) = serial.and_then(gone).filter(|w| w.is_closed() == 0) {
                window.close();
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
                if let Some(b) = browser.as_deref() {
                    first_commit(b, &url);
                }
                touch(browser, |tab| {
                    if tab.url != url {
                        tab.icon_done = false;
                    }
                    tab.url = url;
                });
            }
        }

        /// The "Relaunch" button of a page of Chrome, held by `hold_relaunch`: the app restarts itself.
        fn on_console_message(&self, browser: Option<&mut Browser>, _level: LogSeverity, message: Option<&CefString>, _source: Option<&CefString>, _line: c_int) -> c_int {
            if message.map(|m| m.to_string()).as_deref() != Some(RELAUNCH_ASK) {
                return 0;
            }
            // Only a page of Chrome holds the button: a web page cannot restart the app.
            let page = browser.and_then(|b| b.main_frame()).map(|f| CefString::from(&f.url()).to_string()).unwrap_or_default();
            if !page.starts_with("chrome://") {
                return 0;
            }
            if let Some(handle) = HANDLE.get().cloned() {
                // Never waited for here: Chromium calls from its own loop (see the top of this file).
                std::thread::spawn(move || crate::ask_relaunch(&handle));
            }
            1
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

        /// The page names its icons: the first one, at most 32 pixels, goes to the tab strip.
        fn on_favicon_urlchange(&self, browser: Option<&mut Browser>, icon_urls: Option<&mut CefStringList>) {
            let urls: Vec<String> = icon_urls.map(|list| CefStringList::from(<*mut _>::from(list)).into_iter().collect()).unwrap_or_default();
            let url = urls.into_iter().find(|u| u.starts_with("http") || u.starts_with("data:image/") || u.starts_with("chrome:")).unwrap_or_default();
            let Some(browser) = browser else { return };
            let id = browser.identifier();
            let host = browser.host();
            touch_id(id, |tab| {
                tab.icon_url = url.clone();
                if url.is_empty() {
                    tab.icon.clear();
                    tab.icon_done = true;
                }
            });
            if let (Some(host), false) = (host, url.is_empty()) {
                host.download_image(Some(&CefString::from(url.as_str())), 1, 32, 0, Some(&mut FaviconDone::new(id, url)));
            }
        }
    }
}

wrap_download_image_callback! {
    struct FaviconDone {
        browser: c_int,
        url: String,
    }

    impl DownloadImageCallback {
        fn on_download_image_finished(&self, _image_url: Option<&CefString>, _http_status_code: c_int, image: Option<&mut Image>) {
            // CEF's own PNG of a downloaded icon comes back empty (CEF 154): its pixels are read and
            // written as a PNG here.
            let png = image.and_then(|i| {
                let (mut w, mut h) = (0, 0);
                let pixels = i.as_bitmap(1.0, ColorType::RGBA_8888, AlphaType::POSTMULTIPLIED, Some(&mut w), Some(&mut h))?;
                let mut bytes = vec![0u8; pixels.size()];
                let n = pixels.data(Some(&mut bytes), 0);
                bytes.truncate(n);
                png_of(&bytes, w.max(0) as usize, h.max(0) as usize)
            });
            let icon = png.filter(|b| !b.is_empty() && b.len() < 8500).map(|b| format!("data:image/png;base64,{}", base64(&b))).unwrap_or_default();
            let url = self.url.clone();
            touch_id(self.browser, |tab| {
                if tab.icon_url == url {
                    tab.icon = icon;
                    tab.icon_done = true;
                }
            });
        }
    }
}

wrap_load_handler! {
    struct PageLoad {
        _unused: u8,
    }

    impl LoadHandler {
        fn on_load_end(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _http_status_code: c_int) {
            if let Some(frame) = frame.as_deref() {
                page_theme(frame);
            }
            first_load(browser, frame);
        }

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
            let mut browser = browser;
            if is_loading == 0 && side_from(browser.as_deref_mut()).is_some() {
                side_fit(browser.as_deref_mut());
            }
            if is_loading == 0 {
                hold_relaunch(browser.as_deref_mut());
            }
            touch(browser, |tab| tab.loading = is_loading != 0);
            if is_loading == 0 {
                later(take_focus);
            }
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

        /// A click in the side panel that leaves its page (a bookmark, an entry of the history) opens
        /// in the tab beside it, as in Chrome; the panel keeps its page.
        fn on_before_browse(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, request: Option<&mut Request>, user_gesture: c_int, _is_redirect: c_int) -> c_int {
            let Some(frame) = frame.filter(|f| f.is_main() != 0) else { return 0 };
            let url = request.map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            let mut browser = browser;
            // A page of Chrome that a tab does not show (chrome://quit, *.top-chrome), typed in the address
            // field of Chrome or reached from a page: refused there too, as when typed in the deck.
            if chrome_host(&url).is_some() && !is_chrome_page(&url) {
                if let Some(tab) = tab_of_browser(browser.as_deref_mut()) {
                    tell(json!({ "type": "refused", "tab": tab }));
                    return 1;
                }
            }
            // The deck's own address, typed in the address field of Chrome: refused with the same note as in
            // the deck (`Refuse` alone would stop it without a word). Its other requests stay with `Refuse`.
            if is_deck(&url) {
                if let Some(tab) = tab_of_browser(browser.as_deref_mut()) {
                    tell(json!({ "type": "refused", "tab": tab }));
                }
                return 1;
            }
            // The first visit of a page to these pages of Chrome: the style must be there before the navigation
            // starts, so this one starts again once the page joined (there is no entry to go back to yet).
            // A page that has just been made has no document yet: it takes the style as it is (a navigation
            // that starts again there goes nowhere).
            let started = browser.as_deref().is_some_and(|b| b.has_document() != 0);
            if is_themed_page(&url) && join_theme(browser.as_deref_mut()) && started {
                let frame = frame.clone();
                later(move || frame.load_url(Some(&CefString::from(url.as_str()))));
                return 1;
            }
            if user_gesture == 0 {
                return 0;
            }
            let Some(from) = side_from(browser) else { return 0 };
            let home = STATE.with(|s| s.borrow().side.as_ref().map(|p| p.home.clone())).unwrap_or_default();
            // Only the web, and not within the site the panel shows (an extension's panel may be a web
            // page): the pages the panel shows itself (`side_open`) always load in it.
            let now = CefString::from(&frame.url()).to_string();
            let web = (url.starts_with("http://") || url.starts_with("https://")) && may_open(&url);
            if !web || side_origin(&url) == side_origin(&home) || side_origin(&url) == side_origin(&now) {
                return 0;
            }
            // Bookmarks and history load in the tab, as Chrome's own panels do; an extension's link gets a new tab.
            let how = if home.starts_with("chrome://") { How::Here } else { How::Front };
            later(move || side_link(&from, &url, how));
            1
        }

        /// A link opened with a modifier, the menu of a link ("Open link in new tab / window"), or a
        /// page of Chrome asks for a new tab or window: Chrome would open it in a window of its own.
        /// It opens as a tab of the app. Private windows are off (`tune_profile`): such a link opens
        /// as a plain tab, as Chrome does when they are off. "Switch to this tab" (address field)
        /// and the pages Chrome keeps once bring the tab that already shows them.
        fn on_open_urlfrom_tab(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, target_url: Option<&CefString>, target_disposition: WindowOpenDisposition, user_gesture: c_int) -> c_int {
            use WindowOpenDisposition as D;
            let d = target_disposition;
            let as_tab = [D::NEW_FOREGROUND_TAB, D::NEW_BACKGROUND_TAB, D::SINGLETON_TAB, D::SWITCH_TO_TAB, D::NEW_WINDOW, D::NEW_POPUP, D::OFF_THE_RECORD].contains(&d);
            let url = chrome_url(target_url.map(|u| u.to_string()).unwrap_or_default());
            if !as_tab || url.is_empty() {
                return 0;
            }
            let mut browser = browser;
            // A link of the side panel: a tab beside the page.
            if let Some(from) = side_from(browser.as_deref_mut()) {
                // A page of Chrome that it keeps once (the settings from the history): the open tab comes.
                if [D::SINGLETON_TAB, D::SWITCH_TO_TAB].contains(&d) && is_chrome_page(&url) {
                    post_open(from, url, true, true);
                    return 1;
                }
                let how = if d == D::NEW_BACKGROUND_TAB { How::Behind } else { How::Front };
                later(move || side_link(&from, &url, how));
                return 1;
            }
            // The developer tools ask the same for their links: they open beside the page they inspect.
            let Some(from) = tab_of_browser(browser.as_deref_mut()).or_else(|| inspected_by(browser)) else { return 0 };
            // Only Chrome itself asks for these two (a page's link never does): its pages are allowed.
            let single = [D::SINGLETON_TAB, D::SWITCH_TO_TAB].contains(&d);
            if is_external(&url) {
                if user_gesture != 0 {
                    hand_out(frame, &from, &url);
                }
            } else if may_open_from(&from, &url) || (single && may_show(&url)) {
                post_open(from, url, d != D::NEW_BACKGROUND_TAB, single);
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

/// A page asks for a permission: Chrome shows its prompt in the page's own window, which is out of
/// sight when its tab is not on show. The interface marks the tab until it comes on show.
fn asks(browser: Option<&mut Browser>, on: bool, kind: &str) {
    if let Some(tab) = tab_of_browser(browser) {
        tell(json!({ "type": "attention", "tab": tab, "on": on, "kind": kind }));
    }
}

// ---------- The questions of the pages ----------
//
// alert(), confirm(), prompt() and "Leave site?": CEF does not show Chrome's own dialogs in the
// page for these windows. Its default is an app-modal NSAlert, placed apart from the page, that
// crashes the app when the user answers it (CEF 154). The interface asks instead, over the tab, and
// answers with `desktop_browser_answer`.

thread_local! {
    /// The questions that wait for the user, by number: the page they come from, and its answer.
    static QUESTIONS: RefCell<HashMap<u64, (c_int, JsdialogCallback)>> = RefCell::new(HashMap::new());
}
static QUESTION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Hands a question of the page `browser` to the interface. False when the page is not a tab (its
/// side panel, the developer tools): the question is then left out, as no one would see it.
fn ask_user(browser: Option<&mut Browser>, callback: Option<&mut JsdialogCallback>, question: Json) -> bool {
    let Some(browser) = browser else { return false };
    let id = browser.identifier();
    let (Some(tab), Some(callback)) = (tab_of_browser(Some(browser)), callback) else { return false };
    let number = QUESTION.fetch_add(1, Ordering::Relaxed);
    QUESTIONS.with(|q| q.borrow_mut().insert(number, (id, callback.clone())));
    let mut message = question;
    message["type"] = "question".into();
    message["id"] = number.into();
    message["tab"] = tab.into();
    tell(message);
    true
}

/// The questions of the page `browser` went (it answered itself, went elsewhere, or closed).
fn questions_gone(browser: Option<&mut Browser>) {
    let Some(id) = browser.map(|b| b.identifier()) else { return };
    // The callbacks are dropped only once the map is free: dropping one that was never answered makes
    // CEF close its dialog at once, which calls back here.
    let gone: Vec<(u64, JsdialogCallback)> = QUESTIONS.with(|q| {
        let mut q = q.borrow_mut();
        let numbers: Vec<u64> = q.iter().filter(|(_, (b, _))| *b == id).map(|(n, _)| *n).collect();
        numbers.into_iter().filter_map(|n| q.remove(&n).map(|(_, callback)| (n, callback))).collect()
    });
    for (number, _callback) in gone {
        tell(json!({ "type": "question-gone", "id": number }));
    }
}

/// The user answered the question `id` in the interface.
#[tauri::command]
pub fn desktop_browser_answer(app: AppHandle, id: u64, ok: bool, text: Option<String>) {
    on_main(&app, move || {
        if let Some((_, callback)) = QUESTIONS.with(|q| q.borrow_mut().remove(&id)) {
            callback.cont(ok as c_int, Some(&CefString::from(text.unwrap_or_default().as_str())));
        }
    });
}

wrap_jsdialog_handler! {
    struct PageQuestions {
        _unused: u8,
    }

    impl JsdialogHandler {
        fn on_jsdialog(
            &self,
            browser: Option<&mut Browser>,
            origin_url: Option<&CefString>,
            dialog_type: JsdialogType,
            message_text: Option<&CefString>,
            default_prompt_text: Option<&CefString>,
            callback: Option<&mut JsdialogCallback>,
            suppress_message: Option<&mut c_int>,
        ) -> c_int {
            let kind = if dialog_type == JsdialogType::CONFIRM { "confirm" } else if dialog_type == JsdialogType::PROMPT { "prompt" } else { "alert" };
            let question = json!({
                "kind": kind,
                "origin": origin_url.map(|u| u.to_string()).unwrap_or_default(),
                "text": message_text.map(|t| t.to_string()).unwrap_or_default(),
                "value": default_prompt_text.map(|t| t.to_string()).unwrap_or_default(),
            });
            if ask_user(browser, callback, question) {
                return 1;
            }
            if let Some(suppress) = suppress_message {
                *suppress = 1;
            }
            0
        }

        /// "Leave site?" (the user closes the tab, or the page goes elsewhere or reloads): the tab comes
        /// on show and the interface asks.
        fn on_before_unload_dialog(&self, browser: Option<&mut Browser>, _message_text: Option<&CefString>, is_reload: c_int, callback: Option<&mut JsdialogCallback>) -> c_int {
            let (mut browser, mut callback) = (browser, callback);
            if let Some(tab) = tab_of_browser(browser.as_deref_mut()) {
                tell(json!({ "type": "select", "tab": tab }));
            }
            if ask_user(browser, callback.as_deref_mut(), json!({ "kind": "leave", "reload": is_reload != 0 })) {
                return 1;
            }
            // No one would see the question: the page goes.
            if let Some(callback) = callback {
                callback.cont(1, None);
            }
            1
        }

        fn on_reset_dialog_state(&self, browser: Option<&mut Browser>) {
            questions_gone(browser);
        }

        fn on_dialog_closed(&self, browser: Option<&mut Browser>) {
            questions_gone(browser);
        }
    }
}

wrap_permission_handler! {
    struct PagePermissions {
        _unused: u8,
    }

    impl PermissionHandler {
        /// A page asks for a permission (notifications, position, camera…): Chrome shows its prompt (0).
        /// Chromium says nothing when it closes: the mark goes when the tab comes on show.
        fn on_show_permission_prompt(&self, browser: Option<&mut Browser>, _prompt_id: u64, _requesting_origin: Option<&CefString>, _requested_permissions: u32, _callback: Option<&mut PermissionPromptCallback>) -> c_int {
            asks(browser, true, "permission");
            0
        }
    }
}

/// The entries of the menu of a page that cannot work in a tab of the app: private and split
/// windows, web apps, other profiles (the other organizations), the side panel (reading mode,
/// reading list, Lens, Gemini) and the services that need sync.
fn menu_hidden() -> &'static Vec<c_int> {
    static HIDDEN: OnceLock<Vec<c_int>> = OnceLock::new();
    HIDDEN.get_or_init(|| {
        let names: &[&CStr] = &[
            c"IDC_CONTENT_CONTEXT_OPENLINKOFFTHERECORD",
            c"IDC_CONTENT_CONTEXT_OPENLINK_ISOLATED",
            c"IDC_CONTENT_CONTEXT_OPENLINKSPLITVIEW",
            c"IDC_CONTENT_CONTEXT_OPENLINKBOOKMARKAPP",
            c"IDC_CONTENT_CONTEXT_OPENLINKINPROFILE",
            c"IDC_CONTENT_CONTEXT_OPEN_IN_READING_MODE",
            c"IDC_CONTENT_CONTEXT_ADD_LINK_TO_READING_LIST",
            c"IDC_CONTENT_CONTEXT_LENS_OVERLAY",
            c"IDC_CONTENT_CONTEXT_LENS_REGION_SEARCH",
            c"IDC_CONTENT_CONTEXT_GLIC",
            c"IDC_CONTENT_CONTEXT_GLICSHAREIMAGE",
            c"IDC_CONTENT_CONTEXT_ARCHIVE_GLIC",
            c"IDC_CONTENT_CONTEXT_RELOAD_GLIC",
            c"IDC_SEND_TAB_TO_SELF",
            c"IDC_CONTENT_CONTEXT_SEND_TAB_TO_SELF_DEVICE1",
            c"IDC_CONTENT_CONTEXT_SEND_TAB_TO_SELF_MANAGE_DEVICES",
            c"IDC_CONTENT_CONTEXT_SHARING_CLICK_TO_CALL_MULTIPLE_DEVICES",
        ];
        let mut ids: Vec<c_int> = names.iter().map(|n| unsafe { cef::sys::cef_id_for_command_id_name(n.as_ptr()) }).filter(|id| *id >= 0).collect();
        // "Open link as <profile>": one entry per other profile, from this id on.
        let first = unsafe { cef::sys::cef_id_for_command_id_name(c"IDC_OPEN_LINK_IN_PROFILE_FIRST".as_ptr()) };
        if first >= 0 {
            ids.extend(first..first + 64);
        }
        ids
    })
}

/// Takes the hidden entries out of `model` and its submenus, then the separators left side by side.
fn prune_menu(model: &MenuModel) {
    let hidden = menu_hidden();
    let mut i = model.count();
    while i > 0 {
        i -= 1;
        if hidden.contains(&model.command_id_at(i)) {
            model.remove_at(i);
        } else if model.type_at(i) == MenuItemType::SUBMENU {
            if let Some(sub) = model.sub_menu_at(i) {
                prune_menu(&sub);
            }
        }
    }
    let mut i = model.count();
    while i > 0 {
        i -= 1;
        let separator = |at: usize| model.type_at(at) == MenuItemType::SEPARATOR;
        if separator(i) && (i == 0 || i + 1 == model.count() || separator(i - 1)) {
            model.remove_at(i);
        }
    }
}

wrap_context_menu_handler! {
    struct PageMenu {
        _unused: u8,
    }

    impl ContextMenuHandler {
        fn on_before_context_menu(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _params: Option<&mut ContextMenuParams>, model: Option<&mut MenuModel>) {
            if let Some(model) = model {
                prune_menu(model);
            }
        }

        /// "View page source" and "View frame source": Chrome would open a window of its own.
        fn on_context_menu_command(&self, browser: Option<&mut Browser>, _frame: Option<&mut Frame>, params: Option<&mut ContextMenuParams>, command_id: c_int, _event_flags: EventFlags) -> c_int {
            let page = unsafe { cef::sys::cef_id_for_command_id_name(c"IDC_VIEW_SOURCE".as_ptr()) };
            let frame = unsafe { cef::sys::cef_id_for_command_id_name(c"IDC_CONTENT_CONTEXT_VIEWFRAMESOURCE".as_ptr()) };
            let (Some(params), true) = (params, command_id >= 0 && (command_id == page || command_id == frame)) else { return 0 };
            let Some(from) = tab_of_browser(browser) else { return 0 };
            let url = if command_id == page { params.page_url() } else { params.frame_url() };
            view_source(from, &CefString::from(&url).to_string());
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
        fn context_menu_handler(&self) -> Option<ContextMenuHandler> {
            Some(PageMenu::new(0))
        }
        fn keyboard_handler(&self) -> Option<KeyboardHandler> {
            Some(PageKeys::new(0))
        }
        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(PagePermissions::new(0))
        }
        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            Some(PageQuestions::new(0))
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
            let (role, id, from) = if is_devtools != 0 {
                (ROLE_DEVTOOLS, STATE.with(|s| s.borrow().tools_for.clone()), None)
            } else {
                let from = browser_view.and_then(|v| v.browser()).map(|b| b.identifier());
                let from = STATE.with(|s| s.borrow().tabs.iter().find(|t| from.is_some() && t.browser_id() == from).map(|t| t.id.clone()));
                // No tab left for it: Chromium shows the window by itself.
                let Some(id) = from.as_deref().and_then(|from| free_id(base_of(from))) else { return 0 };
                (ROLE_TAB, id, from)
            };
            let select = role == ROLE_TAB && STATE.with(|s| s.borrow_mut().popup_select.take()).unwrap_or(true);
            // Told before its window exists: the first news of the tab says which page opened it, so that
            // the interface puts it right after that page, and shows that page again when it closes (a
            // sign-in pop-up).
            if role == ROLE_TAB {
                if select {
                    want_focus(Some(&id), Aim::Page, NEW_TAB_WAIT);
                }
                tell(json!({ "type": "opened", "tab": id, "select": select, "from": from }));
            }
            let mut delegate = AttachedWindow::new(RefCell::new(popup_browser_view.cloned()), role, id.clone(), NEXT_WINDOW.fetch_add(1, Ordering::Relaxed), String::new());
            window_create_top_level(Some(&mut delegate));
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
            if self.role == ROLE_TAB || self.role == ROLE_SIDE {
                post_task(ThreadId::UI, Some(&mut RepaintBars::new()));
            }
        }
    }
    impl PanelDelegate {}

    impl WindowDelegate {
        /// A theme of the browser takes neither the focus rings nor the profile button: Chromium draws
        /// them from its own blue. CEF clears these colors before each call, so they are set every time.
        fn on_theme_colors_changed(&self, window: Option<&mut Window>, _chrome_theme: c_int) {
            let (Some(window), true) = (window, self.role == ROLE_TAB || self.role == ROLE_SIDE) else { return };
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
            // The bookmarks bar goes under the toolbar, as in Chrome.
            let mut marks_bar = None;
            if self.role == ROLE_TAB {
                let mut under = 0;
                if let Some(toolbar) = browser_view.chrome_toolbar().as_mut() {
                    window.add_child_view_at(Some(toolbar), 0);
                    toolbar.set_visible(1);
                    under = 1;
                }
                marks_bar = make_bar(window, &self.tab, under);
                paint_bar(window, browser_view, marks_bar.as_ref(), STATE.with(|s| s.borrow().bar));
                if under == 0 {
                    // A page that Chromium opens for a link: its toolbar comes once the view is in its window.
                    let (window, view) = (window.clone(), browser_view.clone());
                    later(move || late_toolbar(&window, &view, 0));
                }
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
            if self.role == ROLE_SIDE {
                return side_created(window, browser_view, self.serial, &self.tab, &self.url);
            }
            // The window is shown once so that Chromium paints the page, but nobody sees it before
            // `arrange` puts it in its place: a tab that Claude opens stays out of sight.
            let native = || -> *mut AnyObject { unsafe { msg_send![window.window_handle() as *mut AnyObject, window] } };
            let mut ns = native();
            if !ns.is_null() {
                let _: () = unsafe { msg_send![ns, setAlphaValue: 0.0f64] };
            }
            // Showing a window makes it the key window, and brings the app to the front: a tab that
            // opens in the background gives the keyboard back, and leaves the app where it is.
            let before = Native::new(key_window());
            let key_tab = STATE.with(|s| s.borrow().key_tab.clone());
            let quiet = !app_active();
            set_independent(ns, quiet);
            window.show();
            set_independent(ns, false);
            if ns.is_null() {
                ns = native();
            }
            STATE.with(|s| {
                let mut state = s.borrow_mut();
                if self.role == ROLE_TAB {
                    state.tabs.push(Tab { id: self.tab.clone(), serial: self.serial, window: window.clone(), view: browser_view.clone(), native: Native::new(ns), observer: None, url: String::new(), title: String::new(), loading: true, icon: String::new(), icon_url: String::new(), icon_done: false, bar: marks_bar.clone() });
                } else {
                    // Other developer tools (opened from the page itself) give their place to these ones.
                    if let Some(old) = state.tools.replace(Tools { window: window.clone(), view: browser_view.clone(), serial: self.serial, native: Native::new(ns), tab: self.tab.clone() }) {
                        let _: () = unsafe { msg_send![old.native.ptr(), orderOut: std::ptr::null_mut::<AnyObject>()] };
                        old.window.close();
                    }
                }
            });
            if self.role == ROLE_DEVTOOLS {
                tell(json!({ "type": "devtools", "tab": self.tab, "open": true }));
            }
            if marks_bar.is_some() {
                fill_bar(&self.tab);
            }
            // Its own key status is only the one `show` gave it: it says nothing of the user's keyboard.
            place_windows(ns);
            if self.role == ROLE_TAB {
                give_back_key(&before, ns, &self.tab, key_tab);
            }
        }

        /// Remembers the tab (or the developer tools, the side panel) that has the keyboard, so that it
        /// keeps it when the app comes back.
        fn on_window_activation_changed(&self, _window: Option<&mut Window>, active: c_int) {
            if self.role != ROLE_TAB && self.role != ROLE_DEVTOOLS && self.role != ROLE_SIDE {
                return;
            }
            if self.role == ROLE_SIDE && active != 0 && side_took_key() {
                return;
            }
            if active == 0 {
                // Whether the keyboard went to the deck or to another app is only known a moment later.
                post_delayed_task(ThreadId::UI, Some(&mut KeyLeft::new(self.tab.clone(), self.role)), 100);
                return;
            }
            let hidden = STATE.with(|s| {
                let mut state = s.borrow_mut();
                if self.role == ROLE_TAB {
                    state.key_tab = Some(self.tab.clone());
                    state.key_aux = None;
                } else {
                    state.key_aux = Some(self.role);
                }
                self.role == ROLE_TAB && state.shown.as_deref() != Some(self.tab.as_str())
            });
            // A tab that is not on show took the keyboard: Chromium may have brought it forward
            // (`popup.focus()`, a click on a notification of the page). Its own showing at creation is
            // over by the time this looks (see `Surfaced`).
            if hidden {
                post_delayed_task(ThreadId::UI, Some(&mut Surfaced::new(self.tab.clone())), 50);
            }
        }

        /// The first click on a page that is not the key window reaches the page (a link, a field).
        fn accepts_first_mouse(&self, _window: Option<&mut Window>) -> cef::State {
            cef::State::ENABLED
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            if self.role == ROLE_THEME {
                STATE.with(|s| s.borrow_mut().theme_page = None);
                theme_next();
                return;
            }
            if self.role == ROLE_SIDE {
                return side_destroyed(self.serial, &self.tab);
            }
            if self.role == ROLE_DEVTOOLS {
                let (mine, had_key) = STATE.with(|s| {
                    let mut state = s.borrow_mut();
                    let mine = state.tools.as_ref().is_some_and(|t| t.serial == self.serial);
                    let had_key = mine && state.key_aux == Some(ROLE_DEVTOOLS);
                    if mine {
                        state.tools = None;
                    }
                    if had_key {
                        state.key_aux = None;
                    }
                    (mine, had_key)
                });
                if mine {
                    // Closed from inside (F12, Cmd+W) while they had the keyboard: the page they inspected
                    // gets it back, as in Chrome.
                    if had_key {
                        aux_closed(Some(&self.tab));
                    }
                    tell(json!({ "type": "devtools", "tab": self.tab, "open": false }));
                    arrange();
                }
            } else {
                // Closed by Chromium itself: the tab leaves the list. `gone` already took it out otherwise.
                gone(self.serial);
            }
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 { 1 }
        fn can_resize(&self, _window: Option<&mut Window>) -> i32 { 0 }
        /// A tab asks its page first, as Chrome does: a page with unsaved changes shows "Leave site?"
        /// and the window waits. Chromium closes it once the page agrees; the user may keep the page.
        /// A tab the app took out of its list (`close_now`) closes at once.
        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            let serial = self.serial;
            let listed = STATE.with(|s| s.try_borrow().is_ok_and(|state| state.tabs.iter().any(|t| t.serial == serial)));
            if self.role != ROLE_TAB || !listed || QUITTING.load(Ordering::Relaxed) {
                return 1;
            }
            let Some(host) = self.browser_view.borrow().as_ref().and_then(|v| v.browser()).and_then(|b| b.host()) else { return 1 };
            let now = host.try_close_browser();
            if now != 0 {
                // The window goes now: its tab leaves the strip at once.
                later(move || { gone(serial); });
            }
            now
        }
        fn initial_bounds(&self, _window: Option<&mut Window>) -> Rect { Rect { x: 0, y: 0, width: 1100, height: 760 } }
        fn window_runtime_style(&self) -> RuntimeStyle { RuntimeStyle::CHROME }
    }
}

// ---------- Placing the windows ----------

/// Where a window goes, and whether the user sees it there.
type Spot = (NSRect, bool);

/// `rect`: where the window goes, and whether the user sees it there (a window that only paints for
/// a picture is transparent and takes no click). Only what changed is sent: Chromium closes its
/// pop-ups (saved passwords, menus) when their window moves or is ordered again.
unsafe fn set_on_screen(parent: *mut AnyObject, native: *mut AnyObject, rect: Option<(NSRect, bool)>) {
    if native.is_null() {
        return;
    }
    unsafe {
        let attached: *mut AnyObject = msg_send![native, parentWindow];
        let visible: bool = msg_send![native, isVisible];
        match rect {
            Some((rect, seen)) => {
                let frame: NSRect = msg_send![native, frame];
                if frame != rect {
                    let _: () = msg_send![native, setFrame: rect, display: true];
                }
                let alpha: f64 = if seen { 1.0 } else { 0.0 };
                let now: f64 = msg_send![native, alphaValue];
                if now != alpha {
                    let _: () = msg_send![native, setAlphaValue: alpha];
                }
                let ignores: bool = msg_send![native, ignoresMouseEvents];
                if ignores == seen {
                    let _: () = msg_send![native, setIgnoresMouseEvents: !seen];
                }
                if attached != parent || !visible {
                    // Attaching a window resets its level: Chromium's pop-ups are placed against it.
                    let level: isize = msg_send![native, level];
                    // NSWindowAbove = 1
                    let _: () = msg_send![parent, addChildWindow: native, ordered: 1isize];
                    let _: () = msg_send![native, setLevel: level];
                }
            }
            None => {
                if attached == parent {
                    let _: () = msg_send![parent, removeChildWindow: native];
                }
                if visible {
                    let _: () = msg_send![native, orderOut: std::ptr::null_mut::<AnyObject>()];
                }
            }
        }
    }
}

/// Puts the tab on show, and its developer tools, over their room; takes the other tabs off screen.
pub fn arrange() {
    place_windows(std::ptr::null_mut());
}

/// `arrange`, for the window `fresh` that was just shown (or null): the key status that showing gave it
/// says nothing of the user's keyboard, so the keyboard does not follow it off screen.
fn place_windows(fresh: *mut AnyObject) {
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    if parent.is_null() {
        return;
    }
    let plan: Vec<(Option<String>, Native, Option<Spot>)> = STATE.with(|s| {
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
            } else if state.peek.contains_key(&t.id) {
                // Its last room, or a plain one when no page was ever on show.
                Some((if w >= 80.0 && h >= 80.0 { page } else { NSRect::new(content.origin, NSSize::new(1100.0, 760.0)) }, false))
            } else {
                None
            }
        };
        // A window that Chromium has closed takes no message any more.
        let open = |w: &Window| w.is_closed() == 0;
        let mut plan: Vec<_> = state.tabs.iter().filter(|t| open(&t.window)).map(|t| (Some(t.id.clone()), t.native.clone(), place(t))).collect();
        if let Some(t) = state.tools.as_ref().filter(|t| open(&t.window)) {
            plan.push((None, t.native.clone(), tools.map(|r| (r, true))));
        }
        // The side panel shows beside the page, or alone over the room (a narrow window, an empty tab).
        if let Some(p) = state.side.as_ref().filter(|p| open(&p.window)) {
            let room = state.side_room.filter(|r| r[2] >= 80.0 && r[3] >= 80.0).map(|[x, y, w, h]| rect(x, y, w, h));
            plan.push((None, p.native.clone(), room.map(|r| (r, true))));
        }
        plan
    });
    // The deck is in the Dock or hidden (closed to the tray): no page may come on screen without it. The
    // pages already attached to it stay with it (they come back with it), the others wait out of
    // sight until it comes back (`deck_focused`, `show_window` place them again). A page that only
    // paints for a picture is transparent: it still paints.
    let away = deck_away(parent);
    let mut left: Option<String> = None;
    let mut lost = false;
    for (id, native, mut rect) in plan {
        if away && rect.is_some_and(|(_, seen)| seen) {
            let attached: *mut AnyObject = if native.ptr().is_null() { std::ptr::null_mut() } else { unsafe { msg_send![native.ptr(), parentWindow] } };
            if attached == parent {
                continue;
            }
            rect = None;
        }
        if rect.is_none() && native.ptr() != fresh && is_key(native.ptr()) {
            lost |= id.is_none();
            left = id.clone();
        }
        let back = rect.is_some_and(|(_, seen)| seen) && !native.ptr().is_null() && !unsafe { msg_send![native.ptr(), isVisible] };
        unsafe { set_on_screen(parent, native.ptr(), rect) };
        if back {
            // Chromium keeps a window that comes back transparent until it has drawn it, and does not
            // always draw it: the tab on show (or the side panel, the developer tools: no id) gets its
            // opacity back once Chromium is done.
            for ms in [80, 400] {
                post_delayed_task(ThreadId::UI, Some(&mut Opaque::new(id.clone().unwrap_or_default())), ms);
            }
        }
    }
    // Out of sight, the keyboard waits: activating a page would bring it on screen alone.
    if away {
        return;
    }
    if let Some(id) = left {
        key_left(parent, &id);
    } else if lost {
        // The developer tools or the side panel had the keyboard and went: the deck takes it.
        let _: () = unsafe { msg_send![parent, makeKeyWindow] };
    }
    take_focus();
}

// ---------- The keyboard ----------

/// How long a new tab may take to come on show and still take the keyboard (a new profile is slow).
const NEW_TAB_WAIT: u64 = 10;
/// How long a page covered by a dialog of the deck gets the keyboard back when it comes back.
const COVERED_WAIT: u64 = 120;

fn ns_app() -> *mut AnyObject {
    unsafe { msg_send![objc2::class!(NSApplication), sharedApplication] }
}

/// The deck window `parent` is in the Dock, or hidden (closed to the tray).
fn deck_away(parent: *mut AnyObject) -> bool {
    unsafe {
        let visible: bool = msg_send![parent, isVisible];
        let mini: bool = msg_send![parent, isMiniaturized];
        !visible || mini
    }
}

/// The app is in front of the others.
fn app_active() -> bool {
    unsafe { msg_send![ns_app(), isActive] }
}

/// The window of the app that has the keyboard (null when there is none).
fn key_window() -> *mut AnyObject {
    unsafe { msg_send![ns_app(), keyWindow] }
}

fn is_key(native: *mut AnyObject) -> bool {
    !native.is_null() && unsafe { msg_send![native, isKeyWindow] }
}

/// A Chromium window that is shown while another app is in front must not bring this app forward
/// (Chromium only skips that for a window "independent" of the app's activation).
fn set_independent(native: *mut AnyObject, on: bool) {
    if native.is_null() {
        return;
    }
    unsafe {
        let known: bool = msg_send![native, respondsToSelector: objc2::sel!(setActivationIndependence:)];
        if known {
            let _: () = msg_send![native, setActivationIndependence: on];
        }
    }
}

/// The tab `tab` (or the next tab on show) takes the keyboard once it is on show, within `secs` seconds.
fn want_focus(tab: Option<&str>, aim: Aim, secs: u64) {
    let until = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    STATE.with(|s| s.borrow_mut().focus = Some(Wish { tab: tab.map(String::from), base: tab.map(|t| base_of(t).to_string()), aim, until }));
}

/// The next tab on show of `base` takes the keyboard, within `secs` seconds: a page of another
/// session or organization that comes on show meanwhile does not.
fn want_focus_in(base: &str, aim: Aim, secs: u64) {
    let until = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    STATE.with(|s| s.borrow_mut().focus = Some(Wish { tab: None, base: Some(base.to_string()), aim, until }));
}

/// The developer tools or the side panel had the keyboard and close: the page `tab` gets it back, as
/// in Chrome (the next tab on show of its session when `tab` itself is gone).
fn aux_closed(tab: Option<&str>) {
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    // Forgotten first: the deck that becomes the key window below must not give the keyboard back to
    // the window that goes (`deck_focused`, `refocus`).
    STATE.with(|s| s.borrow_mut().key_aux = None);
    // The keyboard does not stay on a window that goes.
    if !parent.is_null() && app_active() {
        let _: () = unsafe { msg_send![parent, makeKeyWindow] };
    }
    match tab {
        Some(tab) if exists(tab) => want_focus(Some(tab), Aim::Page, NEW_TAB_WAIT),
        Some(tab) => want_focus_in(base_of(tab), Aim::Chosen, NEW_TAB_WAIT),
        None => {}
    }
}

/// A new tab that is not on show has made itself the key window and was taken off screen: the
/// window that had the keyboard before gets it back, and so does the tab that had it (`key_tab`).
fn give_back_key(before: &Native, ns: *mut AnyObject, tab: &str, key_tab: Option<String>) {
    let shown = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let shown = state.shown.as_deref() == Some(tab);
        if !shown {
            state.key_tab = key_tab;
        }
        shown
    });
    let before = before.ptr();
    if shown || before.is_null() || before == ns || !app_active() {
        return;
    }
    let visible: bool = unsafe { msg_send![before, isVisible] };
    if visible && !is_key(before) {
        let _: () = unsafe { msg_send![before, makeKeyWindow] };
    }
}

/// The page `id` had the keyboard and went off screen. Another tab on show takes it, as in Chrome;
/// otherwise a dialog of the deck covers the page: the deck has the keyboard, and the page gets it
/// back when it comes back.
fn key_left(parent: *mut AnyObject, id: &str) {
    let shown = STATE.with(|s| s.borrow().shown.clone());
    // A tab that was just opened already knows what takes the keyboard in it.
    let waiting = STATE.with(|s| s.borrow().focus.as_ref().is_some_and(|w| w.until > std::time::Instant::now()));
    match shown.filter(|next| next != id) {
        Some(_) if waiting => {}
        Some(next) => want_focus(Some(&next), Aim::Chosen, NEW_TAB_WAIT),
        // No page on show, or its room is too small to show it.
        None => {
            want_focus(Some(id), Aim::Back, COVERED_WAIT);
            let _: () = unsafe { msg_send![parent, makeKeyWindow] };
        }
    }
}

/// Fulfils the wish of `want_focus` once its tab exists and is on show (and the deck is on screen).
fn take_focus() {
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    // A menu of the bar is open: making a window key would close it. The wish waits for it to close.
    if parent.is_null() || deck_away(parent) || menu_open() {
        return;
    }
    let ready = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let wish = state.focus.clone()?;
        if std::time::Instant::now() > wish.until {
            state.focus = None;
            return None;
        }
        let [_, _, w, h] = state.room;
        let shown = state.shown.clone().filter(|_| w >= 80.0 && h >= 80.0)?;
        if wish.tab.as_ref().is_some_and(|t| *t != shown) || wish.base.as_deref().is_some_and(|b| b != base_of(&shown)) {
            return None;
        }
        let tab = state.tabs.iter().find(|t| t.id == shown)?;
        let aim = match wish.aim {
            // A new tab on its way to its first address: its page takes the keyboard, not its address field.
            Aim::Chosen if (tab.url.is_empty() || tab.url == "about:blank") && !first_pending(tab.browser_id()) => Aim::Address,
            Aim::Chosen => Aim::Page,
            aim => aim,
        };
        Some((tab.window.clone(), tab.view.clone(), tab.native.clone(), aim, tab.loading))
    });
    let Some((window, view, native, aim, loading)) = ready else { return };
    // The first load of an empty tab gives the keyboard to its page: the address field takes it back
    // once the load is over (`PageLoad` asks again).
    if focus_tab(&window, &view, &native, aim) && !(aim == Aim::Address && loading) {
        STATE.with(|s| s.borrow_mut().focus = None);
    }
}

/// Gives the keyboard to a tab on show. Never brings the app to the front: while another app is in
/// front, the tab only becomes the window that gets the keyboard when the app comes back. False
/// when the page is not ready yet (the wish holds, a later placement tries again).
fn focus_tab(window: &Window, view: &BrowserView, native: &Native, aim: Aim) -> bool {
    if window.is_closed() != 0 {
        return true;
    }
    let host = view.browser().and_then(|b| b.host());
    if aim == Aim::Address && host.is_none() {
        return false;
    }
    if app_active() {
        window.activate();
    } else if !native.ptr().is_null() {
        let _: () = unsafe { msg_send![native.ptr(), makeKeyWindow] };
    }
    match (aim, host) {
        (Aim::Address, Some(_)) => {
            if !focus_address(native.ptr()) {
                view.request_focus();
            }
        }
        (Aim::Page, _) => view.request_focus(),
        _ => {}
    }
    true
}

/// The address field of a tab takes the keyboard, its text selected, as after Cmd+L in Chrome.
/// Chrome's command for it (IDC_FOCUS_LOCATION) does not reach the toolbar that CEF gives a tab: the
/// field is found in the accessibility tree of the window, before the page (the toolbar is its first
/// child, and the tree of the page is never entered). False when the window has no such field.
fn focus_address(native: *mut AnyObject) -> bool {
    unsafe fn text(o: *mut AnyObject) -> String {
        if o.is_null() {
            return String::new();
        }
        let p: *const std::ffi::c_char = unsafe { msg_send![o, UTF8String] };
        if p.is_null() { String::new() } else { unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned() }
    }
    unsafe fn find(el: *mut AnyObject, depth: u32) -> *mut AnyObject {
        let none = std::ptr::null_mut();
        if el.is_null() || depth > 30 {
            return none;
        }
        let known: bool = unsafe { msg_send![el, respondsToSelector: objc2::sel!(accessibilityRole)] };
        if !known {
            return none;
        }
        let role = unsafe { text(msg_send![el, accessibilityRole]) };
        match role.as_str() {
            "AXWebArea" => return none,
            "AXTextField" => return el,
            _ => {}
        }
        let kids: *mut AnyObject = unsafe { msg_send![el, accessibilityChildren] };
        if kids.is_null() {
            return none;
        }
        let count: usize = unsafe { msg_send![kids, count] };
        for i in 0..count {
            let kid: *mut AnyObject = unsafe { msg_send![kids, objectAtIndex: i] };
            let found = unsafe { find(kid, depth + 1) };
            if !found.is_null() {
                return found;
            }
        }
        none
    }
    if native.is_null() {
        return false;
    }
    unsafe {
        let field = find(native, 0);
        if field.is_null() {
            return false;
        }
        let _: () = msg_send![field, setAccessibilityFocused: true];
        let value: *mut AnyObject = msg_send![field, accessibilityValue];
        let length: usize = if value.is_null() { 0 } else { msg_send![value, length] };
        let _: () = msg_send![field, setAccessibilitySelectedTextRange: objc2_foundation::NSRange::new(0, length)];
    }
    true
}

/// The app comes back to the front (Dock, tray, a second launch) and made its own window the key
/// window: the developer tools or the side panel that had the keyboard take it back, else the page on
/// show that had it.
pub fn refocus() {
    if menu_open() {
        return;
    }
    let aux: Option<(Window, BrowserView, Native)> = STATE.with(|s| {
        let state = s.borrow();
        match state.key_aux {
            // Only while they are in their room: activating a window out of its room shows it on its own.
            Some(ROLE_DEVTOOLS) => state.tools.as_ref().filter(|t| state.tools_room.is_some() && state.shown.as_ref() == Some(&t.tab)).map(|t| (t.window.clone(), t.view.clone(), t.native.clone())),
            Some(ROLE_SIDE) => state.side.as_ref().filter(|_| state.side_room.is_some()).map(|p| (p.window.clone(), p.view.clone(), p.native.clone())),
            _ => None,
        }
    });
    if let Some((window, view, native)) = aux.filter(|(w, _, _)| w.is_closed() == 0) {
        if app_active() {
            window.activate();
        } else if !native.ptr().is_null() {
            let _: () = unsafe { msg_send![native.ptr(), makeKeyWindow] };
        }
        view.request_focus();
        return;
    }
    let tab = STATE.with(|s| {
        let state = s.borrow();
        state.key_tab.clone().filter(|k| state.shown.as_ref() == Some(k))
    });
    if let Some(id) = tab {
        want_focus(Some(&id), Aim::Back, 1);
        take_focus();
    }
}

/// The deck window became the key window (it comes back from the Dock, the app comes back to the
/// front, a click on its title bar). The pages go back to their places, and what had the keyboard in
/// the browser takes it back, unless the user clicked the deck itself (its tabs, a button: the deck
/// keeps the keyboard). A click on the title bar may start a drag: the page takes the keyboard once
/// the button is up.
pub fn deck_focused() {
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    if parent.is_null() {
        return;
    }
    arrange();
    // A button pressed over the deck window: in its content (the deck itself), or on its title bar.
    // The mouse is read where it is now: the event that made the deck the key window may be gone.
    let (inside, title) = unsafe {
        let pressed: usize = msg_send![objc2::class!(NSEvent), pressedMouseButtons];
        let event: *mut AnyObject = msg_send![ns_app(), currentEvent];
        let kind: usize = if event.is_null() { 0 } else { msg_send![event, type] };
        // NSEventTypeLeftMouseDown, RightMouseDown, OtherMouseDown.
        let down = matches!(kind, 1 | 3 | 25);
        if pressed == 0 && !down {
            (false, false)
        } else {
            let at: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];
            let frame: NSRect = msg_send![parent, frame];
            let content: NSRect = msg_send![parent, contentRectForFrameRect: frame];
            let within = |r: NSRect| at.x >= r.origin.x && at.y >= r.origin.y && at.x < r.origin.x + r.size.width && at.y < r.origin.y + r.size.height;
            (within(content), !within(content) && within(frame))
        }
    };
    if inside {
        return;
    }
    if title {
        // `KeyLeft` forgets the tab while the deck holds the keyboard: it is kept here.
        if let Some(tab) = STATE.with(|s| s.borrow().key_tab.clone()) {
            post_delayed_task(ThreadId::UI, Some(&mut AfterDrag::new(tab, 0)), 100);
        }
        return;
    }
    refocus();
}

wrap_task! {
    struct AfterDrag {
        tab: String,
        tries: u32,
    }

    impl Task {
        /// The user pressed the title bar of the deck while the page `tab` had the keyboard: once the
        /// button is up (the drag is over), the page takes it back, unless the keyboard went elsewhere.
        fn execute(&self) {
            let pressed: usize = unsafe { msg_send![objc2::class!(NSEvent), pressedMouseButtons] };
            if pressed != 0 && self.tries < 300 {
                post_delayed_task(ThreadId::UI, Some(&mut AfterDrag::new(self.tab.clone(), self.tries + 1)), 100);
                return;
            }
            let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
            if parent.is_null() || !app_active() || key_window() != parent {
                return;
            }
            let shown = STATE.with(|s| s.borrow().shown.clone());
            if shown.as_deref() == Some(self.tab.as_str()) {
                STATE.with(|s| s.borrow_mut().key_tab = Some(self.tab.clone()));
                want_focus(Some(&self.tab), Aim::Back, 1);
                take_focus();
            }
        }
    }
}

wrap_task! {
    struct Surfaced {
        tab: String,
    }

    impl Task {
        /// The tab `tab`, not on show, took the keyboard a moment ago. When Chromium brought its window
        /// forward (out of the deck, the view on another tab), the view shows that tab, as Chrome does,
        /// and the window goes back to its place. A tab that opens is already out of sight by now.
        fn execute(&self) {
            let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
            let native = STATE.with(|s| {
                let state = s.borrow();
                let hidden = state.shown.as_deref() != Some(self.tab.as_str()) && !state.peek.contains_key(&self.tab);
                state.tabs.iter().find(|t| t.id == self.tab && hidden).map(|t| t.native.clone())
            });
            let Some(native) = native.filter(|n| !n.ptr().is_null() && !parent.is_null()) else { return };
            let (visible, attached): (bool, *mut AnyObject) = unsafe { (msg_send![native.ptr(), isVisible], msg_send![native.ptr(), parentWindow]) };
            if !visible || attached == parent {
                return;
            }
            want_focus(Some(&self.tab), Aim::Back, NEW_TAB_WAIT);
            tell(json!({ "type": "select", "tab": self.tab, "surfaced": true }));
            arrange();
        }
    }
}

wrap_task! {
    struct Opaque {
        tab: String,
    }

    impl Task {
        /// The tab `tab`, still on show, is seen (see `place_windows`); with no tab, the side panel and
        /// the developer tools that are in their room.
        fn execute(&self) {
            let natives: Vec<Native> = STATE.with(|s| {
                let state = s.borrow();
                if self.tab.is_empty() {
                    state.side.as_ref().map(|p| p.native.clone()).into_iter().chain(state.tools.as_ref().map(|t| t.native.clone())).collect()
                } else {
                    state.tabs.iter().find(|t| t.id == self.tab && state.shown.as_ref() == Some(&t.id)).map(|t| t.native.clone()).into_iter().collect()
                }
            });
            for ns in natives.iter().map(|n| n.ptr()).filter(|p| !p.is_null()) {
                let (visible, alpha, ignores): (bool, f64, bool) = unsafe { (msg_send![ns, isVisible], msg_send![ns, alphaValue], msg_send![ns, ignoresMouseEvents]) };
                if visible && !ignores && alpha < 1.0 {
                    let _: () = unsafe { msg_send![ns, setAlphaValue: 1.0f64] };
                }
            }
        }
    }
}

wrap_task! {
    struct KeyLeft {
        tab: String,
        role: i32,
    }

    impl Task {
        /// The tab `tab` (or the developer tools, the side panel: `role`) lost the keyboard a moment
        /// ago: when the deck has it now (not another app), it no longer takes it back when the app
        /// comes to the front.
        fn execute(&self) {
            let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
            if parent.is_null() || !app_active() || key_window() != parent {
                return;
            }
            STATE.with(|s| {
                let mut state = s.borrow_mut();
                if self.role != ROLE_TAB {
                    if state.key_aux == Some(self.role) {
                        state.key_aux = None;
                    }
                } else if state.key_tab.as_deref() == Some(self.tab.as_str()) {
                    state.key_tab = None;
                }
            });
        }
    }
}

// ---------- Tabs ----------

fn exists(id: &str) -> bool {
    STATE.with(|s| s.borrow().tabs.iter().any(|t| t.id == id))
}

/// Opens the tab `id` in the profile of its organization. False when its organization is not known
/// (a page never opens in a profile that is not its organization's), or when its profile did not open.
fn open_tab(id: &str, url: &str) -> bool {
    let Some(org) = org_of(base_of(id)) else { return false };
    let (tab, url) = (id.to_string(), url.to_string());
    with_profile(&org, move |context| {
        let mut delegate = PageView::new(true);
        let mut client = PageClient::new(0);
        let view = browser_view_create(Some(&mut client), None, Some(&BrowserSettings::default()), None, Some(context), Some(&mut delegate));
        let mut window = AttachedWindow::new(RefCell::new(view), ROLE_TAB, tab, NEXT_WINDOW.fetch_add(1, Ordering::Relaxed), url);
        window_create_top_level(Some(&mut window));
    });
    // The page waits for the profile: it is told if the profile never comes (`profile_failed`).
    let made = STATE.with(|s| match s.borrow_mut().profiles.get_mut(&org) {
        Some(profile) => {
            if profile.context.is_none() {
                profile.tabs.push(id.to_string());
            }
            true
        }
        None => false,
    });
    if !made {
        tell(json!({ "type": "profile-failed", "tab": id }));
    }
    made
}

/// Closes the developer tools. When they had the keyboard (F12 typed in them), the page they inspect
/// gets it back, as in Chrome.
fn close_tools() {
    if let Some((window, native, tab)) = STATE.with(|s| s.borrow().tools.as_ref().map(|t| (t.window.clone(), t.native.clone(), t.tab.clone()))) {
        let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
        if !parent.is_null() && window.is_closed() == 0 {
            if is_key(native.ptr()) {
                aux_closed(Some(&tab));
            }
            unsafe { set_on_screen(parent, native.ptr(), None) };
        }
        window.close();
    }
}

/// The user closes the tab `id` (Cmd+W, its X in the strip). The page may ask first ("Leave site?"),
/// as in Chrome: its window asks it (`can_close`), and the tab goes once the page has closed (`gone`).
/// When the user keeps the page, the tab stays.
fn close(id: &str) {
    let window = STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == id).map(|t| t.window.clone()));
    match window {
        Some(window) if window.is_closed() == 0 => window.close(),
        Some(_) => close_now(id),
        // No page: the interface forgets the tab all the same.
        None => tell(json!({ "type": "closed", "tab": id })),
    }
}

/// Closes the tab `id` at once, without asking its page: Claude closed it, or its session or its
/// organization is gone.
fn close_now(id: &str) {
    let serial = STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == id).map(|t| t.serial));
    if let Some(window) = serial.and_then(gone) {
        // Out of the list first: its window does not ask the page (`can_close`).
        window.close();
    }
}

/// The tab of the window `serial` leaves the app: its page closed, or is closing. Returns its window
/// (Chromium may still be closing it). Nothing when the tab already left.
fn gone(serial: usize) -> Option<Window> {
    let (tab, tools) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let tab = state.tabs.iter().position(|t| t.serial == serial).map(|i| state.tabs.remove(i))?;
        if state.shown.as_deref() == Some(tab.id.as_str()) {
            state.shown = None;
        }
        state.peek.remove(&tab.id);
        let tools = state.tools.as_ref().is_some_and(|t| t.tab == tab.id);
        Some((tab, tools))
    })?;
    let id = tab.id.as_str();
    remember_closed(id, &tab.url);
    if tools {
        close_tools();
    }
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    if !parent.is_null() && tab.window.is_closed() == 0 {
        // The page had the keyboard (Cmd+W): the tab of the same view that comes on show next takes
        // it, as in Chrome. Not a page of another view: the user did not choose it.
        if is_key(tab.native.ptr()) {
            want_focus_in(base_of(id), Aim::Chosen, NEW_TAB_WAIT);
            let _: () = unsafe { msg_send![parent, makeKeyWindow] };
        }
        unsafe { set_on_screen(parent, tab.native.ptr(), None) };
    }
    tell(json!({ "type": "closed", "tab": id }));
    arrange();
    Some(tab.window)
}

/// Closes the tab `id` and its other tabs ("<id>~2" …): the session or the organization is gone.
fn close_all_of(base: &str) {
    if STATE.with(|s| s.borrow().side.as_ref().is_some_and(|p| p.base == base)) {
        side_close();
    }
    let ids: Vec<String> = STATE.with(|s| s.borrow().tabs.iter().filter(|t| base_of(&t.id) == base).map(|t| t.id.clone()).collect());
    for id in ids {
        close_now(&id);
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

// ---------- The side panel ----------
//
// Chrome shows its side panel only in its own windows, never in a tab of the app (a pop-up window to
// it). The app has its own: a page without a toolbar, in an attached window of its own at the right of
// the tab on show, as the developer tools sit beside it. It shows the bookmarks, the history, or the side
// panel of an extension (`side_panel.default_path` of its manifest), in the profile of the organization.
// The interface gives its room, and keeps for each organization whether it is open, what it shows and
// its width.

/// The side panel: its window, its page, the organization whose profile runs it, the session or
/// organization whose tabs its links open in, and the page it shows.
struct Side {
    window: Window,
    view: BrowserView,
    serial: usize,
    native: Native,
    org: String,
    base: String,
    home: String,
    /// When its window came, and whether the user asked it for the keyboard (see `side_took_key`).
    born: std::time::Instant,
    asked: bool,
}

/// The side panel that the interface wants: `url` for the tabs of `base`. `focus`: the user opened
/// it, it takes the keyboard.
#[derive(Clone)]
struct SideWant {
    base: String,
    url: String,
    focus: bool,
}

/// How long the window of a side panel may take to come before the app makes another one.
const SIDE_WAIT: u64 = 10;
/// The largest icon of an extension that the interface gets (bytes).
const SIDE_ICON_MAX: u64 = 256 << 10;

/// A page that the side panel may show: the bookmarks, the history, or a page of an extension.
fn is_side_page(url: &str) -> bool {
    let extension = url.strip_prefix("chrome-extension://").and_then(|rest| rest.split('/').next());
    matches!(url, "chrome://bookmarks/" | "chrome://history/") || extension.is_some_and(|id| id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)))
}

/// Chrome's history and bookmarks pages are made for a tab: in the side panel, a style lets their
/// lists narrow to its width (`side_fit.js`).
const SIDE_FIT: &str = include_str!("side_fit.js");

fn side_fit(browser: Option<&mut Browser>) {
    let Some(frame) = browser.and_then(|b| b.main_frame()) else { return };
    let url = CefString::from(&frame.url()).to_string();
    if url.starts_with("chrome://bookmarks/") || url.starts_with("chrome://history/") {
        frame.execute_java_script(Some(&CefString::from(SIDE_FIT)), Some(&CefString::from(url.as_str())), 0);
    }
}

/// The colors of the deck for Chrome's bookmarks and history pages (`side_theme.css`, a template whose
/// `$name` are colors of the deck), and the script that gives that style to a page (`page_theme.js`).
const SIDE_THEME: &str = include_str!("side_theme.css");
const PAGE_THEME: &str = include_str!("page_theme.js");

/// Chrome's bookmarks and history pages take no Chrome theme: in a tab or in the side panel, they take
/// the colors of the organization from a style of their own. Run at each load, and when the colors change.
fn page_theme(frame: &Frame) {
    if frame.is_main() == 0 {
        return;
    }
    let url = CefString::from(&frame.url()).to_string();
    if !is_themed_page(&url) {
        return;
    }
    let css = STATE.with(|s| s.borrow().page_css.clone());
    if css.is_empty() {
        return;
    }
    let code = format!("({PAGE_THEME})({});", Json::String(css));
    frame.execute_java_script(Some(&CefString::from(code.as_str())), Some(&CefString::from(url.as_str())), 0);
}

/// Chrome's bookmarks and history pages, which take the colors of the organization.
fn is_themed_page(url: &str) -> bool {
    ["chrome://bookmarks", "chrome://history"].iter().any(|page| url.strip_prefix(page).is_some_and(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#'])))
}

/// The same style, as each of these pages starts, before it paints. A page that joined (`join_theme`)
/// runs this script at the start of each of its documents.
fn early_theme(css: &str) -> String {
    format!(
        "(() => {{ if (/^chrome:\\/\\/(bookmarks|history)([\\/?#]|$)/.test(location.href)) ({PAGE_THEME})({}); }})();",
        Json::String(css.to_string())
    )
}

/// Sends the page `host` the script that gives these pages the style before they paint (`css`, the
/// colors now). Through DevTools: Chromium runs such a script only while the page domain is on.
fn send_early_theme(host: &BrowserHost, enable: bool, css: &str) {
    let script = ("Page.addScriptToEvaluateOnNewDocument", json!({ "source": early_theme(css) }));
    for (method, params) in [("Page.enable", json!({}))].into_iter().filter(|_| enable).chain([script]) {
        let body = json!({ "id": NEXT_MESSAGE.fetch_add(1, Ordering::Relaxed), "method": method, "params": params }).to_string();
        host.send_dev_tools_message(Some(body.as_bytes()));
    }
}

/// The page `browser` goes to Chrome's bookmarks or history page: from now on, each of its documents
/// starts with the style (see `themed`). True when it joins now.
fn join_theme(browser: Option<&mut Browser>) -> bool {
    let Some(browser) = browser else { return false };
    let id = browser.identifier();
    let Some(host) = browser.host() else { return false };
    let css = STATE.with(|s| {
        let mut state = s.borrow_mut();
        (!state.page_css.is_empty() && state.themed.insert(id)).then(|| state.page_css.clone())
    });
    let Some(css) = css else { return false };
    send_early_theme(&host, true, &css);
    true
}

/// The style of `side_theme.css` for these colors of the deck (`colors`: "#rrggbb" by name).
fn page_css(dark: bool, colors: &HashMap<String, String>) -> String {
    let hex = |name: &str| colors.get(name).filter(|c| c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit())).cloned();
    let (Some(deck), Some(text), Some(muted), Some(accent)) = (hex("deck"), hex("text"), hex("muted"), hex("accent")) else { return String::new() };
    let deck2 = hex("deck2").unwrap_or_else(|| deck.clone());
    let line = hex("line").unwrap_or_else(|| muted.clone());
    let values = [
        ("onaccent", hex("on-accent").unwrap_or_else(|| deck.clone())),
        ("sunken", hex("sunken").unwrap_or_else(|| deck.clone())),
        ("faint", hex("faint").unwrap_or_else(|| muted.clone())),
        ("line2", hex("line2").unwrap_or_else(|| line.clone())),
        ("err", hex("err").unwrap_or_else(|| if dark { "#ff6f92" } else { "#d93a5b" }.to_string())),
        ("scheme", if dark { "dark" } else { "light" }.to_string()),
        ("accent", accent),
        ("deck2", deck2),
        ("muted", muted),
        ("line", line),
        ("text", text),
        ("deck", deck),
    ];
    // The longer names first: "$deck2" is not "$deck" followed by "2".
    values.iter().fold(SIDE_THEME.to_string(), |css, (name, value)| css.replace(&format!("${name}"), value))
}

/// The origin of an address: "chrome://history", "chrome-extension://<id>", "https://example.com".
fn side_origin(url: &str) -> &str {
    let start = url.find("://").map_or(0, |i| i + 3);
    url[start..].find(['/', '?', '#']).map_or(url, |end| &url[..start + end])
}

/// When `browser` is the page of the side panel: the tab where its links open. It is the tab of its
/// session or organization that was on show last, else the first one.
fn side_from(browser: Option<&mut Browser>) -> Option<String> {
    let id = browser?.identifier();
    STATE.with(|s| {
        let state = s.borrow();
        let side = state.side.as_ref().filter(|p| p.view.browser().is_some_and(|b| b.identifier() == id))?;
        Some(side_tab(&state, side))
    })
}

fn side_tab(state: &State, side: &Side) -> String {
    // The tab of the view, even an empty one: a link of the panel never replaces the page of another tab.
    let last = state.current.as_ref().or(state.shown.as_ref()).unwrap_or(&state.last);
    if base_of(last) == side.base { last.clone() } else { side.base.clone() }
}

/// Shows `url` in the side panel for the tabs of `base`: in the panel already open in the same
/// profile, or in a new one.
fn side_open(base: &str, url: &str, focus: bool) {
    let Some(org) = org_of(base) else { return };
    let now = std::time::Instant::now();
    let (open, making) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.side_want = Some(SideWant { base: base.to_string(), url: url.to_string(), focus });
        let making = state.side_making.as_ref().is_some_and(|(_, since)| now.duration_since(*since).as_secs() < SIDE_WAIT);
        let open = state.side.as_mut().filter(|p| p.org == org && p.window.is_closed() == 0).map(|p| {
            p.base = base.to_string();
            p.asked |= focus;
            let moved = p.home != url;
            p.home = url.to_string();
            (p.window.clone(), p.view.clone(), moved)
        });
        (open, making)
    });
    if let Some((window, view, moved)) = open {
        if let Some(frame) = view.browser().and_then(|b| b.main_frame()).filter(|_| moved) {
            frame.load_url(Some(&CefString::from(url)));
        }
        arrange();
        if focus {
            side_focus(&window, &view);
        }
        return;
    }
    side_close_window();
    // A window is on its way: it takes what is wanted when it comes (`side_created`).
    if making {
        return;
    }
    STATE.with(|s| s.borrow_mut().side_making = Some((org.clone(), now)));
    let (name, url) = (org.clone(), url.to_string());
    with_profile(&org, move |context| {
        let mut delegate = PageView::new(false);
        let mut client = PageClient::new(0);
        let view = browser_view_create(Some(&mut client), None, Some(&BrowserSettings::default()), None, Some(context), Some(&mut delegate));
        let mut window = AttachedWindow::new(RefCell::new(view), ROLE_SIDE, name, NEXT_WINDOW.fetch_add(1, Ordering::Relaxed), url);
        window_create_top_level(Some(&mut window));
    });
}

/// The window of the side panel of `org` exists. It shows what the interface wants by now; it goes
/// when the interface wants no panel, or the panel of another organization (which then comes).
fn side_created(window: &Window, view: &BrowserView, serial: usize, org: &str, url: &str) {
    let want = STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.side_making = None;
        state.side_want.clone()
    });
    let Some(want) = want.filter(|w| org_of(&w.base).as_deref() == Some(org)) else {
        window.close();
        if let Some(w) = STATE.with(|s| s.borrow().side_want.clone()) {
            later(move || side_open(&w.base, &w.url, w.focus));
        }
        return;
    };
    // After the address the window was made with (`LoadStart`, already on its way).
    if want.url != url {
        post_task(ThreadId::UI, Some(&mut LoadStart::new(view.clone(), want.url.clone(), 0)));
    }
    // Shown once so that Chromium paints it, out of sight until `arrange` puts it in its room.
    let native = || -> *mut AnyObject { unsafe { msg_send![window.window_handle() as *mut AnyObject, window] } };
    let mut ns = native();
    if !ns.is_null() {
        let _: () = unsafe { msg_send![ns, setAlphaValue: 0.0f64] };
    }
    let before = Native::new(key_window());
    set_independent(ns, !app_active());
    window.show();
    set_independent(ns, false);
    if ns.is_null() {
        ns = native();
    }
    let bar = STATE.with(|s| s.borrow().bar);
    if bar != 0 {
        window.set_background_color(bar);
    }
    let side = Side { window: window.clone(), view: view.clone(), serial, native: Native::new(ns), org: org.to_string(), base: want.base, home: want.url, born: std::time::Instant::now(), asked: want.focus };
    STATE.with(|s| s.borrow_mut().side = Some(side));
    tell(json!({ "type": "side", "org": org, "open": true }));
    place_windows(ns);
    if want.focus {
        side_focus(window, view);
    } else if app_active() && is_key(ns) {
        // Opened with the view, not by the user: the keyboard stays where it was.
        let before = before.ptr();
        if !before.is_null() && before != ns {
            let _: () = unsafe { msg_send![before, makeKeyWindow] };
        }
    }
}

/// The side panel that just came took the keyboard by itself (Chromium activates the window of its
/// page once loaded): the keyboard goes back where it was, unless the user clicked the panel or asked
/// for it. That is the page on show when it had it, else the deck (the view put it there: the address
/// field of an empty tab). True when it was given back.
fn side_took_key() -> bool {
    let fresh = STATE.with(|s| s.borrow().side.as_ref().is_some_and(|p| !p.asked && p.born.elapsed() < std::time::Duration::from_secs(3)));
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    if !fresh || parent.is_null() || !app_active() {
        return false;
    }
    let user = unsafe {
        let pressed: usize = msg_send![objc2::class!(NSEvent), pressedMouseButtons];
        let event: *mut AnyObject = msg_send![ns_app(), currentEvent];
        let kind: usize = if event.is_null() { 0 } else { msg_send![event, type] };
        // NSEventTypeLeftMouseDown, RightMouseDown, OtherMouseDown, KeyDown.
        pressed != 0 || matches!(kind, 1 | 3 | 25 | 10)
    };
    if user {
        STATE.with(|s| {
            if let Some(p) = s.borrow_mut().side.as_mut() {
                p.asked = true;
            }
        });
        return false;
    }
    if deck_away(parent) || menu_open() {
        return false;
    }
    // `key_tab` is the tab whose page had the keyboard (it is forgotten when the deck takes it).
    let page = STATE.with(|s| {
        let state = s.borrow();
        state.key_tab.clone().filter(|k| state.shown.as_ref() == Some(k) && state.tabs.iter().any(|t| &t.id == k))
    });
    match page {
        Some(tab) => want_focus(Some(&tab), Aim::Back, 1),
        None => {
            let _: () = unsafe { msg_send![parent, makeKeyWindow] };
        }
    }
    later(take_focus);
    true
}

/// The side panel takes the keyboard, once it is in its room (activating a window out of its room
/// would show it on its own).
fn side_focus(window: &Window, view: &BrowserView) {
    let placed = STATE.with(|s| s.borrow().side_room.is_some());
    if placed && app_active() && window.is_closed() == 0 {
        window.activate();
        view.request_focus();
    }
}

/// Takes the window of the side panel away. When it had the keyboard, the page beside it gets it back.
fn side_close_window() {
    let Some(side) = STATE.with(|s| s.borrow_mut().side.take()) else { return };
    let parent = PARENT.load(Ordering::Relaxed) as *mut AnyObject;
    if !parent.is_null() && side.window.is_closed() == 0 {
        if is_key(side.native.ptr()) {
            let _: () = unsafe { msg_send![parent, makeKeyWindow] };
            if let Some(shown) = STATE.with(|s| s.borrow().shown.clone()) {
                want_focus(Some(&shown), Aim::Chosen, NEW_TAB_WAIT);
            }
        }
        unsafe { set_on_screen(parent, side.native.ptr(), None) };
    }
    side.window.close();
}

/// The interface closes the side panel.
fn side_close() {
    STATE.with(|s| s.borrow_mut().side_want = None);
    side_close_window();
    arrange();
}

/// The user closed the side panel from inside it (Cmd+W): the interface hears it.
fn side_closed() {
    let org = STATE.with(|s| s.borrow().side.as_ref().map(|p| p.org.clone()));
    side_close();
    if let Some(org) = org {
        tell(json!({ "type": "side", "org": org, "open": false }));
    }
}

/// Chromium closed the window of the side panel (its page called `window.close()`).
fn side_destroyed(serial: usize, org: &str) {
    let (mine, had_key, shown) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        let mine = state.side.as_ref().is_some_and(|p| p.serial == serial);
        let had_key = mine && state.key_aux == Some(ROLE_SIDE);
        if mine {
            state.side = None;
            state.side_want = None;
        }
        if had_key {
            state.key_aux = None;
        }
        (mine, had_key, state.shown.clone())
    });
    if mine {
        // It had the keyboard: the page beside it gets it back.
        if had_key {
            aux_closed(shown.as_deref());
        }
        tell(json!({ "type": "side", "org": org, "open": false }));
        arrange();
    }
}

/// Opens a link of the side panel from the tab `from`. A page of Chrome opens only from a page of
/// Chrome (the bookmarks, the history), as from a tab.
fn side_link(from: &str, url: &str, how: How) {
    let url = chrome_url(url.to_string());
    let home = STATE.with(|s| s.borrow().side.as_ref().map(|p| p.home.clone())).unwrap_or_default();
    if url.starts_with("javascript:") || (is_chrome_page(&url) && !home.starts_with("chrome://")) {
        return;
    }
    // A tab whose page is not ready yet cannot load it: a new tab does. An empty tab opens it (`go`).
    let how = if how == How::Here && exists(from) && main_frame_of(from).is_none() { How::Front } else { how };
    go(from, &url, how);
    if how != How::Behind {
        tell(json!({ "type": "side-link", "tab": from, "here": how == How::Here }));
    }
}

/// The side panels of the extensions of the profile of `org`: [{ id, name, path, icon }], `icon` as a
/// data: address. Read from the files of the profile; an extension that is turned off has none.
fn side_panels(org: &str, lang: &str) -> Vec<Json> {
    let Some(profile) = PROFILES.get().map(|r| r.join(format!("Org-{org}"))) else { return Vec::new() };
    // The helper extension's list is newer than Chromium's files (written some seconds after a change).
    let live = live_extensions().get(org).cloned();
    let mut panels: Vec<Json> = extension_settings(&profile)
        .into_iter()
        .filter_map(|(id, v)| {
            let off = v["disable_reasons"].as_array().is_some_and(|l| !l.is_empty()) || v["disable_reasons"].as_u64().is_some_and(|n| n != 0) || v["state"].as_u64() == Some(0);
            let disabled = match &live {
                Some(live) => !live.contains(&id),
                None => off,
            };
            let path = v["path"].as_str().filter(|_| !disabled && id.len() == 32)?;
            // Extensions from the Web Store sit in the profile; the others where they were loaded from.
            let dir = if Path::new(path).is_absolute() { PathBuf::from(path) } else { profile.join("Extensions").join(path) };
            let manifest = read_json(&dir.join("manifest.json"))?;
            let page = manifest["side_panel"]["default_path"].as_str()?.trim_start_matches('/').to_string();
            let name = manifest_text(&dir, &manifest, manifest["name"].as_str().unwrap_or(&id), lang);
            Some(json!({ "id": id, "name": name, "path": page, "icon": extension_icon(&dir, &manifest) }))
        })
        .collect();
    panels.sort_by_key(|p| p["name"].as_str().unwrap_or_default().to_lowercase());
    panels
}

/// The extensions that are on in the profile of each organization, as its helper extension last sent them.
fn live_extensions() -> std::sync::MutexGuard<'static, HashMap<String, Vec<String>>> {
    static LIVE: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();
    LIVE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// The extensions of a profile and their settings, as Chromium keeps them in its two files of preferences.
fn extension_settings(profile: &Path) -> Vec<(String, Json)> {
    let mut all: serde_json::Map<String, Json> = serde_json::Map::new();
    for file in ["Secure Preferences", "Preferences"] {
        let Some(prefs) = read_json(&profile.join(file)) else { continue };
        for (id, v) in prefs["extensions"]["settings"].as_object().into_iter().flatten() {
            match (all.get_mut(id).and_then(Json::as_object_mut), v.as_object()) {
                (Some(have), Some(more)) => more.iter().for_each(|(k, x)| { have.entry(k.clone()).or_insert_with(|| x.clone()); }),
                _ => { all.entry(id.clone()).or_insert_with(|| v.clone()); }
            }
        }
    }
    all.into_iter().collect()
}

fn read_json(path: &Path) -> Option<Json> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// A text of a manifest: "__MSG_name__" is read in the messages of the extension, in `lang`, else in
/// its default language.
fn manifest_text(dir: &Path, manifest: &Json, text: &str, lang: &str) -> String {
    let Some(key) = text.strip_prefix("__MSG_").and_then(|k| k.strip_suffix("__")) else { return text.to_string() };
    let locales = dir.join("_locales");
    // "pt" is in "pt_BR", "zh" in "zh_CN".
    let regional = std::fs::read_dir(&locales).ok().and_then(|entries| {
        entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).find(|n| n.split('_').next() == Some(lang))
    });
    let default = manifest["default_locale"].as_str().unwrap_or("en");
    let wanted = [Some(lang), regional.as_deref(), Some(default), Some("en")];
    for locale in wanted.into_iter().flatten().filter(|l| !l.is_empty() && !l.contains(['/', '\\', '.'])) {
        let Some(messages) = read_json(&locales.join(locale).join("messages.json")) else { continue };
        let found = messages.as_object().and_then(|m| m.iter().find(|(k, _)| k.eq_ignore_ascii_case(key))).and_then(|(_, v)| v["message"].as_str());
        if let Some(found) = found.filter(|f| !f.is_empty()) {
            return found.to_string();
        }
    }
    key.to_string()
}

/// The icon of an extension for the interface (the smallest of 32 px or more, else the largest), as a
/// data: address; "" when it has none.
fn extension_icon(dir: &Path, manifest: &Json) -> String {
    let mut icons: Vec<(u32, &str)> = manifest["icons"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.parse().ok()?, v.as_str()?))).collect();
    icons.sort();
    let Some((_, file)) = icons.iter().find(|(size, _)| *size >= 32).or(icons.last()) else { return String::new() };
    // Only a file of the extension's own folder.
    if file.split(['/', '\\']).any(|part| part == "..") {
        return String::new();
    }
    let path = dir.join(file.trim_start_matches('/'));
    let kind = match path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => return String::new(),
    };
    if std::fs::metadata(&path).map_or(true, |m| m.len() > SIDE_ICON_MAX) {
        return String::new();
    }
    std::fs::read(&path).map(|bytes| format!("data:{kind};base64,{}", base64(&bytes))).unwrap_or_default()
}

/// A PNG of `width` x `height` RGBA pixels, without compression (an icon of the tab strip is small).
fn png_of(rgba: &[u8], width: usize, height: usize) -> Option<Vec<u8>> {
    if width == 0 || height == 0 || width > 64 || height > 64 || rgba.len() < width * height * 4 {
        return None;
    }
    fn crc(data: &[u8]) -> u32 {
        let mut c = !0u32;
        for &b in data {
            c ^= b as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            }
        }
        !c
    }
    let chunk = |out: &mut Vec<u8>, kind: &[u8], data: &[u8]| {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let start = out.len();
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        let sum = crc(&out[start..]);
        out.extend_from_slice(&sum.to_be_bytes());
    };
    // The rows, each after its filter byte (none).
    let mut raw = Vec::with_capacity(height * (width * 4 + 1));
    for row in rgba.chunks(width * 4).take(height) {
        raw.push(0);
        raw.extend_from_slice(row);
    }
    // zlib with stored blocks (at most 65535 bytes each), then the Adler-32 of the rows.
    let mut zlib = vec![0x78, 0x01];
    let blocks: Vec<&[u8]> = raw.chunks(65535).collect();
    for (i, block) in blocks.iter().enumerate() {
        zlib.push((i + 1 == blocks.len()) as u8);
        zlib.extend_from_slice(&(block.len() as u16).to_le_bytes());
        zlib.extend_from_slice(&(!(block.len() as u16)).to_le_bytes());
        zlib.extend_from_slice(block);
    }
    let (mut a, mut b) = (1u32, 0u32);
    for &byte in &raw {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    zlib.extend_from_slice(&((b << 16) | a).to_be_bytes());
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut header = Vec::with_capacity(13);
    header.extend_from_slice(&(width as u32).to_be_bytes());
    header.extend_from_slice(&(height as u32).to_be_bytes());
    header.extend_from_slice(&[8, 6, 0, 0, 0]);
    chunk(&mut out, b"IHDR", &header);
    chunk(&mut out, b"IDAT", &zlib);
    chunk(&mut out, b"IEND", &[]);
    Some(out)
}

fn base64(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let at = |i: usize| chunk.get(i).copied().unwrap_or(0) as u32;
        let n = at(0) << 16 | at(1) << 8 | at(2);
        for i in 0..4 {
            out.push(if i <= chunk.len() { DIGITS[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

// ---------- The bookmarks bar ----------
//
// CEF makes every tab a pop-up window of Chrome, and Chrome never shows its bookmarks bar there: the
// app draws it with Chromium's own views, between the toolbar and the page of each tab, as Chrome
// does. The bookmarks stay Chrome's, in the profile of the organization: the helper extension sends
// them (`take_marks`) and makes the changes the app asks for (`ask_extension`). Whether the bar shows
// is Chrome's own setting of the profile (its menu, Cmd+Shift+B, the settings page): it lasts for each
// organization. The texts are Chrome's, in its language.

/// The setting of the profile that shows the bookmarks bar.
const BAR_PREF: &str = "bookmark_bar.show_on_all_tabs";
/// The space around the buttons of the bar (DIP), and the height of an empty bar.
const BAR_INSETS: Insets = Insets { top: 2, left: 8, bottom: 4, right: 8 };
const BAR_HEIGHT: c_int = 28;
/// The widest a bookmark gets in the bar: a longer title is cut, as in Chrome.
const MARK_WIDTH: c_int = 180;

// Chrome's texts: their id in this version (cef_pack_strings.h), and the English one if it is missing.
const T_OPEN_IN_NEW_TAB: (c_int, &str) = (1946, "Open in new tab");
const T_OPEN_ALL: (c_int, &str) = (2013, "Open all");
const T_EDIT: (c_int, &str) = (1951, "Edit…");
const T_RENAME: (c_int, &str) = (1952, "Rename…");
const T_REMOVE: (c_int, &str) = (1953, "Delete");
const T_ADD_PAGE: (c_int, &str) = (1954, "Add page…");
const T_SHOW_BAR: (c_int, &str) = (286, "Show bookmarks bar");
const T_MANAGER: (c_int, &str) = (174, "Open bookmarks manager");
const T_IMPORT: (c_int, &str) = (107, "Import bookmarks and settings…");
const T_OTHER: (c_int, &str) = (240, "Other bookmarks");
const T_HIDDEN: (c_int, &str) = (1940, "Hidden bookmarks");
const T_NEW_FOLDER: (c_int, &str) = (34527, "New folder");
const T_EMPTY: (c_int, &str) = (12045, "(empty)");
const T_SAFARI: (c_int, &str) = (11651, "Safari");
const T_FIREFOX: (c_int, &str) = (11649, "Mozilla Firefox");
const T_HTML_FILE: (c_int, &str) = (11652, "Bookmarks HTML file");

/// A text of Chrome, in the language of Chromium.
fn text((id, english): (c_int, &str)) -> String {
    let local = resource_bundle_get_global().map(|b| CefString::from(&b.localized_string(id)).to_string()).unwrap_or_default();
    if local.is_empty() { english.to_string() } else { local }
}

/// A text of Chrome for a button: without the "&" that marks the key of a menu entry.
fn label((id, english): (c_int, &str)) -> String {
    text((id, english)).replace("&&", "\u{1}").replace('&', "").replace('\u{1}', "&")
}

/// A bookmark, or a folder of them (no address), as the helper extension sends it.
#[derive(Clone, Default)]
struct Mark {
    id: String,
    /// The folder that holds it: the manager opens there to change it.
    parent: String,
    title: String,
    url: String,
    /// Its icon (PNG, 32 px for 16 DIP): only the bookmarks of the bar have one.
    icon: Vec<u8>,
    children: Vec<Mark>,
}

impl Mark {
    fn of(v: &Json) -> Mark {
        let text = |k: &str| v[k].as_str().unwrap_or_default().to_string();
        Mark {
            id: text("id"),
            parent: text("parent"),
            title: text("title"),
            url: text("url"),
            icon: unhex(v["icon"].as_str().unwrap_or_default()),
            children: v["children"].as_array().map(|l| l.iter().map(Mark::of).collect()).unwrap_or_default(),
        }
    }

    fn is_folder(&self) -> bool {
        self.url.is_empty()
    }

    /// Its name in the bar and the menus: its title, else its address, cut as Chrome cuts it.
    fn name(&self) -> String {
        let title = self.title.trim();
        let name = if title.is_empty() { self.url.as_str() } else { title };
        if name.chars().count() > 64 { name.chars().take(63).chain(['…']).collect() } else { name.to_string() }
    }

    /// The folder `id`: this one, or one below it.
    fn find(&self, id: &str) -> Option<&Mark> {
        if self.id == id {
            return Some(self);
        }
        self.children.iter().find_map(|c| c.find(id))
    }

    /// The addresses of the bookmarks of a folder, without its subfolders, as "Open all" in Chrome.
    fn urls(&self) -> Vec<String> {
        self.children.iter().filter(|c| !c.is_folder()).map(|c| c.url.clone()).collect()
    }
}

/// The bookmarks of a profile: the ones of the bar, and the folder of the other bookmarks.
#[derive(Clone, Default)]
struct Marks {
    bar: Vec<Mark>,
    other: Option<Mark>,
}

impl Marks {
    fn find(&self, id: &str) -> Option<Mark> {
        self.bar.iter().chain(self.other.iter()).find_map(|m| m.find(id)).cloned()
    }
}

/// The bookmarks bar of a tab: its views, the buttons of its bookmarks (and the bookmark of each), the
/// button of the bookmarks that do not fit, the "Other bookmarks" button, and how many bookmarks show.
#[derive(Clone)]
struct Bar {
    panel: Panel,
    layout: Option<BoxLayout>,
    items: Vec<(View, Mark)>,
    more: Option<View>,
    other: Option<View>,
    /// The button that imports bookmarks, on an empty bar.
    import: Option<View>,
    shown: usize,
}

fn unhex(hex: &str) -> Vec<u8> {
    let bytes = hex.as_bytes();
    let digit = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    bytes.as_chunks::<2>().0.iter().map_while(|[high, low]| Some(digit(*high)? << 4 | digit(*low)?)).collect()
}

/// Work for later, run once (a task of Chromium may be copied: its fields are shared).
type Job = Rc<RefCell<Option<Box<dyn FnOnce()>>>>;

wrap_task! {
    struct Later {
        job: Job,
    }

    impl Task {
        fn execute(&self) {
            // Taken out before it runs: nothing stays borrowed while it works.
            let job = self.job.borrow_mut().take();
            if let Some(job) = job {
                job();
            }
        }
    }
}

/// The toolbar of a page that Chromium opened (a link to a new tab) is made after its window: it goes
/// above the bookmarks bar once it exists. Tried a few times, a moment apart.
fn late_toolbar(window: &Window, view: &BrowserView, tries: u32) {
    if window.is_closed() != 0 {
        return;
    }
    let Some(mut toolbar) = view.chrome_toolbar() else {
        if tries < 20 {
            let (window, view) = (window.clone(), view.clone());
            later(move || late_toolbar(&window, &view, tries + 1));
        }
        return;
    };
    if toolbar.is_visible() == 0 {
        window.add_child_view_at(Some(&mut toolbar), 0);
        toolbar.set_visible(1);
        window.layout();
        let id = view.browser().map(|b| b.identifier());
        let tab = STATE.with(|s| s.borrow().tabs.iter().find(|t| id.is_some() && t.browser_id() == id).map(|t| t.bar.clone()));
        if let Some(bar) = tab {
            paint_bar(window, view, bar.as_ref(), STATE.with(|s| s.borrow().bar));
        }
    }
}

/// Runs `job` a moment later: not in the middle of Chromium's work (a menu, a layout, a command).
fn later(job: impl FnOnce() + 'static) {
    post_task(ThreadId::UI, Some(&mut Later::new(Rc::new(RefCell::new(Some(Box::new(job)))))));
}

thread_local! {
    /// How many menus of the bar are open, and since when: their buttons stay until they close.
    static MENUS_OPEN: std::cell::Cell<(u32, Option<std::time::Instant>)> = const { std::cell::Cell::new((0, None)) };
}

/// A menu of the bar is open (at most for a minute: a menu that never said it closed holds nothing).
fn menu_open() -> bool {
    MENUS_OPEN.with(|m| matches!(m.get(), (1.., Some(since)) if since.elapsed().as_secs() < 60))
}

fn context_of(org: &str) -> Option<RequestContext> {
    STATE.with(|s| s.borrow().profiles.get(org).and_then(|p| p.context.clone()))
}

/// Whether the profile of `org` shows the bookmarks bar.
fn bar_wanted(org: &str) -> bool {
    context_of(org).and_then(|c| c.preference(Some(&CefString::from(BAR_PREF)))).is_some_and(|v| v.bool() != 0)
}

/// The bars follow the setting of their profile, whoever changes it (Chrome's menu, its settings page).
fn watch_bar(org: &str, context: &RequestContext) {
    let watch = context.add_preference_observer(Some(&CefString::from(BAR_PREF)), Some(&mut BarPref::new(org.to_string())));
    STATE.with(|s| s.borrow_mut().profiles.entry(org.to_string()).or_default().bar_watch = watch);
}

wrap_preference_observer! {
    struct BarPref {
        org: String,
    }

    impl PreferenceObserver {
        fn on_preference_changed(&self, _name: Option<&CefString>) {
            let org = self.org.clone();
            later(move || show_bars(&org));
        }
    }
}

/// The tabs of the organization `org` (in the profile of `org`).
fn tabs_of_org(org: &str) -> Vec<String> {
    let ids: Vec<String> = STATE.with(|s| s.borrow().tabs.iter().map(|t| t.id.clone()).collect());
    ids.into_iter().filter(|id| org_of(base_of(id)).as_deref() == Some(org)).collect()
}

fn bar_of(id: &str) -> Option<Bar> {
    STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == id).and_then(|t| t.bar.clone()))
}

/// Shows or hides the bars of the tabs of `org`, as its profile wants.
fn show_bars(org: &str) {
    let on = bar_wanted(org);
    for id in tabs_of_org(org) {
        let Some(bar) = bar_of(&id) else { continue };
        if (bar.panel.is_visible() != 0) != on {
            bar.panel.set_visible(on as c_int);
            if let Some(window) = bar.panel.window() {
                window.layout();
            }
        }
    }
    if on && STATE.with(|s| !s.borrow().marks.contains_key(org)) {
        ask_extension(org, json!({ "op": "sync" }));
    }
}

/// "Show bookmarks bar" (Chrome's menu, Cmd+Shift+B, the menu of the bar): the setting of the profile
/// changes, so it lasts, and Chrome's menu and settings page say the same.
fn toggle_bar(tab: &str) {
    if let Some(org) = org_of(base_of(tab)) {
        toggle_bar_of(&org);
    }
}

/// Shows or hides the bookmarks bar of the profile of `org`.
fn toggle_bar_of(org: &str) {
    let Some(context) = context_of(org) else { return };
    if let Some(mut value) = value_create().filter(|v| v.set_bool((!bar_wanted(org)) as c_int) != 0) {
        // A string of its own: the default one is a null pointer, and CEF then refuses the call.
        let mut error = CefString::from("");
        if context.set_preference(Some(&CefString::from(BAR_PREF)), Some(&mut value), Some(&mut error)) == 0 {
            eprintln!("built-in browser: the bookmarks bar stays as it is for {org} ({error})");
        }
    }
    show_bars(org);
}

/// A command of the bookmarks, typed in the tab `tab` or chosen in Chrome's menu.
fn bookmarks_act(tab: &str, act: Act) {
    match act {
        Act::BookmarksBar => toggle_bar(tab),
        Act::Bookmark => bookmark(tab, false),
        Act::BookmarkAll => bookmark_all(tab),
        _ => {}
    }
}

/// Bookmarks the page of the tab in the bar (Cmd+D). A page already bookmarked opens in the manager,
/// where it can be changed; `again` bookmarks it once more ("Add page…").
fn bookmark(tab: &str, again: bool) {
    let page = STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == tab).map(|t| (t.url.clone(), t.title.clone())));
    let Some((url, title)) = page.filter(|(url, _)| !url.is_empty() && url != "about:blank") else { return };
    if let Some(org) = org_of(base_of(tab)) {
        ask_extension(&org, json!({ "op": "star", "url": url, "title": title, "force": again }));
    }
}

/// Bookmarks the pages of the tabs of the session or organization in a new folder of the bar (Cmd+Shift+D).
fn bookmark_all(tab: &str) {
    let base = base_of(tab);
    let mut pages: Vec<(String, String, String)> = STATE.with(|s| {
        let state = s.borrow();
        state.tabs.iter().filter(|t| base_of(&t.id) == base && t.url != "about:blank" && may_show(&t.url)).map(|t| (t.id.clone(), t.url.clone(), t.title.clone())).collect()
    });
    pages.sort_by(|a, b| a.0.cmp(&b.0));
    let pages: Vec<Json> = pages.into_iter().map(|(_, url, title)| json!({ "url": url, "title": title })).collect();
    if let (Some(org), false) = (org_of(base), pages.is_empty()) {
        ask_extension(&org, json!({ "op": "starAll", "title": text(T_NEW_FOLDER), "pages": pages }));
    }
}

/// How a bookmark opens: in the tab, in a new tab behind (Cmd+click, the middle button), or in a new
/// tab on show (Shift+click, Cmd+Shift+click), as in Chrome.
#[derive(Clone, Copy, PartialEq)]
enum How {
    Here,
    Behind,
    Front,
}

impl How {
    fn of(cmd: bool, shift: bool) -> How {
        match (cmd, shift) {
            (false, false) => How::Here,
            (true, false) => How::Behind,
            _ => How::Front,
        }
    }

    /// From the keys held for the click that pressed a button of the bar.
    fn of_click() -> How {
        let event: *mut AnyObject = unsafe { msg_send![ns_app(), currentEvent] };
        let flags: usize = if event.is_null() { 0 } else { unsafe { msg_send![event, modifierFlags] } };
        // NSEventModifierFlagCommand, NSEventModifierFlagShift.
        How::of(flags & (1 << 20) != 0, flags & (1 << 17) != 0)
    }

    /// From the keys held for the choice of an entry of a menu.
    fn of_menu(flags: EventFlags) -> How {
        use cef::sys::cef_event_flags_t as F;
        let flags = cef::sys::cef_event_flags_t::from(flags).0;
        How::of(flags & F::EVENTFLAG_COMMAND_DOWN.0 != 0, flags & F::EVENTFLAG_SHIFT_DOWN.0 != 0)
    }
}

/// Opens the bookmark `url` from the tab `tab`.
fn go(tab: &str, url: &str, how: How) {
    // A bookmarklet runs in the page, as in Chrome.
    if let Some(code) = url.strip_prefix("javascript:") {
        if let Some(frame) = main_frame_of(tab) {
            frame.execute_java_script(Some(&CefString::from(percent_decode(code).as_str())), Some(&CefString::from(url_of(tab).as_str())), 0);
        }
        return;
    }
    let url = chrome_url(url.to_string());
    if is_external(&url) {
        return hand_out(None, tab, &url);
    }
    if !may_show(&url) || url == "about:blank" {
        return;
    }
    match how {
        How::Here => {
            if let Some(frame) = main_frame_of(tab) {
                frame.load_url(Some(&CefString::from(url.as_str())));
                // As after the address field: the page takes the keyboard.
                want_focus(Some(tab), Aim::Page, NEW_TAB_WAIT);
                take_focus();
            } else if !exists(tab) {
                // An empty tab (a link of the side panel beside it): the page opens in that tab.
                want_focus(Some(tab), Aim::Page, NEW_TAB_WAIT);
                if open_tab(tab, &url) {
                    tell(json!({ "type": "opened", "tab": tab, "select": true }));
                }
            }
        }
        How::Behind => open_from(tab, &url, false, false),
        How::Front => open_from(tab, &url, true, false),
    }
}

/// "Open all": each bookmark in a tab behind, while tabs are free.
fn go_all(tab: &str, urls: &[String]) {
    for url in urls {
        if free_id(base_of(tab)).is_none() {
            return tell(json!({ "type": "full", "tab": tab }));
        }
        go(tab, url, How::Behind);
    }
}

/// Makes the bar of a new tab, at `at` among the views of its window. It shows when its profile wants it.
fn make_bar(window: &Window, tab: &str, at: c_int) -> Option<Bar> {
    let panel = panel_create(Some(&mut BarPanel::new(tab.to_string())))?;
    let settings = BoxLayoutSettings {
        horizontal: 1,
        inside_border_insets: BAR_INSETS,
        between_child_spacing: 2,
        cross_axis_alignment: AxisAlignment::CENTER,
        minimum_cross_axis_size: BAR_HEIGHT,
        ..Default::default()
    };
    let layout = panel.set_to_box_layout(Some(&settings));
    panel.set_visible(org_of(base_of(tab)).is_some_and(|org| bar_wanted(&org)) as c_int);
    window.add_child_view_at(Some(&mut View::from(&panel)), at);
    Some(Bar { panel, layout, items: Vec::new(), more: None, other: None, import: None, shown: 0 })
}

/// The color of the text of the bar, from the theme of the window (0 before the bar is in one).
fn bar_ink(panel: &Panel) -> u32 {
    panel.theme_color(cef::sys::cef_color_id_t::CEF_ColorBookmarkBarForeground as c_int)
}

/// A folder, drawn in `ink` (32 px for 16 DIP), as Chrome draws its folders.
fn folder_icon(ink: u32) -> Option<Image> {
    const SIDE: usize = 32;
    let [alpha, r, g, b] = if ink >> 24 == 0 { 0xFF80_8080u32.to_be_bytes() } else { ink.to_be_bytes() };
    let mut pixels = vec![0u8; SIDE * SIDE * 4];
    for y in 0..SIDE {
        for x in 0..SIDE {
            let tab = (4..=13).contains(&x) && (7..=10).contains(&y);
            let body = (4..=27).contains(&x) && (10..=25).contains(&y);
            let hollow = (6..=25).contains(&x) && (12..=23).contains(&y);
            if tab || (body && !hollow) {
                let i = (y * SIDE + x) * 4;
                pixels[i..i + 4].copy_from_slice(&[r, g, b, alpha]);
            }
        }
    }
    let image = image_create()?;
    (image.add_bitmap(2.0, SIDE as c_int, SIDE as c_int, ColorType::RGBA_8888, AlphaType::POSTMULTIPLIED, Some(&pixels)) != 0).then_some(image)
}

fn png_icon(png: &[u8]) -> Option<Image> {
    let image = image_create().filter(|_| !png.is_empty())?;
    (image.add_png(2.0, Some(png)) != 0).then_some(image)
}

/// The look of a button of the bar: Chrome's bookmark buttons light up under the mouse.
fn style(button: &impl ImplLabelButton, tip: &str, name: &str, ink: u32) {
    button.set_maximum_size(Some(&Size { width: MARK_WIDTH, height: 0 }));
    button.set_ink_drop_enabled(1);
    button.set_tooltip_text(Some(&CefString::from(tip)));
    button.set_accessible_name(Some(&CefString::from(name)));
    ink_button(button, ink);
}

/// The text of a button of the bar: `ink` (the muted color of the theme), and the text color of the
/// organization under the mouse and while pressed, as the deck's tabs light up.
fn ink_button(button: &impl ImplLabelButton, ink: u32) {
    if ink >> 24 == 0 {
        return;
    }
    button.set_enabled_text_colors(ink);
    let lit = STATE.with(|s| s.borrow().bar_text);
    if lit >> 24 != 0 {
        button.set_text_color(ButtonState::HOVERED, lit);
        button.set_text_color(ButtonState::PRESSED, lit);
    }
}

/// A button for a folder of the bar (its bookmarks in a menu), for the bookmarks that do not fit, or
/// for the bookmarks to import into an empty bar.
fn shelf_button(tab: &str, shelf: Shelf, name: &str, tip: &str, icon: Option<Image>, ink: u32) -> Option<View> {
    let button = menu_button_create(Some(&mut BarFolder::new(tab.to_string(), shelf)), Some(&CefString::from(name)))?;
    if let Some(mut icon) = icon {
        button.set_image(ButtonState::NORMAL, Some(&mut icon));
    }
    style(&button, tip, name, ink);
    Some(View::from(&button))
}

/// The button of a bookmark, or of a folder.
fn mark_button(tab: &str, mark: &Mark, ink: u32) -> Option<View> {
    let name = mark.name();
    if mark.is_folder() {
        return shelf_button(tab, Shelf::Folder(mark.id.clone()), &name, &name, folder_icon(ink), ink);
    }
    let button = label_button_create(Some(&mut BarLink::new(tab.to_string(), mark.url.clone())), Some(&CefString::from(name.as_str())))?;
    if let Some(mut icon) = png_icon(&mark.icon) {
        button.set_image(ButtonState::NORMAL, Some(&mut icon));
    }
    let tip = if mark.title.trim().is_empty() { mark.url.clone() } else { format!("{}\n{}", mark.title.trim(), mark.url) };
    style(&button, &tip, &name, ink);
    Some(View::from(&button))
}

/// Puts the bookmarks of its profile in the bar of the tab `id`: each bookmark of the bar, the button of
/// the ones that do not fit, then the other bookmarks on the right. An empty bar offers to import some.
fn fill_bar(id: &str) {
    if menu_open() {
        let id = id.to_string();
        let mut task = Later::new(Rc::new(RefCell::new(Some(Box::new(move || fill_bar(&id)) as Box<dyn FnOnce()>))));
        post_delayed_task(ThreadId::UI, Some(&mut task), 300);
        return;
    }
    let Some(mut bar) = bar_of(id) else { return };
    let org = org_of(base_of(id));
    let marks = org.as_ref().and_then(|org| STATE.with(|s| s.borrow().marks.get(org).cloned()));
    let panel = bar.panel.clone();
    panel.remove_all_child_views();
    let ink = bar_ink(&panel);
    let add = |view: &View| panel.add_child_view(Some(&mut view.clone()));
    bar.items.clear();
    bar.import = None;
    match &marks {
        // Not sent yet: the extension sends them in a moment.
        None => {
            if let Some(org) = &org {
                ask_extension(org, json!({ "op": "sync" }));
            }
        }
        Some(marks) if marks.bar.is_empty() => {
            let import = label(T_IMPORT);
            if let Some(view) = shelf_button(id, Shelf::Import, &import, &import, None, ink) {
                add(&view);
                bar.import = Some(view);
            }
        }
        Some(marks) => {
            for mark in &marks.bar {
                if let Some(view) = mark_button(id, mark, ink) {
                    add(&view);
                    bar.items.push((view, mark.clone()));
                }
            }
        }
    }
    bar.more = shelf_button(id, Shelf::More, "»", &label(T_HIDDEN), None, ink);
    if let Some(more) = &bar.more {
        more.set_visible(0);
        add(more);
    }
    // The rest of the width, so that the other bookmarks sit on the right.
    if let Some(gap) = panel_create(None) {
        let mut view = View::from(&gap);
        panel.add_child_view(Some(&mut view));
        if let Some(layout) = &bar.layout {
            layout.set_flex_for_view(Some(&mut view), 1);
        }
    }
    let other = marks.as_ref().and_then(|m| m.other.clone()).filter(|o| !o.children.is_empty());
    bar.other = other.and_then(|o| shelf_button(id, Shelf::Folder(o.id), &label(T_OTHER), &label(T_OTHER), folder_icon(ink), ink));
    if let Some(other) = &bar.other {
        add(other);
    }
    bar.shown = bar.items.len();
    STATE.with(|s| {
        if let Some(tab) = s.borrow_mut().tabs.iter_mut().find(|t| t.id == id) {
            tab.bar = Some(bar);
        }
    });
    if let Some(window) = panel.window() {
        window.layout();
    }
}

/// The bookmarks of `org` came: the bars of its tabs show them.
fn apply_marks(org: &str, marks: Marks) {
    STATE.with(|s| s.borrow_mut().marks.insert(org.to_string(), marks));
    for id in tabs_of_org(org) {
        fill_bar(&id);
    }
}

/// The bar of the tab `id` keeps the bookmarks that fit; the others go to the "»" button, as in Chrome.
fn fit_bar(id: &str) {
    // A menu of the bar is open: hiding or showing its buttons would close it. The bar fits it after.
    if menu_open() {
        let id = id.to_string();
        let mut task = Later::new(Rc::new(RefCell::new(Some(Box::new(move || fit_bar(&id)) as Box<dyn FnOnce()>))));
        post_delayed_task(ThreadId::UI, Some(&mut task), 300);
        return;
    }
    let Some(mut bar) = bar_of(id) else { return };
    let width = |v: &View| v.preferred_size().width;
    let gap = 2;
    let mut room = bar.panel.size().width - BAR_INSETS.left - BAR_INSETS.right - bar.other.as_ref().map_or(0, |o| width(o) + gap);
    let need: Vec<c_int> = bar.items.iter().map(|(v, _)| width(v) + gap).collect();
    if need.iter().sum::<c_int>() > room {
        room -= bar.more.as_ref().map_or(0, |m| width(m) + gap);
    }
    let mut shown = 0;
    let mut used = 0;
    while shown < need.len() && used + need[shown] <= room {
        used += need[shown];
        shown += 1;
    }
    let mut changed = false;
    let mut show = |view: &View, on: bool| {
        if (view.is_visible() != 0) != on {
            view.set_visible(on as c_int);
            changed = true;
        }
    };
    for (i, (view, _)) in bar.items.iter().enumerate() {
        show(view, i < shown);
    }
    if let Some(more) = &bar.more {
        show(more, shown < bar.items.len());
    }
    bar.shown = shown;
    let panel = bar.panel.clone();
    STATE.with(|s| {
        if let Some(tab) = s.borrow_mut().tabs.iter_mut().find(|t| t.id == id) {
            tab.bar = Some(bar);
        }
    });
    if changed {
        panel.layout();
    }
}

/// The theme changed: the text and the folders of the bar take its color.
fn tint_bar(id: &str) {
    let Some(bar) = bar_of(id) else { return };
    let ink = bar_ink(&bar.panel);
    if ink >> 24 == 0 {
        return;
    }
    let folders = bar.items.iter().map(|(v, m)| (v.clone(), m.is_folder())).chain(bar.more.iter().map(|v| (v.clone(), false))).chain(bar.other.iter().map(|v| (v.clone(), true)))
        .chain(bar.import.iter().map(|v| (v.clone(), false)));
    for (view, folder) in folders {
        let Some(button) = view.as_button().and_then(|b| b.as_label_button()) else { continue };
        ink_button(&button, ink);
        if let (true, Some(mut icon)) = (folder, folder_icon(ink)) {
            button.set_image(ButtonState::NORMAL, Some(&mut icon));
        }
    }
}

wrap_panel_delegate! {
    struct BarPanel {
        tab: String,
    }

    impl ViewDelegate {
        fn on_layout_changed(&self, _view: Option<&mut View>, _new_bounds: Option<&Rect>) {
            let tab = self.tab.clone();
            later(move || fit_bar(&tab));
        }

        fn on_theme_changed(&self, _view: Option<&mut View>) {
            let tab = self.tab.clone();
            later(move || tint_bar(&tab));
        }
    }

    impl PanelDelegate {}
}

wrap_button_delegate! {
    struct BarLink {
        tab: String,
        url: String,
    }

    impl ViewDelegate {}

    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) {
            let (tab, url, how) = (self.tab.clone(), self.url.clone(), How::of_click());
            later(move || go(&tab, &url, how));
        }
    }
}

/// What a menu button of the bar holds: a folder (by its id), the bookmarks that do not fit, or the
/// ways to import bookmarks.
#[derive(Clone)]
enum Shelf {
    Folder(String),
    More,
    Import,
}

wrap_menu_button_delegate! {
    struct BarFolder {
        tab: String,
        shelf: Shelf,
    }

    impl ViewDelegate {}

    impl ButtonDelegate {}

    impl MenuButtonDelegate {
        fn on_menu_button_pressed(&self, menu_button: Option<&mut MenuButton>, screen_point: Option<&Point>, _button_pressed_lock: Option<&mut MenuButtonPressedLock>) {
            let (Some(button), Some((mut model, picks))) = (menu_button, new_menu(&self.tab)) else { return };
            match &self.shelf {
                Shelf::Folder(id) => {
                    let folder = org_of(base_of(&self.tab)).and_then(|org| STATE.with(|s| s.borrow().marks.get(&org).and_then(|m| m.find(id))));
                    add_marks(&model, &picks, folder.map(|f| f.children).unwrap_or_default().as_slice());
                }
                Shelf::More => {
                    let hidden: Vec<Mark> = bar_of(&self.tab).map(|b| b.items.iter().skip(b.shown).map(|(_, m)| m.clone()).collect()).unwrap_or_default();
                    add_marks(&model, &picks, &hidden);
                }
                Shelf::Import => add_imports(&model, &picks),
            }
            // Shown by the window, under the button, as the menu of the bar is: a menu that the button
            // shows itself closes as soon as the mouse moves over it (CEF 154 on macOS).
            let r = button.bounds_in_screen();
            let at = Point { x: r.x, y: r.y + r.height };
            match button.window() {
                Some(window) => window.show_menu(Some(&mut model), Some(&at), MenuAnchorPosition::TOPLEFT),
                None => button.show_menu(Some(&mut model), screen_point, MenuAnchorPosition::TOPLEFT),
            }
        }
    }
}

/// What an entry of a menu of the bar does.
#[derive(Clone)]
enum Pick {
    /// A folder: its entries are in its own menu.
    Folder,
    Open(String),
    NewTab(String),
    All(Vec<String>),
    /// The manager, in the folder `id`.
    Edit(String),
    Remove(String),
    AddPage,
    Bar,
    Manager,
    /// Chrome's page of the imports (Safari, Firefox, a file).
    ImportPage,
    /// The bookmarks of another browser of the Chromium family: its file, and its name.
    Import(PathBuf, String),
}

type Picks = Rc<RefCell<Vec<Pick>>>;

wrap_menu_model_delegate! {
    struct BarMenu {
        tab: String,
        picks: Picks,
    }

    impl MenuModelDelegate {
        fn execute_command(&self, _menu_model: Option<&mut MenuModel>, command_id: c_int, event_flags: EventFlags) {
            let Some(pick) = usize::try_from(command_id - 1).ok().and_then(|i| self.picks.borrow().get(i).cloned()) else { return };
            let (tab, how) = (self.tab.clone(), How::of_menu(event_flags));
            later(move || run_pick(&tab, pick, how));
        }

        fn menu_will_show(&self, _menu_model: Option<&mut MenuModel>) {
            MENUS_OPEN.with(|m| m.set((m.get().0 + 1, Some(std::time::Instant::now()))));
        }

        fn menu_closed(&self, _menu_model: Option<&mut MenuModel>) {
            MENUS_OPEN.with(|m| m.set((m.get().0.saturating_sub(1), m.get().1)));
            // A wish for the keyboard that waited for the menu.
            later(take_focus);
        }
    }
}

/// An empty menu for the bar of the tab `tab`, and the list of what its entries do.
fn new_menu(tab: &str) -> Option<(MenuModel, Picks)> {
    let picks: Picks = Rc::new(RefCell::new(Vec::new()));
    let model = menu_model_create(Some(&mut BarMenu::new(tab.to_string(), picks.clone())))?;
    Some((model, picks))
}

/// The id of the entry that does `pick` (its place in the list, from 1).
fn pick_id(picks: &Picks, pick: Pick) -> c_int {
    let mut list = picks.borrow_mut();
    list.push(pick);
    list.len() as c_int
}

fn add_pick(model: &MenuModel, picks: &Picks, name: &str, pick: Pick) {
    model.add_item(pick_id(picks, pick), Some(&CefString::from(name)));
}

/// The bookmarks of a folder, its subfolders as submenus. A "&" of a title is no key of the menu.
fn add_marks(model: &MenuModel, picks: &Picks, marks: &[Mark]) {
    if marks.is_empty() {
        let id = pick_id(picks, Pick::Folder);
        model.add_item(id, Some(&CefString::from(text(T_EMPTY).as_str())));
        model.set_enabled(id, 0);
    }
    for mark in marks {
        let name = mark.name().replace('&', "&&");
        if mark.is_folder() {
            if let Some(sub) = model.add_sub_menu(pick_id(picks, Pick::Folder), Some(&CefString::from(name.as_str()))) {
                add_marks(&sub, picks, &mark.children);
            }
        } else {
            add_pick(model, picks, &name, Pick::Open(mark.url.clone()));
        }
    }
}

/// The ways to import bookmarks: the other browsers of the Chromium family found on this Mac (Chrome
/// cannot import from them), then Chrome's own page for Safari, Firefox and a file.
fn add_imports(model: &MenuModel, picks: &Picks) {
    let found = other_browsers();
    for (name, file) in &found {
        add_pick(model, picks, &name.replace('&', "&&"), Pick::Import(file.clone(), name.clone()));
    }
    if !found.is_empty() {
        model.add_separator();
    }
    for name in [T_SAFARI, T_FIREFOX, T_HTML_FILE] {
        add_pick(model, picks, &text(name), Pick::ImportPage);
    }
}

/// The menu of the bar (a click with the right button): what can be done with the bookmark under the
/// mouse, then with the bar, as in Chrome.
fn bar_menu(tab: &str, mark: Option<Mark>, at: Point) {
    let window = STATE.with(|s| s.borrow().tabs.iter().find(|t| t.id == tab).map(|t| t.window.clone()));
    let (Some(window), Some((mut model, picks))) = (window, new_menu(tab)) else { return };
    if let Some(mark) = mark {
        if mark.is_folder() {
            add_pick(&model, &picks, &text(T_OPEN_ALL), Pick::All(mark.urls()));
            model.add_separator();
            add_pick(&model, &picks, &text(T_RENAME), Pick::Edit(mark.parent.clone()));
        } else {
            add_pick(&model, &picks, &text(T_OPEN_IN_NEW_TAB), Pick::NewTab(mark.url.clone()));
            model.add_separator();
            add_pick(&model, &picks, &text(T_EDIT), Pick::Edit(mark.parent.clone()));
        }
        add_pick(&model, &picks, &text(T_REMOVE), Pick::Remove(mark.id.clone()));
        model.add_separator();
    }
    add_pick(&model, &picks, &text(T_ADD_PAGE), Pick::AddPage);
    model.add_separator();
    let bar = pick_id(&picks, Pick::Bar);
    model.add_check_item(bar, Some(&CefString::from(text(T_SHOW_BAR).as_str())));
    model.set_checked(bar, 1);
    add_pick(&model, &picks, &text(T_MANAGER), Pick::Manager);
    if let Some(sub) = model.add_sub_menu(pick_id(&picks, Pick::Folder), Some(&CefString::from(text(T_IMPORT).as_str()))) {
        add_imports(&sub, &picks);
    }
    window.show_menu(Some(&mut model), Some(&at), MenuAnchorPosition::TOPLEFT);
}

fn run_pick(tab: &str, pick: Pick, how: How) {
    let page = |url: String| open_from(tab, &url, true, true);
    match pick {
        Pick::Folder => {}
        Pick::Open(url) => go(tab, &url, how),
        Pick::NewTab(url) => go(tab, &url, How::Behind),
        Pick::All(urls) => go_all(tab, &urls),
        Pick::Edit(folder) => page(format!("chrome://bookmarks/?id={folder}")),
        Pick::Remove(id) => {
            if let Some(org) = org_of(base_of(tab)) {
                ask_extension(&org, json!({ "op": "remove", "id": id }));
            }
        }
        Pick::AddPage => bookmark(tab, true),
        Pick::Bar => toggle_bar(tab),
        Pick::Manager => page("chrome://bookmarks/".to_string()),
        Pick::ImportPage => page("chrome://settings/importData".to_string()),
        Pick::Import(file, name) => import_from(tab, &file, &name),
    }
}

/// The browsers of the Chromium family that keep their bookmarks in a file this app can read, with
/// each profile that has some: (name, file).
fn other_browsers() -> Vec<(String, PathBuf)> {
    const KNOWN: [(&str, &str); 6] = [
        ("Google Chrome", "Google/Chrome"),
        ("Microsoft Edge", "Microsoft Edge"),
        ("Brave", "BraveSoftware/Brave-Browser"),
        ("Arc", "Arc/User Data"),
        ("Vivaldi", "Vivaldi"),
        ("Chromium", "Chromium"),
    ];
    let Some(home) = std::env::var_os("HOME") else { return Vec::new() };
    let support = Path::new(&home).join("Library/Application Support");
    let mut found = Vec::new();
    for (browser, folder) in KNOWN {
        let root = support.join(folder);
        let state: Json = std::fs::read(root.join("Local State")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mut profiles: Vec<(String, String)> = state["profile"]["info_cache"].as_object().map(|o| o.iter().map(|(dir, p)| (dir.clone(), p["name"].as_str().unwrap_or_default().to_string())).collect()).unwrap_or_default();
        if profiles.is_empty() {
            profiles.push(("Default".to_string(), String::new()));
        }
        profiles.sort();
        profiles.retain(|(dir, _)| root.join(dir).join("Bookmarks").is_file());
        let many = profiles.len() > 1;
        for (dir, name) in profiles {
            let label = if many && !name.is_empty() { format!("{browser} — {name}") } else { browser.to_string() };
            found.push((label, root.join(dir).join("Bookmarks")));
        }
    }
    found
}

/// The bookmarks of a list of Chromium's file, as the extension creates them.
fn plain_marks(list: &Json) -> Vec<Json> {
    let node = |n: &Json| match n["type"].as_str() {
        Some("url") => Some(json!({ "title": n["name"], "url": n["url"] })),
        Some("folder") => Some(json!({ "title": n["name"], "children": plain_marks(&n["children"]) })),
        _ => None,
    };
    list.as_array().map(|l| l.iter().filter_map(node).collect()).unwrap_or_default()
}

/// Imports the bookmarks of another browser into a folder of the bar named after it.
fn import_from(tab: &str, file: &Path, name: &str) {
    let Some(org) = org_of(base_of(tab)) else { return };
    let Some(all) = std::fs::read(file).ok().and_then(|b| serde_json::from_slice::<Json>(&b).ok()) else { return };
    let roots = &all["roots"];
    ask_extension(&org, json!({
        "op": "import", "title": name, "otherTitle": text(T_OTHER),
        "bar": plain_marks(&roots["bookmark_bar"]["children"]), "other": plain_marks(&roots["other"]["children"]),
    }));
}

/// Whether `point` (in the window, from its top) is on `view`. The bounds of the views add up: CEF's
/// conversions to the window or the screen give the origin of a window attached to the app's.
fn is_on(view: &View, point: &Point) -> bool {
    let size = view.size();
    let (mut x, mut y) = (0, 0);
    let mut at = view.clone();
    // Up to the window, whose bounds are on the screen.
    while let Some(parent) = at.parent_view() {
        let bounds = at.bounds();
        x += bounds.x;
        y += bounds.y;
        at = parent;
    }
    point.x >= x && point.y >= y && point.x < x + size.width && point.y < y + size.height
}

/// A click with the right or the middle button on the bookmarks bar (Chromium's buttons only take the
/// left one): the menu of the bar, or the bookmark in a new tab behind. True when the bar took it.
fn bar_click(event: *mut AnyObject) -> bool {
    let window: *mut AnyObject = unsafe { msg_send![event, window] };
    if window.is_null() {
        return false;
    }
    // Never in the middle of a change of the state (the event can come from a loop nested in one).
    let found = STATE.with(|s| s.try_borrow().ok().and_then(|state| state.tabs.iter().find(|t| t.native.ptr() == window).and_then(|t| Some((t.id.clone(), t.bar.clone()?)))));
    let Some((tab, bar)) = found.filter(|(_, bar)| bar.panel.is_drawn() != 0) else { return false };
    let (kind, button): (usize, isize) = unsafe { (msg_send![event, type], msg_send![event, buttonNumber]) };
    // The point in the window, from its top (AppKit counts from its bottom), and on the screen, from the
    // top of the first screen (AppKit counts from its bottom), where the menu shows.
    let at: NSPoint = unsafe { msg_send![event, locationInWindow] };
    let content: *mut AnyObject = unsafe { msg_send![window, contentView] };
    let screens: *mut AnyObject = unsafe { msg_send![objc2::class!(NSScreen), screens] };
    if content.is_null() || screens.is_null() {
        return false;
    }
    let count: usize = unsafe { msg_send![screens, count] };
    if count == 0 {
        return false;
    }
    let frame: NSRect = unsafe { msg_send![content, frame] };
    let point = Point { x: at.x.floor() as c_int, y: (frame.size.height - at.y).floor() as c_int };
    let on_screen: NSPoint = unsafe { msg_send![window, convertPointToScreen: at] };
    let first: *mut AnyObject = unsafe { msg_send![screens, objectAtIndex: 0usize] };
    let top: NSRect = unsafe { msg_send![first, frame] };
    let screen = Point { x: on_screen.x.floor() as c_int, y: (top.size.height - on_screen.y).floor() as c_int };
    if !is_on(&View::from(&bar.panel), &point) {
        return false;
    }
    let mark = bar.items.iter().find(|(v, _)| v.is_drawn() != 0 && is_on(v, &point)).map(|(_, m)| m.clone());
    // NSEventTypeOtherMouseUp: the middle button (2) opens a bookmark in a new tab behind.
    if kind == 26 {
        if button != 2 {
            return false;
        }
        if let Some(mark) = mark.filter(|m| !m.is_folder()) {
            later(move || go(&tab, &mark.url, How::Behind));
        }
        return true;
    }
    later(move || bar_menu(&tab, mark, screen));
    true
}

/// Reads the clicks of the right and middle buttons before Chromium does (`bar_click`).
fn watch_clicks() {
    let handler = block2::RcBlock::new(|event: NonNull<AnyObject>| -> *mut AnyObject {
        let event = event.as_ptr();
        if bar_click(event) { std::ptr::null_mut() } else { event }
    });
    // NSEventMaskRightMouseDown, NSEventMaskOtherMouseUp.
    let mask: u64 = 1 << 3 | 1 << 26;
    let monitor: *mut AnyObject = unsafe { msg_send![objc2::class!(NSEvent), addLocalMonitorForEventsMatchingMask: mask, handler: &*handler] };
    // Kept for the life of the app.
    std::mem::forget(unsafe { objc2::rc::Retained::retain(monitor) });
}

// ---------- Chromium's lists of suggestions ----------
//
// Saved passwords, addresses, cards, autocomplete and <datalist> show in a list of Chromium. The list
// ignores a click or Enter on a row until the UI thread has been idle once, a short delay after the
// list showed (autofill_popup_controller_impl.cc, AcceptSuggestion and NextIdleBarrier). tauri-runtime-cef
// runs CEF with an external message pump, and that pump reports idle only when no task waits at all,
// not even a delayed one (libcef browser_message_loop.cc, MessagePumpExternal::DirectRunWork). A
// browser always has a timer waiting, so the list never took a choice.
//
// Inside a task, a nested `do_message_loop_work` may run no task (the task that runs is not
// reentrant): CEF finds no work and reports idle, and the list opens. It holds the UI thread for the
// time slice of CEF's pump (10 ms), so it runs only while a list is on screen. Remove this when CEF
// reports idle with delayed work waiting, as Chromium's own Mac pump does.

/// The level of the lists: Chromium puts them just under the screen saver (ZOrderLevel::kSecuritySurface,
/// native_widget_mac.mm), and the app has no other window there.
const SUGGESTIONS_LEVEL: isize = 1000 - 1;
/// How often a list on screen is let idle.
const IDLE_EVERY_MS: i64 = 300;
/// How many looks find no list before the watch stops: a list shows a moment after the click or key.
const IDLE_LOOKS: u32 = 4;
/// A watch runs (`IdleWatch`).
static WATCHING: AtomicBool = AtomicBool::new(false);

/// A list of suggestions is on screen.
fn suggestions_open() -> bool {
    unsafe {
        let windows: *mut AnyObject = msg_send![ns_app(), windows];
        if windows.is_null() {
            return false;
        }
        let count: usize = msg_send![windows, count];
        (0..count).any(|i| {
            let window: *mut AnyObject = msg_send![windows, objectAtIndex: i];
            let level: isize = msg_send![window, level];
            level == SUGGESTIONS_LEVEL && msg_send![window, isVisible]
        })
    }
}

/// Lets the UI thread report idle. Only from a task: outside one, CEF would run the waiting tasks.
fn report_idle() {
    do_message_loop_work();
}

// `looks`: looks left before the watch stops; None for one look only.
wrap_task! {
    struct IdleWatch {
        looks: Option<u32>,
    }

    impl Task {
        fn execute(&self) {
            let open = suggestions_open();
            if open {
                report_idle();
            }
            let Some(looks) = self.looks else { return };
            let left = if open { IDLE_LOOKS } else { looks.saturating_sub(1) };
            if left == 0 {
                WATCHING.store(false, Ordering::Relaxed);
                return;
            }
            post_delayed_task(ThreadId::UI, Some(&mut IdleWatch::new(Some(left))), IDLE_EVERY_MS);
        }
    }
}

/// A click or a key: a list may show, or take a choice.
fn suggestions_input() {
    // On an open list, idle at once: the button goes up, or the next key comes, after it.
    if suggestions_open() {
        post_task(ThreadId::UI, Some(&mut IdleWatch::new(None)));
    }
    if !WATCHING.swap(true, Ordering::Relaxed) {
        post_delayed_task(ThreadId::UI, Some(&mut IdleWatch::new(Some(IDLE_LOOKS))), IDLE_EVERY_MS);
    }
}

/// Sees the clicks and keys of every window of the app, and lets them go on (`suggestions_input`).
fn watch_suggestions() {
    let handler = block2::RcBlock::new(|event: NonNull<AnyObject>| -> *mut AnyObject {
        suggestions_input();
        event.as_ptr()
    });
    // NSEventMaskLeftMouseDown, NSEventMaskKeyDown.
    let mask: u64 = 1 << 1 | 1 << 10;
    let monitor: *mut AnyObject = unsafe { msg_send![objc2::class!(NSEvent), addLocalMonitorForEventsMatchingMask: mask, handler: &*handler] };
    // Kept for the life of the app.
    std::mem::forget(unsafe { objc2::rc::Retained::retain(monitor) });
}

// ---------- The helper extension's work ----------

/// The work that waits for the helper extension of an organization, and its request that waits for work.
#[derive(Default)]
struct Mail {
    ops: Vec<Json>,
    waiting: Option<(TcpStream, std::time::Instant)>,
}

fn mail() -> std::sync::MutexGuard<'static, HashMap<String, Mail>> {
    static MAIL: OnceLock<Mutex<HashMap<String, Mail>>> = OnceLock::new();
    MAIL.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// Asks the helper extension of `org` to change its bookmarks: at once when it waits, or at its next
/// request. The same request twice is asked once.
fn ask_extension(org: &str, op: Json) {
    let mut all = mail();
    let mail = all.entry(org.to_string()).or_default();
    if !mail.ops.contains(&op) {
        mail.ops.push(op);
    }
    if let Some((stream, _)) = mail.waiting.take() {
        deliver(stream, std::mem::take(&mut mail.ops));
    }
}

/// The extension of `org` asks for work: what waits goes at once, or its request stays open until some comes.
fn wait_for_work(org: String, stream: TcpStream) {
    let mut all = mail();
    let mail = all.entry(org).or_default();
    if let Some((old, _)) = mail.waiting.take() {
        deliver(old, Vec::new());
    }
    if mail.ops.is_empty() {
        mail.waiting = Some((stream, std::time::Instant::now()));
    } else {
        deliver(stream, std::mem::take(&mut mail.ops));
    }
}

/// A request that waited 20 seconds gets an empty answer, and the extension asks again: a request held
/// longer could be dropped on the way.
fn expire_waits() {
    loop {
        std::thread::sleep(std::time::Duration::from_secs(5));
        let mut all = mail();
        for mail in all.values_mut() {
            if mail.waiting.as_ref().is_some_and(|(_, since)| since.elapsed().as_secs() >= 20) {
                if let Some((stream, _)) = mail.waiting.take() {
                    deliver(stream, Vec::new());
                }
            }
        }
    }
}

/// Answers a waiting request with `ops`, from a thread of its own (a large import takes a moment).
fn deliver(stream: TcpStream, ops: Vec<Json>) {
    let body = Json::Array(ops).to_string();
    std::thread::spawn(move || {
        let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
        let mut stream = stream;
        let _ = stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body.as_bytes()));
    });
}

/// The helper extension of `org` sent its bookmarks (`/marks`): the bars of the organization show them.
fn take_marks(handle: &AppHandle, org: String, body: &[u8]) {
    let Ok(all) = serde_json::from_slice::<Json>(body) else { return };
    let marks = Marks {
        bar: all["bar"].as_array().map(|l| l.iter().map(Mark::of).collect()).unwrap_or_default(),
        other: all["other"].is_object().then(|| Mark::of(&all["other"])),
    };
    let _ = handle.run_on_main_thread(move || apply_marks(&org, marks));
}

// ---------- Commands of the interface (web/browser.js, through web/desktop.js) ----------

fn on_main(app: &AppHandle, work: impl FnOnce() + Send + 'static) {
    let _ = app.run_on_main_thread(work);
}

/// Shows the tab `tab` over `room` ([x, y, width, height] in CSS pixels), and its developer tools
/// over `tools` when they are open. Without a tab or a room, no page is on show. `url` opens the tab
/// when it has no page yet. `focus`: true, the user chose the tab, its page takes the keyboard; false,
/// the user moves along the tabs with the keyboard, which stays in the deck (no earlier wish holds).
/// `side`: the room of the side panel, when it is open and seen (with or without a page on show).
/// `current`: the tab of the view, with or without a page (the links of the side panel open in it).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn desktop_browser_place(app: AppHandle, tab: Option<String>, org: Option<String>, room: Option<[f64; 4]>, url: Option<String>, tools: Option<[f64; 4]>, focus: Option<bool>, side: Option<[f64; 4]>, current: Option<String>) {
    on_main(&app, move || {
        if let Some(tab) = &tab {
            note_org(base_of(tab), org.as_deref());
        }
        let shown = tab.filter(|_| room.is_some());
        match (&shown, focus) {
            (Some(id), Some(true)) => want_focus(Some(id), Aim::Chosen, NEW_TAB_WAIT),
            (Some(_), Some(false)) => STATE.with(|s| s.borrow_mut().focus = None),
            _ => {}
        }
        // No page on show (an empty tab, the view closed): the keyboard that a closed page left for the
        // next tab of its view stays in the deck.
        if shown.is_none() {
            STATE.with(|s| {
                let mut state = s.borrow_mut();
                if state.focus.as_ref().is_some_and(|w| w.tab.is_none()) {
                    state.focus = None;
                }
            });
        }
        let create = STATE.with(|s| {
            let mut state = s.borrow_mut();
            state.current = current;
            if let Some(room) = room {
                state.room = room;
            }
            state.tools_room = tools;
            state.side_room = side;
            if let Some(id) = &shown {
                state.last = id.clone();
            }
            state.shown = shown.clone();
            shown.clone().filter(|id| !state.tabs.iter().any(|t| &t.id == id))
        });
        match (create, url.map(chrome_url)) {
            (Some(id), Some(url)) if may_show_user(&url) => {
                // An address typed in the deck: its page takes the keyboard, as after the address field
                // of Chrome. Wished first: the window may be made at once.
                want_focus(Some(&id), Aim::Page, NEW_TAB_WAIT);
                open_tab(&id, &url);
            }
            (Some(id), Some(_)) => {
                // A page that acts on the whole browser (chrome://quit…): the interface says it does not open.
                tell(json!({ "type": "refused", "tab": id }));
                arrange();
            }
            _ => arrange(),
        }
    });
}

#[tauri::command]
pub fn desktop_browser_close(app: AppHandle, tab: String) {
    on_main(&app, move || close(&tab));
}

/// Cmd+Shift+T typed in the view, out of a page (an empty tab): the tab closed last of the view of
/// `tab` opens again.
/// With `urls`, Cmd+Shift+T typed in the deck after Cmd+Shift+W: those pages open again, in their
/// order, and the one at place `at` (the page that was on show) comes on show (see `reopen_all`).
#[tauri::command]
pub fn desktop_browser_reopen(app: AppHandle, tab: String, urls: Option<Vec<String>>, at: Option<usize>) {
    on_main(&app, move || match urls {
        Some(urls) => reopen_all(&tab, urls, at),
        None => reopen(&tab),
    });
}

/// A tab closed in the view before its page was back (a tab restored at start, never shown): its
/// last address is kept as a closed page, so that Cmd+Shift+T opens it again.
#[tauri::command]
pub fn desktop_browser_remember(app: AppHandle, tab: String, url: String) {
    on_main(&app, move || remember_closed(&tab, &url));
}

/// The tabs of `base` that wait for their page to come back (see `State::held`).
#[tauri::command]
pub fn desktop_browser_held(app: AppHandle, base: String, tabs: Vec<u8>) {
    on_main(&app, move || {
        STATE.with(|s| {
            let held = &mut s.borrow_mut().held;
            if tabs.is_empty() {
                held.remove(&base);
            } else {
                held.insert(base, tabs);
            }
        });
    });
}

/// Cmd+Shift+B typed in the view, out of a page (an empty tab): the bookmarks bar of the tabs of
/// `base` (organization `org`) shows or hides.
#[tauri::command]
pub fn desktop_browser_bar(app: AppHandle, base: String, org: Option<String>) {
    on_main(&app, move || {
        note_org(&base, org.as_deref());
        if let Some(org) = org_of(&base) {
            toggle_bar_of(&org);
        }
    });
}

/// Developer tools of the tab `tab`: `action` is "open" or "close".
#[tauri::command]
pub fn desktop_browser_devtools(app: AppHandle, action: String, tab: String) {
    if matches!(action.as_str(), "open" | "close") {
        on_main(&app, move || devtools(action == "open", &tab));
    }
}

/// The side panel of the browser view: it shows `url` for the tabs of `base` (organization `org`), or
/// closes without `url`. `focus`: the user opened it, it takes the keyboard. Its room comes with `place`.
#[tauri::command]
pub fn desktop_browser_side(app: AppHandle, base: String, org: Option<String>, url: Option<String>, focus: Option<bool>) {
    on_main(&app, move || {
        note_org(&base, org.as_deref());
        match url {
            Some(url) if is_side_page(&url) => side_open(&base, &url, focus == Some(true)),
            Some(_) => {}
            None => side_close(),
        }
    });
}

/// The extensions of the profile of `org` that have a side panel, named in `lang` ("fr", "en"…) when
/// they can be. Read from files: it never waits for Chromium.
#[tauri::command]
pub async fn desktop_browser_side_panels(org: String, lang: Option<String>) -> Vec<Json> {
    let lang = lang.filter(|l| l.len() == 2 && l.bytes().all(|b| b.is_ascii_lowercase())).unwrap_or_else(|| "en".to_string());
    if valid_org(&org) { side_panels(&org, &lang) } else { Vec::new() }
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
                // The bookmarks bar is muted, as the tabs of the deck that are not on show.
                "tab_text": text, "tab_background_text": muted, "bookmark_text": muted,
                "ntp_background": bg, "ntp_text": text, "ntp_link": accent, "ntp_header": deck,
                "button_background": line,
            },
            "properties": { "ntp_background_alignment": "bottom" },
        },
    });
    let argb = |c: [u8; 3]| 0xFF00_0000 | (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32;
    let (bar, accent, ink) = (argb(deck), argb(accent), argb(text));
    let css = page_css(dark, &colors);
    on_main(&app, move || set_theme(org.filter(|o| valid_org(o)), dark, theme, [bar, accent, ink], css));
}

/// `colors`: the bar around the toolbar, the accent and the text of the organization (ARGB).
fn set_theme(org: Option<String>, dark: bool, theme: Json, colors: [u32; 3], css: String) {
    let [bar, accent, ink] = colors;
    // The bar around the toolbar is the window of the tab: it changes at once.
    let (windows, views): (Vec<Window>, Vec<BrowserView>) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        state.bar = bar;
        state.accent = accent;
        state.bar_text = ink;
        state.page_css = css.clone();
        (
            state.tabs.iter().map(|t| t.window.clone()).chain(state.side.as_ref().map(|p| p.window.clone())).collect(),
            state.tabs.iter().map(|t| t.view.clone()).chain(state.side.as_ref().map(|p| p.view.clone())).collect(),
        )
    });
    repaint_bars();
    // Chrome's bookmarks and history pages that are open take the new colors, and the pages that joined
    // start their next documents with them (a later script runs after the older ones, and wins).
    // A page on show there before the first colors came joins now.
    let themed = STATE.with(|s| s.borrow().themed.clone());
    for mut browser in views.iter().filter_map(|v| v.browser()) {
        let Some(frame) = browser.main_frame() else { continue };
        page_theme(&frame);
        if themed.contains(&browser.identifier()) {
            if let Some(host) = browser.host().filter(|_| !css.is_empty()) {
                send_early_theme(&host, false, &css);
            }
        } else if is_themed_page(&CefString::from(&frame.url()).to_string()) {
            join_theme(Some(&mut browser));
        }
    }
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

/// The file, in the theme folder of an organization, that names the script of the helper extension
/// its profile last loaded.
const BRIDGE_STAMP: &str = "bridge";

/// Chromium keeps the worker of the helper extension in a profile from one start to the next, even when
/// its script changed (a new version, a new name): the profile then runs an old script, which cannot
/// reach the app. Once per new script, the hidden extensions page of the profile reloads the extension.
fn renew_bridge(org: &str) {
    let (Some(root), Some(worker)) = (theme_root(org), BRIDGE_WORKER.get()) else { return };
    if std::fs::read_to_string(root.join(BRIDGE_STAMP)).ok().as_deref() == Some(worker.as_str()) {
        return;
    }
    STATE.with(|s| {
        let mut state = s.borrow_mut();
        if !state.theme_queue.iter().any(|(o, f)| o == org && f.as_os_str().is_empty()) {
            state.theme_queue.push((org.to_string(), PathBuf::new()));
        }
    });
    theme_next();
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
        state.theme_queue.retain(|(o, f)| o != org || f.as_os_str().is_empty());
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
    let (bar, windows): (u32, Vec<(Window, BrowserView, Option<Bar>)>) = STATE.with(|s| {
        let state = s.borrow();
        (state.bar, state.tabs.iter().map(|t| (t.window.clone(), t.view.clone(), t.bar.clone())).collect())
    });
    for (window, view, marks) in &windows {
        paint_bar(window, view, marks.as_ref(), bar);
    }
    // The side panel shows the same color around its page while it loads.
    if let Some(window) = STATE.with(|s| s.borrow().side.as_ref().map(|p| p.window.clone())).filter(|_| bar != 0) {
        window.set_background_color(bar);
    }
}

/// Paints the bar around the toolbar of a tab, and its bookmarks bar: they are one surface, as in Chrome.
fn paint_bar(window: &Window, view: &BrowserView, marks: Option<&Bar>, bar: u32) {
    if bar == 0 {
        return;
    }
    window.set_background_color(bar);
    if let Some(toolbar) = view.chrome_toolbar() {
        toolbar.set_background_color(bar);
    }
    if let Some(marks) = marks {
        marks.panel.set_background_color(bar);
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
    let bridge = STATE.with(|s| s.borrow().theme_loading.as_ref().is_some_and(|(_, f)| f.as_os_str().is_empty()));
    let code = if bridge {
        // The helper extension loads its script anew (see `renew_bridge`).
        format!(
            "(async () => {{ const d = chrome.developerPrivate; \
               try {{ const all = await d.getExtensionsInfo(); \
                 for (const e of all.filter(e => e.name === 'Marcel Deck' && e.type === 'EXTENSION')) await d.reload(e.id, {{ failQuietly: true }}); }} catch (e) {{}} \
               document.title = '{THEME_DONE}'; }})();"
        )
    } else { format!(
        "(async () => {{ const d = chrome.developerPrivate; \
           try {{ await d.updateProfileConfiguration({{ inDeveloperMode: true }}); await d.loadUnpacked({{ failQuietly: true }}); }} catch (e) {{}} \
           document.title = '{THEME_DONE}'; }})();"
    ) };
    frame.execute_java_script(Some(&CefString::from(code.as_str())), Some(&CefString::from("chrome://extensions/")), 0);
}

/// The theme is installed: the page closes, the old folders of the organization go, and the next
/// theme (if the colors changed meanwhile, or for another organization) comes.
fn theme_done() {
    let (page, loading) = STATE.with(|s| {
        let mut state = s.borrow_mut();
        (state.theme_page.as_ref().map(|(w, _)| w.clone()), state.theme_loading.take())
    });
    let loading = loading.filter(|(org, folder)| {
        let bridge = folder.as_os_str().is_empty();
        if let (true, Some(root), Some(worker)) = (bridge, theme_root(org), BRIDGE_WORKER.get()) {
            let _ = std::fs::create_dir_all(&root);
            let _ = std::fs::write(root.join(BRIDGE_STAMP), worker);
        }
        !bridge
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
                    let error = if org_of(base_of(&tab)).is_some() { "The browser profile of this organization did not open." } else { "The organization of this session is not known." };
                    return answer(json!({ "ok": false, "error": error }));
                }
                tell(json!({ "type": "opened", "tab": tab, "select": false }));
            }
            answer(json!({ "ok": true }));
        }
        Some("close") => {
            if request["all"].as_bool().unwrap_or(false) {
                close_all_of(&tab);
            } else {
                close_now(&tab);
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
            STATE.with(|s| {
                let mut state = s.borrow_mut();
                if request["on"].as_bool().unwrap_or(false) {
                    *state.peek.entry(tab.clone()).or_insert(0) += 1;
                } else if let Some(n) = state.peek.get_mut(&tab) {
                    *n -= 1;
                    if *n == 0 {
                        state.peek.remove(&tab);
                    }
                }
            });
            arrange();
            answer(json!({ "ok": true }));
        }
        Some("cdp") => {
            let host = STATE.with(|s| {
                let mut state = s.borrow_mut();
                let t = state.tabs.iter_mut().find(|t| t.id == tab)?;
                let browser = t.view.browser()?;
                let host = browser.host()?;
                if t.observer.is_none() {
                    let mut observer = Answers::new(0);
                    t.observer = host.add_dev_tools_message_observer(Some(&mut observer));
                }
                // Page.disable drops the scripts of the page domain, `early_theme` with them: the page
                // joins again at its next visit to these pages of Chrome.
                if request["method"] == "Page.disable" && request["sessionId"].is_null() {
                    state.themed.remove(&browser.identifier());
                }
                Some(host)
            });
            let Some(host) = host else { return answer(json!({ "ok": false, "error": "no page" })) };
            let message = NEXT_MESSAGE.fetch_add(1, Ordering::Relaxed);
            let mut body = json!({ "id": message, "method": request["method"], "params": if request["params"].is_object() { request["params"].clone() } else { json!({}) } });
            // A target attached with `flatten` (a service worker, a frame) takes its commands by its session.
            if let Some(session) = request["sessionId"].as_str() {
                body["sessionId"] = json!(session);
            }
            let body = body.to_string();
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
    let script = r#"// Written by Marcel Deck at each start. A page that Chromium opens in a window of its own is
// closed there and handed to the app, which opens it as a tab (the app checks the address). The
// empty page of a window that Chrome makes for itself (after an extension is added) goes away.
chrome.tabs.onCreated.addListener(async tab => {
  try {
    const win = await chrome.windows.get(tab.windowId);
    if (win.type !== 'normal') return;
    let url = tab.pendingUrl || tab.url || '';
    if (!url) { await new Promise(r => setTimeout(r, 150)); const t = await chrome.tabs.get(tab.id); url = t.pendingUrl || t.url || ''; }
    await chrome.tabs.remove(tab.id);
    if (!url || url === 'about:blank' || /^chrome:\/\/(newtab|new-tab-page(-third-party)?)\/?$/.test(url)) return;
    await ready();
    fetch(APP + '/open/' + KEY + '?u=' + encodeURIComponent(url), { mode: 'no-cors' });
  } catch (e) { console.warn('Marcel Deck', e); }
});
// Chrome confirms an extension added from the Web Store in a window the app closes: the app says it.
chrome.management.onInstalled.addListener(async info => {
  if (info.type !== 'theme' && info.installType === 'normal') { await ready(); fetch(APP + '/installed/' + KEY + '?n=' + encodeURIComponent(info.name), { mode: 'no-cors' }); }
});
// The side panel of the app lists the extensions that are on: the app gets the list at each change
// (added, removed, turned on or off, loaded unpacked). Chromium writes its own files only later.
async function extensions() {
  const list = (await chrome.management.getAll()).filter(e => e.enabled && e.type === 'extension').map(e => e.id);
  await ready();
  await fetch(APP + '/extensions/' + KEY, { method: 'POST', body: JSON.stringify(list) });
}
for (const e of ['onInstalled', 'onUninstalled', 'onEnabled', 'onDisabled']) chrome.management[e].addListener(() => extensions().catch(e => console.warn('Marcel Deck', e)));
extensions().catch(e => console.warn('Marcel Deck', e));

// Bookmarks. Chrome shows no bookmarks bar in a tab of the app: the app draws it. This script sends it
// the bookmarks of this profile (with the icons of the bar) each time they change, and runs the changes
// the app asks for: it waits for them on /wait.
// The port and the key change at each start of the app: they are read from bridge.json, which the app
// writes then. Chromium keeps the script of the worker from one start to the next, so they cannot be in it.
let APP = '', KEY = '';
async function ready() {
  if (APP) return;
  const c = await (await fetch(chrome.runtime.getURL('bridge.json'), { cache: 'no-store' })).json();
  APP = 'http://127.0.0.1:' + c.port;
  KEY = c.key;
}
const icons = new Map();
let importing = false, timer = 0;
const pause = ms => new Promise(r => setTimeout(r, ms));
async function icon(url) {
  if (!/^https?:/.test(url)) return '';
  if (icons.has(url)) return icons.get(url);
  let hex = '';
  try {
    const r = await fetch(chrome.runtime.getURL('/_favicon/?pageUrl=' + encodeURIComponent(url) + '&size=32'));
    if (r.ok) hex = Array.from(new Uint8Array(await r.arrayBuffer()), b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {}
  icons.set(url, hex);
  return hex;
}
const plain = n => ({ id: n.id, parent: n.parentId || '', title: n.title || '', url: n.url || '', children: n.url ? [] : (n.children || []).map(plain) });
async function roots() {
  const [root] = await chrome.bookmarks.getTree();
  const kids = root.children || [];
  return {
    bar: kids.find(n => n.folderType === 'bookmarks-bar') || kids.find(n => n.id === '1') || kids[0],
    other: kids.find(n => n.folderType === 'other') || kids.find(n => n.id === '2'),
  };
}
async function send() {
  const { bar, other } = await roots();
  const items = (bar?.children || []).map(plain);
  for (const n of items.slice(0, 200)) if (n.url) n.icon = await icon(n.url);
  await ready();
  await fetch(APP + '/marks/' + KEY, { method: 'POST', body: JSON.stringify({ bar: items, other: other ? plain(other) : null }) });
}
function later() {
  clearTimeout(timer);
  timer = setTimeout(() => { if (!importing) send().catch(e => console.warn('Marcel Deck', e)); }, 250);
}
for (const e of ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered']) chrome.bookmarks[e].addListener(later);
chrome.bookmarks.onImportBegan.addListener(() => { importing = true; });
chrome.bookmarks.onImportEnded.addListener(() => { importing = false; later(); });
// A page of the bar got its icon: the bar takes it.
chrome.tabs.onUpdated.addListener((id, info, tab) => { if (info.favIconUrl && icons.has(tab.url)) { icons.delete(tab.url); later(); } });
async function put(parentId, list) {
  for (const n of list || []) {
    if (n.url) await chrome.bookmarks.create({ parentId, title: n.title || '', url: n.url }).catch(() => {});
    else { const f = await chrome.bookmarks.create({ parentId, title: n.title || '' }); await put(f.id, n.children); }
  }
}
async function run(op) {
  const home = (await roots()).bar?.id || '1';
  if (op.op === 'star') {
    // A page already bookmarked opens in the manager, where it can be changed (Chrome shows its bubble).
    const [hit] = op.force ? [] : await chrome.bookmarks.search({ url: op.url }).catch(() => []);
    if (hit) return fetch(APP + '/open/' + KEY + '?u=' + encodeURIComponent('chrome://bookmarks/?id=' + hit.parentId), { mode: 'no-cors' });
    await chrome.bookmarks.create({ parentId: home, title: op.title || op.url, url: op.url });
  } else if (op.op === 'starAll') {
    await put(home, [{ title: op.title, children: op.pages }]);
  } else if (op.op === 'remove') {
    await chrome.bookmarks.removeTree(op.id);
  } else if (op.op === 'import') {
    importing = true;
    try { await put(home, [{ title: op.title, children: op.other?.length ? [...op.bar, { title: op.otherTitle, children: op.other }] : op.bar }]); }
    finally { importing = false; later(); }
  } else if (op.op === 'sync') later();
}
async function poll() {
  for (;;) {
    try {
      await ready();
      const r = await fetch(APP + '/wait/' + KEY);
      for (const op of r.ok ? await r.json() : []) await run(op).catch(e => console.warn('Marcel Deck', e));
      if (!r.ok) { APP = ''; await pause(2000); }
    } catch (e) { APP = ''; await pause(2000); }
  }
}
// The service worker of an extension stops after 30 s without an event: a call to the extension API
// keeps this one awake, so that the app's requests are taken at once.
setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
chrome.runtime.onStartup.addListener(() => {});
later();
poll();
"#;
    // Chromium keeps the worker of an unpacked extension from one start to the next, whatever its file
    // says: a script with a new name (and a new version) is one it loads. Both follow the script (FNV-1a).
    let hash = script.bytes().fold(0x811c_9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x0100_0193));
    let version = format!("1.{}.{}", hash >> 16, hash & 0xffff);
    let worker = format!("bridge-{hash:08x}.js");
    // Its description shows in chrome://extensions: in the deck's language (Chromium reads it again at each start).
    let manifest = json!({
        "manifest_version": 3, "name": "Marcel Deck", "version": version,
        "description": crate::i18n::for_saved(&data_dir.join("browser-lang")).bridge_description,
        "permissions": ["tabs", "management", "bookmarks", "favicon"], "host_permissions": ["http://127.0.0.1/*"], "background": { "service_worker": worker }
    });
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).ok()?;
    // The scripts of earlier versions go.
    for entry in std::fs::read_dir(&dir).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("bridge") && name.ends_with(".js") && name != worker {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    std::fs::write(dir.join(&worker), script).ok()?;
    let _ = BRIDGE_WORKER.set(worker);
    std::fs::write(dir.join("bridge.json"), json!({ "port": port, "key": secret }).to_string()).ok()?;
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

/// The largest body the bridge reads (the bookmarks of a profile, with the icons of its bar).
const BODY_MAX: usize = 32 << 20;

/// A request to the bridge: its path, the organization of the profile it comes from (OrgProfile),
/// and its body. A connection that stops half way does not hold the bridge (2 s at most).
fn read_request(stream: &TcpStream) -> (String, Option<String>, Vec<u8>) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let _ = reader.read_line(&mut line);
    let (mut org, mut length) = (None, 0usize);
    for _ in 0..64 {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 || header.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.trim().eq_ignore_ascii_case(ORG_HEADER) {
                org = Some(value.trim().to_string()).filter(|o| valid_org(o));
            } else if name.trim().eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut body = vec![0u8; if length <= BODY_MAX { length } else { 0 }];
    if std::io::Read::read_exact(&mut reader, &mut body).is_err() {
        body.clear();
    }
    (line.split_whitespace().nth(1).unwrap_or_default().to_string(), org, body)
}

fn start_bridge(handle: &AppHandle) {
    let Some((listener, secret)) = BRIDGE.lock().unwrap().take() else { return };
    let handle = handle.clone();
    let prefix = format!("/open/{secret}?u=");
    let installed = format!("/installed/{secret}?n=");
    let (marks, wait, extensions) = (format!("/marks/{secret}"), format!("/wait/{secret}"), format!("/extensions/{secret}"));
    std::thread::spawn(expire_waits);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (path, org, body) = read_request(&stream);
            // The extension waits for the work of the app: its request stays open until there is some.
            if path == wait {
                if let Some(org) = org {
                    wait_for_work(org, stream);
                }
                continue;
            }
            let _ = (&stream).write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
            if path == marks {
                if let Some(org) = org {
                    take_marks(&handle, org, &body);
                }
                continue;
            }
            if path == extensions {
                if let (Some(org), Ok(list)) = (org, serde_json::from_slice::<Vec<String>>(&body)) {
                    live_extensions().insert(org.clone(), list.into_iter().filter(|id| id.len() == 32).collect());
                    tell(json!({ "type": "extensions", "org": org }));
                }
                continue;
            }
            let path = path.as_str();
            if let Some(name) = path.strip_prefix(installed.as_str()) {
                tell(json!({ "type": "installed", "name": percent_decode(name).chars().take(80).collect::<String>() }));
                continue;
            }
            let Some(encoded) = path.strip_prefix(prefix.as_str()) else { continue };
            let url = chrome_url(percent_decode(encoded));
            // A file that Chrome opens after its download (a PDF) comes only from here, never from Claude or a page.
            if !may_show_user(&url) || url == "about:blank" {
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
                // Chrome keeps its own pages once (settings, passwords…): the tab that shows one comes on show.
                if !open_in(&base, &url, true, url.starts_with("chrome://"), None) {
                    tell(json!({ "type": "full", "tab": base }));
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
    let dir = data_dir.to_path_buf();
    on_main(handle, move || load_closed(&dir));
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
    watch_keys();
    watch_clicks();
    watch_suggestions();
}
