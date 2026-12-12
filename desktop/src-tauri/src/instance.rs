//! One running app per data folder, decided before Chromium starts.
//!
//! The first launch locks a file in the data folder and listens on a local port, written next to it.
//! A later launch finds the file locked, connects to that port, which asks the first one to show its
//! window, and leaves. The same on macOS, Windows and Linux: Chromium locks its profile before any
//! Tauri plugin runs, so the single-instance plugin alone comes too late.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use tauri::{AppHandle, Manager};

static READY: OnceLock<(AppHandle, fn(&AppHandle))> = OnceLock::new();
/// The locked file and the port file, while this launch is the running one.
static HELD: Mutex<Option<(File, PathBuf)>> = Mutex::new(None);

/// False when another launch already runs for this data folder (it was asked to show its window).
pub fn claim(data_dir: &Path) -> bool {
    let _ = std::fs::create_dir_all(data_dir);
    let port_file = data_dir.join("instance.port");
    let Ok(lock) = OpenOptions::new().create(true).truncate(false).write(true).open(data_dir.join("instance.lock")) else { return true };
    match lock.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => {
            ask_to_show(&port_file);
            return false;
        }
        // A file system without locks: run, as without the guard.
        Err(std::fs::TryLockError::Error(_)) => return true,
    }
    // The socket of the guard of 0.5.0 (macOS, Linux), now unused.
    let _ = std::fs::remove_file(data_dir.join("instance.sock"));
    if let Ok(listener) = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)) {
        if let Ok(addr) = listener.local_addr() {
            let _ = std::fs::write(&port_file, addr.port().to_string());
        }
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut buffer = [0u8; 8];
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let read = stream.read(&mut buffer).unwrap_or(0);
                if &buffer[..read] != b"show" {
                    continue;
                }
                if let Some((handle, show)) = READY.get() {
                    let (handle, show) = (handle.clone(), *show);
                    let inner = handle.clone();
                    let _ = handle.run_on_main_thread(move || show(&inner));
                }
            }
        });
    }
    *HELD.lock().unwrap_or_else(|e| e.into_inner()) = Some((lock, port_file));
    true
}

/// The running launch may still be writing its port: a few tries, then give up quietly.
fn ask_to_show(port_file: &Path) {
    for _ in 0..20 {
        let port = std::fs::read_to_string(port_file).ok().and_then(|p| p.trim().parse::<u16>().ok());
        if let Some(port) = port {
            if let Ok(mut stream) = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), Duration::from_millis(500)) {
                let _ = stream.write_all(b"show");
                return;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Called once the app can show its window.
pub fn ready(handle: &AppHandle, show: fn(&AppHandle)) {
    let _ = READY.set((handle.clone(), show));
}

/// At exit, before a restart after an update: the next launch must find the folder free.
pub fn release() {
    if let Some((lock, port_file)) = HELD.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = std::fs::remove_file(port_file);
        let _ = lock.unlock();
    }
}
