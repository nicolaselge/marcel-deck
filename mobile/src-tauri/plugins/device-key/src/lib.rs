//! The key of an Android phone, for the Marcel Deck mobile app.
//!
//! The key is made in the hardware keystore of the phone (Android Keystore, in its secure chip
//! when it has one). The private key cannot leave it, and each signature asks for the fingerprint,
//! the face or the screen lock of the phone. It is the Android side of the Secure Enclave key of
//! the iPhone (see `chip` in the app's `src/lib.rs`).

use serde::{Deserialize, Serialize};
use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    Manager, Runtime,
};

pub struct DeviceKey<R: Runtime>(PluginHandle<R>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Label<'a> {
    label: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignArgs<'a> {
    label: &'a str,
    /// Base64 (standard).
    message: String,
    /// The name of the computer, shown in the unlock prompt.
    computer: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Created {
    /// Public key, SPKI DER, base64 (standard).
    public_key: String,
}

#[derive(Deserialize)]
struct Signed {
    /// DER signature, base64 (standard).
    signature: String,
}

impl<R: Runtime> DeviceKey<R> {
    /// Makes a key under `label`. Gives its public key (SPKI DER, base64).
    pub fn create(&self, label: &str) -> Result<String, String> {
        self.0
            .run_mobile_plugin::<Created>("create", Label { label })
            .map(|c| c.public_key)
            .map_err(|e| e.to_string())
    }

    /// Signs `message` (base64) with SHA-256 after the owner unlocks the key. Gives a DER signature (base64).
    pub fn sign(&self, label: &str, message: String, computer: &str) -> Result<String, String> {
        self.0
            .run_mobile_plugin::<Signed>("sign", SignArgs { label, message, computer })
            .map(|s| s.signature)
            .map_err(|e| e.to_string())
    }

    pub fn forget(&self, label: &str) {
        let _ = self.0.run_mobile_plugin::<serde::de::IgnoredAny>("forget", Label { label });
    }
}

pub trait DeviceKeyExt<R: Runtime> {
    fn device_key(&self) -> &DeviceKey<R>;
}

impl<R: Runtime, T: Manager<R>> DeviceKeyExt<R> for T {
    fn device_key(&self) -> &DeviceKey<R> {
        self.state::<DeviceKey<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("device-key")
        .setup(|app, api| {
            let handle = api.register_android_plugin("io.github.nicolaselge.marceldeck.devicekey", "DeviceKeyPlugin")?;
            app.manage(DeviceKey(handle));
            Ok(())
        })
        .build()
}
