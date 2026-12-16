//! Marcel Deck desktop app.
//!
//! This side launches, shows and stops: it starts the Node.js server (server/server.mjs), shows
//! its interface in a window, keeps a tray icon while the window is closed, and stops the server
//! with every Claude Code process when the app quits. On macOS it also holds the pages of the
//! built-in browser (browser.rs).

#[cfg(target_os = "macos")]
mod browser;
#[cfg(target_os = "linux")]
mod linux_focus;
mod i18n;
mod instance;
mod server;

use std::{
    collections::{HashMap, VecDeque},
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, DragDropEvent, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use server::{Event, Log, Server, Tail};

const WINDOW: &str = "main";
/// Time the server gets to print its "ready" line, then to answer /api/health.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(15);
/// Time the server gets to stop its turns before everything is killed (server.mjs gives up after 5 s).
const STOP_GRACE: Duration = Duration::from_secs(6);

/// Links the interface may open outside the app: the web, mail, and code editors
/// ("vscode://file/…", "cursor://…", "zed://…"). Everything else is refused, `file:` included.
/// `MARCEL_DECK_OPEN_SCHEMES` (a list, in the environment of the login shell) adds schemes for an
/// editor that is not here, without a new build.
const OPEN_SCHEMES: &[&str] = &[
    "http", "https", "mailto",
    // VS Code and its forks
    "vscode", "vscode-insiders", "vscodium", "cursor", "windsurf", "positron", "trae", "kiro", "antigravity", "void",
    // Others
    "zed", "sublime", "subl", "txmt", "nova", "bbedit", "xcode", "fleet",
    // JetBrains
    "jetbrains", "idea", "webstorm", "pycharm", "phpstorm", "goland", "rubymine", "clion", "rider", "rustrover", "datagrip", "appcode", "android-studio",
];

#[derive(Clone, Serialize)]
#[serde(tag = "phase", rename_all = "lowercase")]
enum Phase {
    Starting,
    Ready { port: u16 },
    /// `after_start`: the server ran, then stopped by itself.
    Failed { detail: String, after_start: bool },
    /// Another server owns the data folder. `port` is 0 while that one is still starting.
    Locked { port: u16, mode: String },
}

struct Deck {
    /// The native texts, in the deck's language: they change when the user picks another one (`desktop_lang`).
    strings: Mutex<&'static i18n::Strings>,
    phase: Mutex<Phase>,
    server: Mutex<Option<Arc<Server>>>,
    /// One start at a time.
    launching: AtomicBool,
    quitting: AtomicBool,
    has_tray: AtomicBool,
    /// Address of the app's own start-up page, to come back to it when the server stops.
    startup_url: Mutex<Option<Url>>,
    /// Local ports the window may show: our server, or the server that owns the data folder.
    ports: Mutex<Vec<u16>>,
    /// Link schemes the user added with `MARCEL_DECK_OPEN_SCHEMES`.
    extra_schemes: Mutex<Vec<String>>,
    log: Arc<Log>,
    tail: Tail,
    data_dir: PathBuf,
}

impl Deck {
    fn strings(&self) -> &'static i18n::Strings {
        *self.strings.lock().unwrap()
    }

    fn set_phase(&self, phase: Phase) {
        *self.phase.lock().unwrap() = phase;
    }

    fn stop_server(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        if let Some(server) = self.server.lock().unwrap().take() {
            self.log.line("stopping the server");
            server.stop(STOP_GRACE);
        }
    }
}

// ---------- Paths and environment ----------

/// Windows: `\\?\C:\…` paths confuse Node.js. Give the plain form.
fn plain(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return PathBuf::from(rest.to_string());
            }
        }
    }
    path
}

