//! Unlocking the deck with the system: Touch ID, or the password of the Mac session when Touch ID is missing or refused
//! (LocalAuthentication, policy "device owner"). Elsewhere the deck unlocks with its own code only.
//! The answer never travels through the page: on a yes, lib.rs writes on the server's stdin (see `desktop_unlock`).

#[cfg(target_os = "macos")]
mod mac {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    use std::sync::mpsc;

    pub fn kind() -> Option<&'static str> {
        // SAFETY: a fresh context, used on this thread only.
        unsafe {
            let ctx = LAContext::new();
            if ctx.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthenticationWithBiometrics).is_ok() {
                Some("touchid")
            } else if ctx.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthentication).is_ok() {
                Some("password")
            } else {
                None
            }
        }
    }

    /// Shows the system dialog and waits for its answer. Ok(false): cancelled or refused.
    pub fn ask(reason: &str) -> Result<bool, String> {
        let (tx, rx) = mpsc::channel();
        // SAFETY: the context lives until the reply came (rx.recv below); the reply only sends a bool.
        unsafe {
            let ctx = LAContext::new();
            let reply = RcBlock::new(move |ok: Bool, _error: *mut NSError| {
                let _ = tx.send(ok.as_bool());
            });
            ctx.evaluatePolicy_localizedReason_reply(LAPolicy::DeviceOwnerAuthentication, &NSString::from_str(reason), &reply);
            let answer = rx.recv().map_err(|e| e.to_string());
            drop(ctx);
            answer
        }
    }
}

#[cfg(target_os = "macos")]
pub use mac::{ask, kind};

#[cfg(not(target_os = "macos"))]
pub fn kind() -> Option<&'static str> {
    None
}

#[cfg(not(target_os = "macos"))]
pub fn ask(_reason: &str) -> Result<bool, String> {
    Err("unsupported".into())
}
