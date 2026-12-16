//! Linux: hands the keyboard to the page.
//!
//! The page is drawn by Chromium in an X11 window nested inside the GTK window. When the window is
//! activated, GTK puts the X keyboard focus on its own hidden 1x1 focus window, and nothing moves it to
//! Chromium's window: a click in a field shows the caret, but the keys never reach the page. CEF's
//! `set_focus` gives the page the logical focus; the X focus is then set here, on the first visible
//! child of CEF's window (Chromium's own window), as CEF itself does on its other hosts.

use cef::{ImplBrowser, ImplBrowserHost};
use std::os::raw::{c_int, c_uint, c_ulong};
use std::sync::OnceLock;
use x11_dl::xlib;

struct X11 {
    lib: xlib::Xlib,
    display: usize,
}

// The connection is used on the main thread only (the CEF UI thread, where `with_webview` runs).
unsafe impl Send for X11 {}
unsafe impl Sync for X11 {}

static X: OnceLock<Option<X11>> = OnceLock::new();

fn x11() -> Option<&'static X11> {
    X.get_or_init(|| {
        let lib = xlib::Xlib::open().ok()?;
        let display = unsafe { (lib.XOpenDisplay)(std::ptr::null()) };
        (!display.is_null()).then(|| X11 { lib, display: display as usize })
    })
    .as_ref()
}

/// Ignores the X errors of our own calls: Xlib's default handler would end the process.
unsafe extern "C" fn ignore(_: *mut xlib::Display, _: *mut xlib::XErrorEvent) -> c_int {
    0
}

/// Gives the page the logical and the keyboard focus. Does nothing outside X11 (no display).
pub fn focus_page(webview: &tauri::Webview) {
    let _ = webview.set_focus();
    let _ = webview.with_webview(|w| {
        // The app uses the type-erased runtime: the webview is the CEF runtime's own, behind `Any`.
        let Some(w) = w.downcast_ref::<tauri_runtime_cef::Webview>() else { return };
        let Some(host) = w.browser().host() else { return };
        let xid = host.window_handle() as c_ulong;
        if xid != 0 {
            focus_window(xid);
        }
    });
}

fn focus_window(xid: c_ulong) {
    let Some(x) = x11() else { return };
    let dpy = x.display as *mut xlib::Display;
    unsafe {
        let previous = (x.lib.XSetErrorHandler)(Some(ignore));
        let viewable = |w: c_ulong| {
            let mut a: xlib::XWindowAttributes = std::mem::zeroed();
            (x.lib.XGetWindowAttributes)(dpy, w, &mut a) != 0 && a.map_state == xlib::IsViewable
        };
        let mut target = xid;
        let (mut root, mut parent, mut children, mut count): (c_ulong, c_ulong, *mut c_ulong, c_uint) = (0, 0, std::ptr::null_mut(), 0);
        if (x.lib.XQueryTree)(dpy, xid, &mut root, &mut parent, &mut children, &mut count) != 0 && !children.is_null() {
            if let Some(child) = (0..count as usize).map(|i| *children.add(i)).find(|c| viewable(*c)) {
                target = child;
            }
            (x.lib.XFree)(children.cast());
        }
        if viewable(target) {
            (x.lib.XSetInputFocus)(dpy, target, xlib::RevertToParent, xlib::CurrentTime);
        }
        (x.lib.XSync)(dpy, xlib::False);
        (x.lib.XSetErrorHandler)(previous);
    }
}