/// The data folder: the same as a server started from the source code, so sessions and settings are shared.
/// `MARCEL_DECK_DATA_DIR` chooses another one (tests, a second profile).
fn data_dir(home: &Path) -> PathBuf {
    if let Some(dir) = std::env::var_os("MARCEL_DECK_DATA_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    // Same rule as server.mjs: the folder of the project's first name is used when it is the only one.
    let (current, legacy) = (home.join(".marcel-deck"), home.join(".claude-deck"));
    if !current.exists() && legacy.exists() {
        legacy
    } else {
        current
    }
}

struct Paths {
    node: PathBuf,
    script: PathBuf,
    web: PathBuf,
}

fn bundle_paths(app: &AppHandle) -> Result<Paths, String> {
    // Tauri puts the `externalBin` program next to the app's own executable, without the target suffix.
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = plain(exe.parent().unwrap_or(Path::new(".")).to_path_buf());
    #[allow(unused_mut)]
    let mut node = dir.join(if cfg!(windows) { "marcel-deck-node.exe" } else { "marcel-deck-node" });
    #[allow(unused_mut)]
    let mut res = plain(app.path().resource_dir().map_err(|e| e.to_string())?);
    // Linux packages (.deb, .rpm): Chromium needs its files next to the executable, so the executable lives in
    // `<prefix>/share/<product>/`, while Node.js is in `<prefix>/bin/` and the resources in `<prefix>/lib/<product>/`.
    // Tauri looks next to the real executable (the one in `share`): look in the package folders too.
    #[cfg(target_os = "linux")]
    if let Some(prefix) = dir.parent().and_then(Path::parent) {
        let product = app.config().product_name.clone().unwrap_or_else(|| "Marcel Deck".into());
        if !node.exists() && prefix.join("bin").join("marcel-deck-node").exists() {
            node = prefix.join("bin").join("marcel-deck-node");
        }
        if !res.join("server").exists() && prefix.join("lib").join(&product).join("server").exists() {
            res = prefix.join("lib").join(product);
        }
    }
    let paths = Paths { node, script: res.join("server").join("server.mjs"), web: res.join("web") };
    for p in [&paths.node, &paths.script, &paths.web] {
        if !p.exists() {
            return Err(format!("Missing from the app bundle: {}", p.display()));
        }
    }
    Ok(paths)
}

fn server_env(app: &AppHandle, paths: &Paths) -> HashMap<OsString, OsString> {
    let deck = app.state::<Deck>();
    let mut env: HashMap<OsString, OsString> = std::env::vars_os().collect();
    #[cfg(unix)]
    if let Some(shell) = server::login_shell_env(&paths.node, &deck.log) {
        env.extend(shell.into_iter().map(|(k, v)| (k.into(), v.into())));
    }
    if let Some(list) = env.get(&OsString::from("MARCEL_DECK_OPEN_SCHEMES")) {
        let ok = |s: &&str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)) && !["file", "javascript", "data", "blob", "about"].contains(s);
        *deck.extra_schemes.lock().unwrap() = list.to_string_lossy().to_ascii_lowercase().split([',', ' ']).filter(ok).map(String::from).collect();
    }
    // The server of the app is local only, on a port the system chooses.
    env.remove(&OsString::from("ALLOWED_HOSTS"));
    env.insert("PORT".into(), "0".into());
    env.insert("HOST".into(), "127.0.0.1".into());
    env.insert("DECK_RUNTIME".into(), "desktop".into());
    env.insert("DATA_DIR".into(), deck.data_dir.clone().into());
    env.insert("PUBLIC_DIR".into(), paths.web.clone().into());
    // The built-in browser lives in this process: the server reaches its pages through this socket.
    #[cfg(target_os = "macos")]
    if let Some(socket) = browser::socket() {
        env.insert("DECK_BROWSER_SOCKET".into(), socket.into());
    }
    // Default projects folder of a first start. Later the folder of each organization is in the settings.
    if env.get(&OsString::from("WORKSPACE")).map(|v| v.is_empty()).unwrap_or(true) {
        let docs = app.path().document_dir().or_else(|_| app.path().home_dir()).unwrap_or_else(|_| PathBuf::from("."));
        env.insert("WORKSPACE".into(), docs.into());
    }
    env
}

// ---------- Start and watch the server ----------

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(WINDOW)
}

fn show_window(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        // The pages of the built-in browser go back to their places (they stay out of sight while the
        // window is hidden), and what had the keyboard there keeps it (after the focus above).
        #[cfg(target_os = "macos")]
        let _ = app.run_on_main_thread(|| {
            browser::arrange();
            browser::refocus();
        });
    }
}

fn local_url(port: u16) -> Url {
    Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid local url")
}

fn launch(app: &AppHandle) {
    let deck = app.state::<Deck>();
    if deck.launching.swap(true, Ordering::SeqCst) {
        return;
    }
    deck.set_phase(Phase::Starting);
    let app = app.clone();
    thread::spawn(move || {
        supervise(&app);
        app.state::<Deck>().launching.store(false, Ordering::SeqCst);
    });
}

