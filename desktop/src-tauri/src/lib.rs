//! Marcel Deck desktop app.
//!
//! This side launches, shows and stops: it starts the Node.js server (server/server.mjs), shows
//! its interface in a window, keeps a tray icon while the window is closed, and stops the server
//! with every Claude Code process when the app quits.

mod i18n;
mod instance;
mod lock;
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
    webview::{PermissionKind, PermissionResponse},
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
    /// The launch key of the server this app started: it proves to the server that the window is ours, and not a
    /// program that reaches 127.0.0.1 (see `local_url`). A new one for each start of the server.
    local_key: Mutex<String>,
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
    /// Local model engines (text, voice). Optional: a build without them still runs.
    llm: Option<PathBuf>,
    stt: Option<PathBuf>,
}

fn bundle_paths(app: &AppHandle) -> Result<Paths, String> {
    // Tauri puts the `externalBin` program next to the app's own executable, without the target suffix.
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = plain(exe.parent().unwrap_or(Path::new(".")).to_path_buf());
    let node = dir.join(if cfg!(windows) { "marcel-deck-node.exe" } else { "marcel-deck-node" });
    let res = plain(app.path().resource_dir().map_err(|e| e.to_string())?);
    let engine = |name: &str| Some(dir.join(if cfg!(windows) { format!("{name}.exe") } else { name.to_string() })).filter(|p| p.exists());
    let paths = Paths { node, script: res.join("server").join("server.mjs"), web: res.join("web"), llm: engine("marcel-deck-llm"), stt: engine("marcel-deck-stt") };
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
    // The server takes the key out of its environment at once: Claude and the terminals never see it.
    env.insert("MARCEL_DECK_LOCAL_KEY".into(), deck.local_key.lock().unwrap().clone().into());
    env.insert("PUBLIC_DIR".into(), paths.web.clone().into());
    // Engines of the bundle: absolute paths, set only when the file exists. An inherited value never stays.
    for (key, path) in [("MARCEL_DECK_LLM", &paths.llm), ("MARCEL_DECK_STT", &paths.stt)] {
        match path {
            Some(p) => env.insert(key.into(), p.clone().into()),
            None => env.remove(&OsString::from(key)),
        };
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
    }
}

/// The address that opens the deck in the window. The server trades the key for a cookie of this window, then
/// sends it to "/". Without a key (a server whose key file cannot be read), the bare address: the server then asks to open the deck from the app.
fn local_url(port: u16, key: &str) -> Url {
    let mut url = Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid local url");
    if !key.is_empty() {
        url.set_path("/api/auth/local");
        url.query_pairs_mut().append_pair("k", key);
    }
    url
}

/// 32 random bytes from the system, in hex.
fn new_local_key() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The key of a server that was not started by this app: it writes it in its data folder, for this user only.
fn key_of_running_server(data_dir: &Path) -> String {
    std::fs::read_to_string(data_dir.join("local.key")).map(|s| s.trim().to_string()).ok()
        .filter(|k| !k.is_empty() && k.len() <= 200 && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .unwrap_or_default()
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
    match new_local_key() {
        Ok(key) => *deck.local_key.lock().unwrap() = key,
        Err(e) => return fail(format!("no random key: {e}"), false),
    }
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
                // What the system can ask for a presence check (Touch ID, the password of the session, or nothing).
                server.say(&format!("os-kind {}", lock::kind().unwrap_or("none")));
                *deck.ports.lock().unwrap() = vec![port];
                deck.set_phase(Phase::Ready { port });
                if let Some(w) = main_window(app) {
                    let key = deck.local_key.lock().unwrap().clone();
                    let _ = w.navigate(local_url(port, &key));
                }
            }
            Some(Event::Locked(info)) => locked = Some(info),
            Some(Event::Confirm(ask)) => {
                // The system dialog waits for the person: not on this thread, which reads the events of the server.
                let (server, app) = (server.clone(), app.clone());
                thread::spawn(move || confirm_presence(&app, &server, &ask));
            }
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
    let key = deck.local_key.lock().unwrap().clone();
    main_window(&app).ok_or("no window")?.navigate(local_url(port, &key)).map_err(|e| e.to_string())
}

/// Shows the server that already owns the data folder in this window.
#[tauri::command]
fn startup_open_existing(app: AppHandle, deck: State<Deck>) -> Result<(), String> {
    let Phase::Locked { port, .. } = deck.phase.lock().unwrap().clone() else { return Err("no other server".into()) };
    if port == 0 {
        return Err("the other server has no port yet".into());
    }
    *deck.ports.lock().unwrap() = vec![port];
    let key = key_of_running_server(&deck.data_dir);
    main_window(&app).ok_or("no window")?.navigate(local_url(port, &key)).map_err(|e| e.to_string())
}

