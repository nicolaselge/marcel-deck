//! The Node.js server as a child process: start it, read its lines, stop it with all its children.
//!
//! Unix: the server is the leader of its own process group; stopping signals the whole group.
//! Windows: the server is in a job object that kills every process of the tree when it closes.
//! Both: the server watches its standard input and stops by itself when this app goes away.

use std::{
    collections::{HashMap, VecDeque},
    ffi::OsString,
    fs::File,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{ChildStdin, Command, Stdio},
    sync::{mpsc, Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

/// Exit code of server.mjs when another live server owns the data folder.
pub const LOCK_EXIT_CODE: i32 = 75;
const READY_TAG: &str = "MARCEL_DECK_READY ";
const LOCKED_TAG: &str = "MARCEL_DECK_LOCKED ";
const CONFIRM_TAG: &str = "MARCEL_DECK_CONFIRM ";
/// Number of server lines kept for the error page.
const TAIL_LINES: usize = 30;

pub enum Event {
    /// The server listens on this port.
    Ready { port: u16 },
    /// Another server owns the data folder: `{ pid, port, runtime, url }`.
    Locked(serde_json::Value),
    /// The server asks for a presence check: `{ id, reason, who }`. The answer goes back with `Server::say("confirm <id> yes|no")`.
    Confirm(serde_json::Value),
    /// The server process ended.
    Exited(Option<i32>),
}

/// Log file of the desktop side (the server's own lines included), in `<data>/logs/desktop.log`.
pub struct Log {
    pub path: PathBuf,
    file: Mutex<Option<File>>,
}

impl Log {
    pub fn open(path: PathBuf) -> Self {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        // Start again when the file is large: this is a diagnostic aid, not a history.
        let big = std::fs::metadata(&path).map(|m| m.len() > 1_000_000).unwrap_or(false);
        let file = std::fs::OpenOptions::new().create(true).append(!big).write(true).truncate(big).open(&path).ok();
        Log { path, file: Mutex::new(file) }
    }

    pub fn line(&self, text: &str) {
        if let Some(f) = self.file.lock().unwrap().as_mut() {
            let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let _ = writeln!(f, "{secs} {text}");
        }
    }
}

/// Last lines printed by the server, for the error page.
pub type Tail = Arc<Mutex<VecDeque<String>>>;

fn remember(tail: &Tail, line: &str) {
    let mut t = tail.lock().unwrap();
    if t.len() == TAIL_LINES {
        t.pop_front();
    }
    t.push_back(line.chars().take(600).collect());
}

pub struct Server {
    // The process group, stopped by signals on macOS and Linux; Windows uses the job object.
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    exited: Arc<(Mutex<bool>, Condvar)>,
    #[cfg(windows)]
    job: win::Job,
}

impl Server {
    /// Starts `node script` with `env` as its whole environment.
    pub fn spawn(node: &Path, script: &Path, env: &HashMap<OsString, OsString>, log: Arc<Log>, tail: Tail) -> std::io::Result<(Arc<Server>, mpsc::Receiver<Event>)> {
        let mut cmd = Command::new(node);
        cmd.arg(script)
            .current_dir(script.parent().unwrap_or(Path::new(".")))
            .env_clear()
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0); // own group: one signal reaches the server and every Claude Code process
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(win::CREATE_NO_WINDOW); // node.exe is a console program: no black window
        }
        let mut child = cmd.spawn()?;
        let pid = child.id();
        #[cfg(windows)]
        let job = win::Job::for_child(&child);

        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let server = Arc::new(Server {
            pid,
            stdin: Mutex::new(child.stdin.take()),
            exited: Arc::new((Mutex::new(false), Condvar::new())),
            #[cfg(windows)]
            job,
        });
        log.line(&format!("server started, pid {pid}"));

        let (tx, rx) = mpsc::channel();
        let (out_done_tx, out_done_rx) = mpsc::channel::<()>();
        {
            let (tx, log, tail) = (tx.clone(), log.clone(), tail.clone());
            thread::spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    log.line(&format!("[out] {line}"));
                    if let Some(json) = line.strip_prefix(READY_TAG) {
                        let port = serde_json::from_str::<serde_json::Value>(json).ok().and_then(|v| v["port"].as_u64()).unwrap_or(0);
                        if let Ok(port) = u16::try_from(port) {
                            let _ = tx.send(Event::Ready { port });
                        }
                    } else if let Some(json) = line.strip_prefix(CONFIRM_TAG) {
                        if let Ok(v) = serde_json::from_str(json) {
                            let _ = tx.send(Event::Confirm(v));
                        }
                    } else if let Some(json) = line.strip_prefix(LOCKED_TAG) {
                        let _ = tx.send(Event::Locked(serde_json::from_str(json).unwrap_or_default()));
                    } else {
                        remember(&tail, &line);
                    }
                }
                let _ = out_done_tx.send(());
            });
        }
        {
            let (log, tail) = (log.clone(), tail.clone());
            thread::spawn(move || {
                for line in BufReader::new(stderr).lines() {
                    let Ok(line) = line else { break };
                    log.line(&format!("[err] {line}"));
                    remember(&tail, &line);
                }
            });
        }
        {
            let exited = server.exited.clone();
            thread::spawn(move || {
                let code = child.wait().ok().and_then(|s| s.code());
                // Let the reader finish the last lines first (not for ever: a grandchild can hold the pipe).
                let _ = out_done_rx.recv_timeout(Duration::from_millis(700));
                log.line(&format!("server ended, code {code:?}"));
                *exited.0.lock().unwrap() = true;
                exited.1.notify_all();
                let _ = tx.send(Event::Exited(code));
            });
        }
        Ok((server, rx))
    }

    fn wait_exit(&self, max: Duration) -> bool {
        let (lock, cond) = &*self.exited;
        let guard = lock.lock().unwrap();
        let (guard, _) = cond.wait_timeout_while(guard, max, |done| !*done).unwrap();
        *guard
    }

    /// Writes a line on the standard input of the server: a channel only this process holds (see the end of server.mjs).
    pub fn say(&self, line: &str) -> bool {
        use std::io::Write;
        let mut guard = self.stdin.lock().unwrap();
        let Some(stdin) = guard.as_mut() else { return false };
        stdin.write_all(format!("{line}\n").as_bytes()).and_then(|_| stdin.flush()).is_ok()
    }

    /// Stops the server and everything it started. Asks first (the server stops its turns and
    /// removes its lock), then kills what is left after `grace`.
    pub fn stop(&self, grace: Duration) {
        // Closing its standard input is the "please stop" message on every system.
        drop(self.stdin.lock().unwrap().take());
        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.pid as libc::pid_t), libc::SIGTERM);
        }
        let clean = self.wait_exit(grace);
        if clean {
            // Children that are finishing their own cleanup get a short moment.
            thread::sleep(Duration::from_millis(300));
        }
        #[cfg(unix)]
        unsafe {
            // The group still exists while one member lives; ESRCH when all are gone.
            libc::kill(-(self.pid as libc::pid_t), libc::SIGKILL);
        }
        #[cfg(windows)]
        self.job.terminate();
        if !clean {
            self.wait_exit(Duration::from_secs(2));
        }
    }
}