/// Runs for the whole life of one server process.
fn supervise(app: &AppHandle) {
    let deck = app.state::<Deck>();
    let fail = |detail: String, after_start: bool| {
        deck.log.line(&format!("failed: {detail}"));
        deck.set_phase(Phase::Failed { detail, after_start });
    };
    let tail_text = || deck.tail.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");

    let paths = match bundle_paths(app) {
        Ok(p) => p,
        Err(e) => return fail(e, false),
    };
    deck.tail.lock().unwrap().clear();
    let env = server_env(app, &paths);
    let (server, events) = match Server::spawn(&paths.node, &paths.script, &env, deck.log.clone(), deck.tail.clone()) {
        Ok(s) => s,
        Err(e) => return fail(format!("{}: {e}", paths.node.display()), false),
    };
    *deck.server.lock().unwrap() = Some(server.clone());
    if deck.quitting.load(Ordering::SeqCst) {
        // The user quit during the start: `stop_server` may have run before the line above.
        return deck.stop_server();
    }

    let started = Instant::now();
    let mut locked: Option<serde_json::Value> = None;
    let mut ready = false;
    loop {
        // Before "ready" the wait has a limit; after it, the loop sleeps until the server ends.
        let event = if ready {
            events.recv().ok()
        } else {
            match events.recv_timeout(START_TIMEOUT.saturating_sub(started.elapsed())) {
                Ok(e) => Some(e),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => None,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    server.stop(Duration::from_secs(1));
                    deck.server.lock().unwrap().take();
                    return fail(format!("{}\n\n{}", deck.strings().timeout, tail_text()), false);
                }
            }
        };
        match event {
            Some(Event::Ready { port }) => {
                if !server::wait_health(port, HEALTH_TIMEOUT) {
                    server.stop(Duration::from_secs(1));
                    deck.server.lock().unwrap().take();
                    return fail(format!("{}\n\n{}", deck.strings().timeout, tail_text()), false);
                }
                ready = true;
                deck.log.line(&format!("server ready on port {port}"));
                *deck.ports.lock().unwrap() = vec![port];
                #[cfg(target_os = "macos")]
                browser::set_deck_port(port);
                deck.set_phase(Phase::Ready { port });
                if let Some(w) = main_window(app) {
                    let _ = w.navigate(local_url(port));
                }
            }
            Some(Event::Locked(info)) => locked = Some(info),
            Some(Event::Exited(code)) => {
                deck.server.lock().unwrap().take();
                if deck.quitting.load(Ordering::SeqCst) {
                    return;
                }
                match locked {
                    Some(info) if code == Some(server::LOCK_EXIT_CODE) => {
                        let port = info["port"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(0);
                        let mode = info["runtime"].as_str().unwrap_or("native").to_string();
                        deck.log.line(&format!("the data folder belongs to another server ({mode}, port {port})"));
                        deck.set_phase(Phase::Locked { port, mode });
                    }
                    _ => fail(tail_text(), ready),
                }
                if ready {
                    // The interface is gone: come back to the app's own page, which shows the error.
                    if let (Some(w), Some(url)) = (main_window(app), deck.startup_url.lock().unwrap().clone()) {
                        let _ = w.navigate(url);
                    }
                    show_window(app);
                }
                return;
            }
            None => return,
        }
    }
}

// ---------- Commands of the start-up page (local content) ----------

#[tauri::command]
fn startup_state(deck: State<Deck>) -> serde_json::Value {
    let mut v = serde_json::to_value(&*deck.phase.lock().unwrap()).unwrap_or_default();
    v["strings"] = serde_json::to_value(deck.strings()).unwrap_or_default();
    v["log"] = deck.log.path.to_string_lossy().into();
    v
}

#[tauri::command]
fn startup_retry(app: AppHandle) {
    launch(&app);
}

/// The server is ready but this page is still on show: the first load of the deck came while the
/// start-up page itself was loading, and lost. Load it again.
#[tauri::command]
fn startup_open_ready(app: AppHandle, deck: State<Deck>) -> Result<(), String> {
    let Phase::Ready { port } = deck.phase.lock().unwrap().clone() else { return Err("not ready".into()) };
    main_window(&app).ok_or("no window")?.navigate(local_url(port)).map_err(|e| e.to_string())
}

/// Shows the server that already owns the data folder in this window.
#[tauri::command]
fn startup_open_existing(app: AppHandle, deck: State<Deck>) -> Result<(), String> {
    let Phase::Locked { port, .. } = deck.phase.lock().unwrap().clone() else { return Err("no other server".into()) };
    if port == 0 {
        return Err("the other server has no port yet".into());
    }
    *deck.ports.lock().unwrap() = vec![port];
    main_window(&app).ok_or("no window")?.navigate(local_url(port)).map_err(|e| e.to_string())
}

#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

// ---------- Commands of the deck interface (http://127.0.0.1:<port>, see web/desktop.js) ----------

#[tauri::command]
fn desktop_hello(app: AppHandle, deck: State<Deck>) -> serde_json::Value {
    deck.log.line("interface connected");
    let schemes: Vec<String> = OPEN_SCHEMES.iter().map(|s| s.to_string()).chain(deck.extra_schemes.lock().unwrap().iter().cloned()).collect();
    // The language the user picked in the deck: the interface's own storage is lost at each launch (its port changes).
    let lang = LANG_FILE.get().and_then(|f| std::fs::read_to_string(f).ok()).map(|s| s.trim().to_string()).filter(|id| CHROMIUM_LANGS.iter().any(|(deck, _)| deck == id));
    serde_json::json!({ "version": app.package_info().version.to_string(), "os": std::env::consts::OS, "schemes": schemes, "browser": cfg!(target_os = "macos"), "lang": lang })
}