/// A presence check asked by the server (a critical action): the system dialog, then the answer on the server's stdin.
/// Anything but a clear yes is a no. `ask`: `{ id, reason, who }`, the reason being an index of `Strings::confirm`.
fn confirm_presence(app: &AppHandle, server: &Server, ask: &serde_json::Value) {
    const REASONS: [&str; 6] = ["bypass", "full", "pair", "secret", "lock", "privacy"];
    let id: String = ask["id"].as_str().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric()).take(32).collect();
    if id.is_empty() {
        return;
    }
    let strings = app.state::<Deck>().strings();
    let reason = REASONS.iter().position(|r| Some(*r) == ask["reason"].as_str()).map(|i| strings.confirm[i]);
    let yes = match reason {
        Some(text) => {
            let who: String = ask["who"].as_str().unwrap_or("").chars().filter(|c| !c.is_control()).take(60).collect();
            let text = if who.is_empty() { text.to_string() } else { format!("{text} ({who})") };
            lock::ask(&text).unwrap_or(false)
        }
        None => false,
    };
    server.say(&format!("confirm {id} {}", if yes { "yes" } else { "no" }));
}

/// How this computer can unlock the deck: "touchid", "password" (the session password), or nothing (the app code only).
#[tauri::command]
fn desktop_unlock_kind() -> Option<&'static str> {
    lock::kind()
}