/// Waits until `GET /api/health` answers 200 on the local server.
pub fn wait_health(port: u16, max: Duration) -> bool {
    let until = Instant::now() + max;
    while Instant::now() < until {
        if health_ok(port) {
            return true;
        }
        thread::sleep(Duration::from_millis(120));
    }
    false
}

fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(800)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(800)));
    if write!(s, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = s.take(4096).read_to_string(&mut body);
    body.starts_with("HTTP/1.1 200") && body.contains("\"ok\":true")
}

/// The environment of the user's login shell (PATH from Homebrew, nvm, tokens set in ~/.zshrc…).
/// An app started from the Finder or a desktop launcher does not get it. `None` when the shell
/// does not answer in time or prints something else: the caller keeps the process environment.
#[cfg(unix)]
pub fn login_shell_env(node: &Path, log: &Log) -> Option<HashMap<String, String>> {
    use std::os::unix::process::CommandExt;
    const MARK: &str = "\u{1}MARCEL_DECK_ENV\u{1}";
    let fallback = if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/bash" };
    let shell = std::env::var("SHELL").ok().filter(|s| Path::new(s).is_absolute()).unwrap_or_else(|| fallback.into());
    if !Path::new(&shell).exists() {
        return None;
    }
    // The bundled Node prints the environment as JSON: no parsing of `env` output (values can hold line breaks).
    // Path and code travel as variables, so the command line needs no escaping in any shell.
    let mut cmd = Command::new(&shell);
    cmd.args(["-ilc", "\"$MARCEL_DECK_NODE\" -e \"$MARCEL_DECK_ENVJS\""])
        .env("MARCEL_DECK_NODE", node)
        .env("MARCEL_DECK_ENVJS", "const m=String.fromCharCode(1)+'MARCEL_DECK_ENV'+String.fromCharCode(1);process.stdout.write(m+JSON.stringify(process.env)+m)")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Own session: an interactive shell must not fight for the terminal this app may have been started from.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().ok()?;
    let pid = child.id() as libc::pid_t;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        // Stop at the second mark, not at the end of the stream: a program started by a shell
        // start-up file can keep the pipe open for ever.
        let (mut buf, mut chunk) = (Vec::new(), [0u8; 8192]);
        loop {
            match stdout.read(&mut chunk) {
                Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                _ => break,
            }
            if String::from_utf8_lossy(&buf).matches(MARK).count() >= 2 {
                break;
            }
        }
        let _ = tx.send(buf);
    });
    let out = rx.recv_timeout(Duration::from_secs(8));
    // Whatever happened, leave nothing behind (a shell start-up file can start background programs).
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
    let Ok(out) = out else {
        log.line(&format!("login shell {shell}: no answer in 8 s, using the app's own environment"));
        return None;
    };
    let text = String::from_utf8_lossy(&out);
    let start = text.find(MARK)? + MARK.len();
    let end = start + text[start..].find(MARK)?;
    let mut env: HashMap<String, String> = serde_json::from_str(&text[start..end]).ok()?;
    for k in ["MARCEL_DECK_NODE", "MARCEL_DECK_ENVJS", "PWD", "OLDPWD", "SHLVL", "_"] {
        env.remove(k);
    }
    log.line(&format!("login shell {shell}: {} variables", env.len()));
    Some(env)
}

#[cfg(windows)]
mod win {
    use std::{os::windows::io::AsRawHandle, process::Child, ptr};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
    };

    pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// A job object that kills all its processes when its last handle closes — also when this app crashes.
    pub struct Job(HANDLE);
    // A job handle can be used from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub fn for_child(child: &Child) -> Job {
            unsafe {
                let job = CreateJobObjectW(ptr::null(), ptr::null());
                if !job.is_null() {
                    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info as *const _ as *const _, std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32);
                    // Processes the server starts later join the job by inheritance.
                    AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE);
                }
                Job(job)
            }
        }

        pub fn terminate(&self) {
            if !self.0.is_null() {
                unsafe {
                    TerminateJobObject(self.0, 1);
                }
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }
}