/// Linux: gives the keyboard to the page. GTK keeps it on its own hidden focus window, so a click in a
/// field shows the caret but typing goes nowhere; web/desktop.js
/// asks for it on each click. Does nothing elsewhere.
#[tauri::command]
fn desktop_focus_page(webview: tauri::Webview) {
    #[cfg(target_os = "linux")]
    linux_focus::focus_page(&webview);
    #[cfg(not(target_os = "linux"))]
    let _ = webview;
}

/// Shows a system notification, but only when the user does not look at the deck: the window is
/// closed (the app is behind its tray icon), minimized, or not the front window. The native side
/// decides, because the web engines do not report a hidden window in the same way.
/// Returns whether the notification was sent.
#[tauri::command]
fn desktop_notify(app: AppHandle, window: WebviewWindow, title: String, body: Option<String>) -> Result<bool, String> {
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
        return Ok(false);
    }
    let clip = |s: &str, n: usize| s.chars().take(n).collect::<String>();
    let mut n = app.notification().builder().title(clip(&title, 200));
    if let Some(body) = body.as_deref().filter(|b| !b.is_empty()) {
        n = n.body(clip(body, 500));
    }
    n.show().map(|_| true).map_err(|e| e.to_string())
}

fn scheme_allowed(deck: &Deck, url: &Url) -> bool {
    OPEN_SCHEMES.contains(&url.scheme()) || deck.extra_schemes.lock().unwrap().iter().any(|s| s == url.scheme())
}

#[tauri::command]
fn desktop_open(app: AppHandle, deck: State<Deck>, url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|e| e.to_string())?;
    if !scheme_allowed(&deck, &parsed) {
        deck.log.line(&format!("refused to open a \"{}:\" link", parsed.scheme()));
        return Err(format!("Links of type \"{}:\" are not opened by the app.", parsed.scheme()));
    }
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|e| e.to_string())
}

/// The system's folder chooser. Returns the chosen folder, or nothing when the user cancels.
#[tauri::command]
async fn desktop_pick_folder(app: AppHandle, window: WebviewWindow, start: Option<String>) -> Option<String> {
    let title = app.state::<Deck>().strings().pick_folder;
    let mut dialog = app.dialog().file().set_title(title).set_parent(&window);
    if let Some(dir) = start.map(PathBuf::from).filter(|p| p.is_dir()) {
        dialog = dialog.set_directory(dir);
    }
    dialog.blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned())
}