/// Asks the system (Touch ID, or the password of the session). On a yes, tells the server on its stdin, with the code of
/// the authenticator app when the page has one. Returns false when the person cancelled.
#[tauri::command(async)]
fn desktop_unlock(app: AppHandle, otp: Option<String>) -> Result<bool, String> {
    let deck = app.state::<Deck>();
    let server = deck.server.lock().unwrap().clone().ok_or("no server")?;
    if !lock::ask(deck.strings().unlock_reason)? {
        return Ok(false);
    }
    let otp: String = otp.unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(16).collect();
    if !server.say(format!("unlock-os {otp}").trim_end()) {
        return Err("no server".into());
    }
    Ok(true)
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
    let lang = LANG_FILE.get().and_then(|f| std::fs::read_to_string(f).ok()).map(|s| s.trim().to_string()).filter(|id| LANGS.contains(&id.as_str()));
    serde_json::json!({ "version": app.package_info().version.to_string(), "os": std::env::consts::OS, "schemes": schemes, "lang": lang })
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

/// Decodes %XX in a link. Bytes that are not UTF-8 are replaced.
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
            if let Some(v) = hex {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The file or folder a link of a code editor points to, when it exists on this computer. An editor link looks like
/// "scheme://file/<absolute path>:<line>" (the template of the organization can put the path in a query too).
/// Any link that names no existing path is refused: a link to another application is not a link to an editor.
fn editor_path_exists(url: &Url) -> bool {
    let rest = url.as_str().split_once("://").map(|(_, r)| r).unwrap_or("");
    let rest = percent_decode(rest);
    // Without the fragment, the line ("#L12") and the column.
    let rest = rest.split('#').next().unwrap_or("");
    let strip_line = |s: &str| -> String {
        let mut s = s.to_string();
        for _ in 0..2 {
            if let Some(i) = s.rfind(':') {
                if i + 1 < s.len() && s[i + 1..].chars().all(|c| c.is_ascii_digit()) && i > 1 {
                    s.truncate(i);
                }
            }
        }
        s
    };
    // Each place that can start a path: after a "/", after "=" (a query value).
    let mut starts: Vec<usize> = rest.match_indices('/').map(|(i, _)| i + 1).collect();
    starts.extend(rest.match_indices('=').map(|(i, _)| i + 1));
    starts.into_iter().any(|i| {
        let tail = &rest[i..];
        let tail = tail.split('&').next().unwrap_or("");
        let cand = strip_line(tail);
        // Absolute path of this system: "/Users/me/x" (the slash before it is the one we cut at) or "C:/dir/x".
        let abs = if cfg!(windows) { cand.clone() } else { format!("/{cand}") };
        let looks_absolute = if cfg!(windows) { cand.len() > 2 && cand.as_bytes()[1] == b':' } else { i > 0 && !cand.is_empty() };
        looks_absolute && !cand.contains("..") && Path::new(&abs).exists()
    })
}

#[tauri::command]
fn desktop_open(app: AppHandle, deck: State<Deck>, url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|e| e.to_string())?;
    if !scheme_allowed(&deck, &parsed) {
        deck.log.line(&format!("refused to open a \"{}:\" link", parsed.scheme()));
        return Err(format!("Links of type \"{}:\" are not opened by the app.", parsed.scheme()));
    }
    // A web link goes to the browser as it is. Any other link is an editor link: it must name a path that exists.
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") && !editor_path_exists(&parsed) {
        deck.log.line(&format!("refused a \"{}:\" link: no path of this computer in it", parsed.scheme()));
        return Err("This link does not name a file or a folder of this computer.".into());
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

/// Dictation needs the microphone. Only the microphone, and only for a page of the local server (the window
/// shows nothing else). Camera and screen capture are refused; any other request keeps the system's default.
/// The wry version in use gives the handler the kind of permission and the webview, not the origin: the webview's URL is checked.
fn microphone_only(webview: tauri::Webview, kind: PermissionKind) -> PermissionResponse {
    match kind {
        PermissionKind::Microphone => {
            let local = webview.url().ok().is_some_and(|u| {
                u.scheme() == "http" && u.host_str() == Some("127.0.0.1") && webview.app_handle().state::<Deck>().ports.lock().unwrap().contains(&u.port_or_known_default().unwrap_or(0))
            });
            if local { PermissionResponse::Allow } else { PermissionResponse::Deny }
        }
        PermissionKind::Camera | PermissionKind::DisplayCapture => PermissionResponse::Deny,
        _ => PermissionResponse::Default,
    }
}

fn build_window(app: &AppHandle) -> tauri::Result<()> {
    let nav = app.clone();
    let window = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
        .title("Marcel Deck")
        .inner_size(1360.0, 860.0)
        .min_inner_size(420.0, 320.0)
        .background_color(tauri::window::Color(13, 15, 36, 255))
        .on_navigation(move |url| navigation_allowed(&nav, url))
        .on_permission_request(|webview, kind| microphone_only(webview, kind))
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
        tray = tray.icon_templated(tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?);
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

/// The file where the deck keeps the language the user picked.
static LANG_FILE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// The languages of the deck (web/i18n.js).
const LANGS: [&str; 10] = ["fr", "en", "es", "de", "it", "pt", "nl", "ja", "zh", "ko"];

fn lang_of(id: &str) -> Option<&'static str> {
    let id = id.trim().to_ascii_lowercase();
    let short = id.get(..2)?;
    LANGS.iter().find(|deck| **deck == short).copied()
}

/// The deck saves the language the user picked: the deck reads it back at each start (desktop_hello).
/// Without a choice, it follows the system. The native
/// texts (tray menu, folder and file choosers, start-up page) take it at once.
#[tauri::command]
fn desktop_lang(app: AppHandle, deck: State<Deck>, lang: String) {
    let Some(file) = LANG_FILE.get() else { return };
    let Some(id) = lang_of(&lang) else { return };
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    let data = data_dir(&home);
    // A second launch asks the first one to show its window, here, before anything else starts.
    if !instance::claim(&data) {
        return;
    }
    // The file keeps its old name: the language saved by an earlier version stays.
    let _ = LANG_FILE.set(data.join("browser-lang"));
    let mut builder = tauri::Builder::default()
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
            desktop_notify,
            desktop_open,
            desktop_pick_folder,
            desktop_pick_files,
            desktop_update_check,
            desktop_update_install,
            desktop_update_status,
            desktop_unlock_kind,
            desktop_unlock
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
                local_key: Mutex::new(String::new()),
            });
            match build_tray(&handle) {
                Ok(()) => app.state::<Deck>().has_tray.store(true, Ordering::SeqCst),
                Err(e) => log.line(&format!("no tray icon: {e}")),
            }
            build_window(&handle)?;
            instance::ready(&handle, show_window);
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
        RunEvent::Exit => {
            app.state::<Deck>().stop_server();
            instance::release();
        }
        _ => {}
    });
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn exists(link: &str) -> bool {
        editor_path_exists(&Url::parse(link).unwrap())
    }

    #[test]
    fn editor_links_must_name_a_path_that_exists() {
        assert!(exists("vscode://file/tmp:1"));
        assert!(exists("vscode://file/tmp"));
        assert!(exists("zed://file/tmp:12:3"));
        assert!(exists("jetbrains://open?file=/tmp&line=3"));
        assert!(!exists("vscode://file/no/such/folder-zz:1"));
        assert!(!exists("vscode://vscode.git/clone?url=https://example.com/repo.git"));
    }

    #[test]
    fn the_local_address_carries_the_key_only_when_there_is_one() {
        assert_eq!(local_url(3737, "").as_str(), "http://127.0.0.1:3737/");
        assert_eq!(local_url(3737, "ab12").as_str(), "http://127.0.0.1:3737/api/auth/local?k=ab12");
        assert_eq!(new_local_key().unwrap().len(), 64);
    }
}