/// Files to attach to a message: their paths go into the message (`@path`), the files themselves are not sent.
#[tauri::command]
async fn desktop_pick_files(app: AppHandle, window: WebviewWindow) -> Vec<String> {
    let title = app.state::<Deck>().strings().pick_files;
    app.dialog().file().set_title(title).set_parent(&window).blocking_pick_files()
        .unwrap_or_default().into_iter().filter_map(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect()
}

/// Files dropped on the window: the page gets their real paths (web/desktop.js), in CSS pixels.
fn drop_to_page(w: &WebviewWindow, kind: &str, paths: Option<&[PathBuf]>, pos: Option<tauri::PhysicalPosition<f64>>) {
    let scale = w.scale_factor().unwrap_or(1.0);
    let detail = serde_json::json!({
        "paths": paths.map(|p| p.iter().map(|x| x.to_string_lossy().into_owned()).collect::<Vec<_>>()),
        "x": pos.map(|p| p.x / scale), "y": pos.map(|p| p.y / scale),
    });
    let _ = w.eval(&format!("window.dispatchEvent(new CustomEvent({}, {{ detail: {} }}))", serde_json::json!(kind), detail));
}

// ---------- Window, tray, life cycle ----------

/// The window shows the app's own page and the local server, nothing else.
/// A web link that tries to load inside the window opens in the browser instead.
fn navigation_allowed(app: &AppHandle, url: &Url) -> bool {
    let local_host = matches!(url.host_str(), Some("127.0.0.1"));
    let ok = match url.scheme() {
        "tauri" | "about" | "blob" | "data" => true,
        "http" | "https" if url.host_str() == Some("tauri.localhost") => true,
        "http" if local_host => app.state::<Deck>().ports.lock().unwrap().contains(&url.port_or_known_default().unwrap_or(0)),
        _ => false,
    };
    if !ok && matches!(url.scheme(), "http" | "https" | "mailto") && !local_host {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
    ok
}

fn build_window(app: &AppHandle) -> tauri::Result<()> {
    let nav = app.clone();
    let window = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
        .title("Marcel Deck")
        .inner_size(1360.0, 860.0)
        .min_inner_size(420.0, 320.0)
        .background_color(tauri::window::Color(13, 15, 36, 255))
        .on_navigation(move |url| navigation_allowed(&nav, url))
        // Linux: the page lives in an X11 child window that never takes the keyboard by itself.
        .on_page_load(|_webview, _payload| {
            #[cfg(target_os = "linux")]
            if matches!(_payload.event(), tauri::webview::PageLoadEvent::Finished) {
                linux_focus::focus_page(AsRef::<tauri::Webview<_>>::as_ref(&_webview));
            }
        })
        .build()?;
    *app.state::<Deck>().startup_url.lock().unwrap() = window.url().ok();
    // Closing the window keeps the app (and the sessions) alive behind the tray icon.
    let (handle, w) = (app.clone(), window.clone());
    window.on_window_event(move |event| {
        if let WindowEvent::DragDrop(drop) = event {
            match drop {
                DragDropEvent::Enter { position, .. } | DragDropEvent::Over { position } => drop_to_page(&w, "marcel:drag-over", None, Some(*position)),
                DragDropEvent::Drop { paths, position } => drop_to_page(&w, "marcel:drop-paths", Some(paths), Some(*position)),
                DragDropEvent::Leave => drop_to_page(&w, "marcel:drag-leave", None, None),
                _ => {}
            }
            return;
        }
        #[cfg(target_os = "macos")]
        if let WindowEvent::Resized(_) = event {
            let _ = handle.run_on_main_thread(browser::arrange);
        }
        // The window comes back from the Dock, the app comes back to the front, a click on the title
        // bar: the page that had the keyboard takes it back, as in Chrome.
        #[cfg(target_os = "macos")]
        if let WindowEvent::Focused(true) = event {
            let _ = handle.run_on_main_thread(browser::deck_focused);
        }
        // Linux: the window manager gives the keyboard to the GTK window, not to the page inside it,
        // so fields could be clicked but not typed into. Hand it to the page each time.
        #[cfg(target_os = "linux")]
        if let WindowEvent::Focused(true) = event {
            linux_focus::focus_page(AsRef::<tauri::Webview<_>>::as_ref(&w));
        }
        if let WindowEvent::CloseRequested { api, .. } = event {
            if handle.state::<Deck>().has_tray.load(Ordering::SeqCst) {
                api.prevent_close();
                let _ = w.hide();
            } else {
                // No tray icon on this desktop: a hidden app could not be opened again.
                handle.exit(0);
            }
        }
    });
    Ok(())
}

/// The menu of the tray icon, in the deck's language.
fn tray_menu<R: tauri::Runtime>(app: &AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    let s = app.state::<Deck>().strings();
    let menu = MenuBuilder::new(app).item(&MenuItemBuilder::with_id("open", s.tray_open).build(app)?);
    #[cfg(feature = "updater")]
    let menu = menu.item(&MenuItemBuilder::with_id("update", s.tray_update).build(app)?);
    menu.separator().item(&MenuItemBuilder::with_id("quit", s.tray_quit).build(app)?).build()
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Marcel Deck")
        .menu(&tray_menu(app)?)
        // A click shows the window; the menu is on the secondary click (Linux shows the menu on any click).
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_window(app),
            "quit" => app.exit(0),
            #[cfg(feature = "updater")]
            "update" => updater::ask(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        });
    // macOS: a black "template" image that the menu bar colours. Elsewhere: the app icon.
    if cfg!(target_os = "macos") {
        tray = tray.icon(tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?).icon_as_template(true);
    } else if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// What the interface knows about updates (web/desktop.js, web/update.js).
/// `phase`: "idle", "available", "downloading", "installing" or "failed".
#[derive(Serialize, Clone, Default)]
struct UpdateInfo {
    /// False when this build cannot update itself (no updater in the build, or a Linux package).
    supported: bool,
    current: String,
    version: Option<String>,
    notes: Option<String>,
    phase: &'static str,
    downloaded: u64,
    total: Option<u64>,
    error: Option<String>,
}

/// Looks for a newer version in the GitHub releases. Nothing is downloaded.
#[tauri::command]
async fn desktop_update_check(app: AppHandle) -> UpdateInfo {
    updater::check(&app).await
}

/// Downloads and installs the version found by the last check, then restarts the app.
/// Returns at once: `desktop_update_status` tells the progress.
#[tauri::command]
fn desktop_update_install(app: AppHandle) -> Result<(), String> {
    updater::install(&app)
}

#[tauri::command]
fn desktop_update_status(app: AppHandle) -> UpdateInfo {
    updater::status(&app)
}

/// A build without the updater: the interface shows nothing about updates.
#[cfg(not(feature = "updater"))]
mod updater {
    use super::*;

    pub fn status(app: &AppHandle) -> UpdateInfo {
        UpdateInfo { current: app.package_info().version.to_string(), phase: "idle", ..Default::default() }
    }
    pub async fn check(app: &AppHandle) -> UpdateInfo {
        status(app)
    }
    pub fn install(_app: &AppHandle) -> Result<(), String> {
        Err("This build has no updater.".into())
    }
}

#[cfg(feature = "updater")]
mod updater {
    //! Updates from the GitHub releases. Compiled only with the `updater` feature, which needs a
    //! signing key pair and its public key in the configuration (see desktop/README.md).
    //! The interface asks and shows; this side checks the signature, downloads, installs and restarts.
    use super::*;
    use tauri_plugin_updater::{Update, UpdaterExt};

    #[derive(Default)]
    pub struct Updates {
        info: Mutex<UpdateInfo>,
        /// The update found by the last check, kept until the user installs it.
        pending: Mutex<Option<Update>>,
    }

    /// On Linux only an AppImage can replace itself; a .deb or .rpm belongs to the package manager.
    fn supported() -> bool {
        !cfg!(target_os = "linux") || std::env::var_os("APPIMAGE").is_some()
    }

    fn set(app: &AppHandle, change: impl FnOnce(&mut UpdateInfo)) -> UpdateInfo {
        let state = app.state::<Updates>();
        let mut info = state.info.lock().unwrap();
        change(&mut info);
        info.supported = supported();
        info.current = app.package_info().version.to_string();
        if info.phase.is_empty() {
            info.phase = "idle";
        }
        info.clone()
    }

    pub fn status(app: &AppHandle) -> UpdateInfo {
        set(app, |_| {})
    }

    pub async fn check(app: &AppHandle) -> UpdateInfo {
        let now = status(app);
        if !now.supported || now.phase == "downloading" || now.phase == "installing" {
            return now;
        }
        // The server holds files of the bundle: stop it before the installer replaces them.
        let stopper = app.clone();
        let found = match app.updater_builder().on_before_exit(move || stopper.state::<Deck>().stop_server()).build() {
            Ok(updater) => updater.check().await,
            Err(e) => Err(e),
        };
        match found {
            Ok(Some(update)) => {
                let (version, notes) = (update.version.clone(), update.body.clone());
                *app.state::<Updates>().pending.lock().unwrap() = Some(update);
                set(app, |i| *i = UpdateInfo { version: Some(version), notes, phase: "available", ..Default::default() })
            }
            Ok(None) => {
                *app.state::<Updates>().pending.lock().unwrap() = None;
                set(app, |i| *i = UpdateInfo::default())
            }
            Err(e) => {
                app.state::<Deck>().log.line(&format!("updater: {e}"));
                set(app, |i| *i = UpdateInfo { error: Some(e.to_string()), ..Default::default() })
            }
        }
    }

    pub fn install(app: &AppHandle) -> Result<(), String> {
        let update = app.state::<Updates>().pending.lock().unwrap().take().ok_or("No update to install: check first.")?;
        app.state::<Deck>().log.line(&format!("updater: installing {}", update.version));
        set(app, |i| {
            i.phase = "downloading";
            i.downloaded = 0;
            i.total = None;
            i.error = None;
        });
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let (on_chunk, on_done) = (app.clone(), app.clone());
            let done = update
                .download_and_install(
                    move |chunk, total| {
                        set(&on_chunk, |i| {
                            i.downloaded += chunk as u64;
                            i.total = total;
                        });
                    },
                    move || {
                        set(&on_done, |i| i.phase = "installing");
                    },
                )
                .await;
            match done {
                Ok(()) => {
                    app.state::<Deck>().log.line("updater: installed, restarting");
                    app.state::<Deck>().stop_server();
                    app.restart();
                }
                Err(e) => {
                    app.state::<Deck>().log.line(&format!("updater: {e}"));
                    set(&app, |i| {
                        i.phase = "failed";
                        i.error = Some(e.to_string());
                    });
                }
            }
        });
        Ok(())
    }

    /// Tray menu: shows the window and asks the interface to check and to say the result.
    pub fn ask(app: &AppHandle) {
        show_window(app);
        if let Some(w) = main_window(app) {
            let _ = w.eval("window.dispatchEvent(new CustomEvent('marcel:update-check', { detail: { manual: true } }))");
        }
    }
}

/// The folder of the Chromium profiles: a development build has its own, because it encrypts
/// cookies with another key.
pub fn chromium_root(data: &Path) -> PathBuf {
    data.join(if cfg!(debug_assertions) { "chromium-dev" } else { "chromium" })
}

/// The file where the deck keeps its language for Chromium (menus, dialogs and pages of the built-in browser).
static LANG_FILE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// The languages of the deck (web/i18n.js), as Chromium names its own.
const CHROMIUM_LANGS: [(&str, &str); 10] =
    [("fr", "fr"), ("en", "en-US"), ("es", "es"), ("de", "de"), ("it", "it"), ("pt", "pt-BR"), ("nl", "nl"), ("ja", "ja"), ("zh", "zh-CN"), ("ko", "ko")];

fn chromium_lang_of(id: &str) -> Option<&'static str> {
    let id = id.trim().to_ascii_lowercase();
    let short = id.get(..2)?;
    CHROMIUM_LANGS.iter().find(|(deck, _)| *deck == short).map(|(_, chromium)| *chromium)
}

/// Chromium's language: the deck's, as it saved it last; else the system's; else English.
fn chromium_lang(data: &Path) -> &'static str {
    let lang = std::fs::read_to_string(data.join("browser-lang"))
        .ok()
        .and_then(|id| chromium_lang_of(&id))
        .or_else(|| std::env::var("MARCEL_DECK_LANG").ok().or_else(sys_locale::get_locale).and_then(|tag| chromium_lang_of(&tag)))
        .unwrap_or("en-US");
    // Windows: Chromium's texts in a language are in `locales/<lang>.pak` next to the app. The installer
    // adds the languages of the deck (see .github/workflows/desktop.yml); a build without them stays in English.
    #[cfg(windows)]
    {
        let pak = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("locales").join(format!("{lang}.pak"))));
        if !pak.is_some_and(|p| p.is_file()) {
            return "en-US";
        }
    }
    lang
}

/// The deck saves the language the user picked: the deck reads it back at each start (desktop_hello),
/// and Chromium takes it at the next launch. Without a choice, both follow the system. The native
/// texts (tray menu, folder and file choosers, start-up page) take it at once.
#[tauri::command]
fn desktop_lang(app: AppHandle, deck: State<Deck>, lang: String) {
    let Some(file) = LANG_FILE.get() else { return };
    let Some(chromium) = chromium_lang_of(&lang) else { return };
    let id = CHROMIUM_LANGS.iter().find(|(_, c)| *c == chromium).map(|(deck, _)| *deck).unwrap_or("en");
    if std::fs::read_to_string(file).ok().as_deref().map(str::trim) != Some(id) {
        let _ = std::fs::write(file, id);
    }
    let strings = i18n::for_locale(id);
    if std::mem::replace(&mut *deck.strings.lock().unwrap(), strings).lang == strings.lang {
        return;
    }
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("main"), tray_menu(&app)) {
        let _ = tray.set_menu(Some(menu));
    }
}

/// Chromium asks to restart (the "Relaunch" button of chrome://flags or chrome://settings, see
/// browser.rs): Chromium alone must not restart, the app does, after the user agrees, so that its
/// server stops first and the sessions do not stop without a word. Never called on the main thread.
#[cfg(target_os = "macos")]
fn ask_relaunch(app: &AppHandle) {
    use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind};
    let s = app.state::<Deck>().strings();
    let mut dialog = app.dialog().message(s.relaunch_ask).title("Marcel Deck").kind(MessageDialogKind::Info).buttons(MessageDialogButtons::OkCancelCustom(s.relaunch.into(), s.cancel.into()));
    if let Some(w) = main_window(app) {
        dialog = dialog.parent(&w);
    }
    let app = app.clone();
    dialog.show(move |yes| {
        if yes {
            app.state::<Deck>().log.line("restart asked from a page of Chromium");
            app.request_restart();
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    let data = data_dir(&home);
    // Chromium locks its profile before any plugin runs, so the single-instance plugin comes too
    // late: a second launch asks the first one to show its window, here, before Chromium starts.
    if !instance::claim(&data) {
        return;
    }
    // The web engine. Its profile (cookies, extensions, history of the built-in browser) lives in
    // the data folder; a development build has its own, because it encrypts cookies with another key.
    let profile = chromium_root(&data);
    // The profiles of deleted organizations that were open: Chromium has let them go now.
    #[cfg(target_os = "macos")]
    if let Ok(list) = std::fs::read_to_string(profile.join(browser::TRASH)) {
        for name in list.lines().filter(|n| n.starts_with("Org-") && !n.contains(['/', '\\']) && !n.contains("..")) {
            let _ = std::fs::remove_dir_all(profile.join(name));
        }
        let _ = std::fs::remove_file(profile.join(browser::TRASH));
    }
    #[allow(unused_mut)]
    let _ = LANG_FILE.set(data.join("browser-lang"));
    // Chromium's own texts (menus, dialogs, its pages) in the language of the deck.
    let mut cef = tauri_runtime_cef::Cef::default().root_cache_path(profile).command_line_arg("lang", Some(chromium_lang(&data)));
    // A test build is signed anew at each build: macOS would ask for the keychain password at each
    // start. It encrypts cookies with Chromium's fixed key instead (its profiles are apart, see above).
    if cfg!(debug_assertions) {
        cef = cef.secret_storage(tauri_runtime_cef::SecretStorage::Mock);
    }
    // The built-in browser loads unpacked extensions: its own helper, which turns the pages that
    // ask for a window into tabs, and the ones the user put in the "extensions" folder.
    #[cfg(target_os = "macos")]
    {
        let mut extensions = browser::user_extensions(&data);
        extensions.extend(browser::prepare_bridge(&data));
        if !extensions.is_empty() {
            let list = extensions.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>().join(",");
            cef = cef.disable_features(["DisableLoadExtensionCommandLineSwitch"]).command_line_arg("load-extension", Some(list));
        }
        // Each organization has a profile of its own (browser.rs). The interface keeps the first one:
        // Chromium would otherwise start with the profile used last. Signing in to Chromium itself and
        // its sync only work in Google Chrome: they are off (signing in to Google sites is not).
        cef = cef
            .command_line_arg("profile-directory", Some("Default"))
            .command_line_arg("allow-browser-signin", Some("false"))
            .command_line_arg("disable-sync", None::<String>);
    }
    let mut builder = tauri::Builder::default()
        .runtime(cef)
        // First plugin: a second launch only shows the window of the first one.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    #[cfg(feature = "updater")]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build()).manage(updater::Updates::default());
    }
    builder = builder
        .invoke_handler(tauri::generate_handler![
            startup_state,
            startup_retry,
            startup_open_existing,
            startup_open_ready,
            app_quit,
            desktop_hello,
            desktop_lang,
            desktop_focus_page,
            desktop_notify,
            desktop_open,
            desktop_pick_folder,
            desktop_pick_files,
            desktop_update_check,
            desktop_update_install,
            desktop_update_status,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_place,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_close,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_devtools,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_side,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_reopen,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_remember,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_held,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_bar,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_answer,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_side_panels,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_tabs,
            #[cfg(target_os = "macos")]
            browser::desktop_browser_theme
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let home = app.path().home_dir().unwrap_or_else(|_| PathBuf::from("."));
            let data_dir = data_dir(&home);
            let log = Arc::new(Log::open(data_dir.join("logs").join("desktop.log")));
            log.line(&format!("Marcel Deck {} starts, data folder {}", app.package_info().version, data_dir.display()));
            app.manage(Deck {
                strings: Mutex::new(i18n::for_saved(&data_dir.join("browser-lang"))),
                phase: Mutex::new(Phase::Starting),
                server: Mutex::new(None),
                launching: AtomicBool::new(false),
                quitting: AtomicBool::new(false),
                has_tray: AtomicBool::new(false),
                startup_url: Mutex::new(None),
                ports: Mutex::new(Vec::new()),
                extra_schemes: Mutex::new(Vec::new()),
                log: log.clone(),
                tail: Arc::new(Mutex::new(VecDeque::new())),
                data_dir: data_dir.clone(),
            });
            match build_tray(&handle) {
                Ok(()) => app.state::<Deck>().has_tray.store(true, Ordering::SeqCst),
                Err(e) => log.line(&format!("no tray icon: {e}")),
            }
            build_window(&handle)?;
            instance::ready(&handle, show_window);
            #[cfg(target_os = "macos")]
            browser::setup(&handle, &data_dir, |line| log.line(line));
            launch(&handle);
            Ok(())
        });
    let app = builder.build(tauri::generate_context!()).expect("error while building the Marcel Deck app");
    app.run(|app, event| match event {
        // macOS: a click on the Dock icon while the window is hidden.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_window(app),
        // No code = "the last window closed". The app lives in the tray: stay.
        RunEvent::ExitRequested { code: None, api, .. } => {
            if app.state::<Deck>().has_tray.load(Ordering::SeqCst) {
                api.prevent_exit();
            }
        }
        // The app quits (app.exit): the pages of the built-in browser close without asking first.
        #[cfg(target_os = "macos")]
        RunEvent::ExitRequested { .. } => browser::quitting(),
        RunEvent::Exit => {
            app.state::<Deck>().stop_server();
            instance::release();
        }
        _ => {}
    });
}
