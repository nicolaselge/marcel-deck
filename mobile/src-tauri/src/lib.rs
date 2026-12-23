//! Mobile app of Marcel Deck.
//!
//! It pairs this phone with a computer, signs in with a key that never leaves the phone,
//! then shows the deck of that computer in the web view. The deck itself is served by the
//! computer: this app holds no session data and no project file.
//!
//! The sign-in is the one of `server/auth.mjs`: the computer sends a nonce, the phone signs
//! it (ECDSA P-256), the computer answers with a session, then a one-time ticket that the
//! web view trades for a cookie.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use p256::ecdsa::SigningKey;
#[cfg(not(target_os = "android"))]
use p256::ecdsa::{signature::Signer, Signature};
#[cfg(not(target_os = "android"))]
use p256::pkcs8::EncodePublicKey;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;

const WINDOW: &str = "main";
/// The deck reads this to know that it runs inside the app (see `inShell` in web/app.js).
const MARK: &str = "window.__MARCEL_DECK_MOBILE__ = true;";
/// The deck goes back to the first page of the app with a link of this scheme.
const HOME_SCHEME: &str = "marceldeck";
const KEYCHAIN: &str = "io.github.nicolaselge.marceldeck.mobile";

/// A computer this phone is paired with. `id` is the name the computer gave to this phone.
#[derive(Clone, Serialize, Deserialize)]
struct Computer {
    id: String,
    name: String,
    urls: Vec<String>,
    /// Name of the key in the secure chip (iPhone) or the keystore (Android) of the phone. Without it the key is a plain one, in the keychain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chip: Option<String>,
}

/// What the QR code of the computer holds (`pairingCard` in server/server.mjs).
#[derive(Deserialize)]
struct PairLink {
    v: u32,
    name: String,
    urls: Vec<String>,
    code: String,
}

struct Shell {
    home: Mutex<Option<Url>>,
    /// A pairing link that opened the app (the camera of the phone read the QR code), until the first page takes it.
    pending: Mutex<Option<String>>,
    /// Origins of the paired computers: the only places the web view may go to.
    origins: Arc<Mutex<Vec<String>>>,
}

// ---------- The paired computers (a small file) and their keys (the keychain) ----------

fn list_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("computers.json"))
}

fn computers(app: &AppHandle) -> Vec<Computer> {
    list_file(app)
        .ok()
        .and_then(|f| fs::read(f).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_computers(app: &AppHandle, list: &[Computer]) -> Result<(), String> {
    fs::write(
        list_file(app)?,
        serde_json::to_vec(list).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let origins: Vec<String> = list
        .iter()
        .flat_map(|c| c.urls.iter())
        .filter_map(|u| origin_of(u))
        .collect();
    *app.state::<Shell>().origins.lock().unwrap() = origins;
    Ok(())
}

/// True when plain http is fine for this host: the traffic stays on this phone's own network. Loopback, private ranges
/// (10/8, 172.16/12, 192.168/16), link-local, the range of Tailscale (100.64/10), unique-local IPv6 (fd00::/8) and
/// the names `localhost`, `*.local` and `*.ts.net`. Everything else must use https.
fn plain_http_ok(host: &str) -> bool {
    let host = host.trim_matches(|c| c == '[' || c == ']').trim_end_matches('.').to_ascii_lowercase();
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            let [a, b, ..] = ip.octets();
            ip.is_loopback() || ip.is_private() || ip.is_link_local() || (a == 100 && (64..128).contains(&b))
        }
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback() || (ip.segments()[0] & 0xff00) == 0xfd00 || (ip.segments()[0] & 0xffc0) == 0xfe80,
        Err(_) => host == "localhost" || host.ends_with(".local") || host.ends_with(".ts.net"),
    }
}

/// The origin of an address the app may talk to: https anywhere, http only on a private network (see `plain_http_ok`).
fn origin_of(url: &str) -> Option<String> {
    let u = Url::parse(url).ok()?;
    let ok = match u.scheme() {
        "https" => true,
        "http" => u.host_str().is_some_and(plain_http_ok),
        _ => false,
    };
    ok.then(|| u.origin().ascii_serialization())
}

// A plain key (a phone without a secure chip) lives in the keychain of the system.
// iPhone: written with the rule "only while the phone is unlocked, never copied to another device or a backup"
// (kSecAttrAccessibleWhenUnlockedThisDeviceOnly). The default of the keychain crate is weaker: it allows backups.
#[cfg(target_os = "ios")]
mod plain {
    use security_framework::{
        access_control::{ProtectionMode, SecAccessControl},
        passwords::{delete_generic_password, get_generic_password, set_generic_password_options},
        passwords_options::PasswordOptions,
    };

    pub fn put(service: &str, id: &str, secret: &[u8]) -> Result<(), String> {
        let access = SecAccessControl::create_with_protection(Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly), 0)
            .map_err(|e| e.to_string())?;
        let mut options = PasswordOptions::new_generic_password(service, id);
        options.set_access_control(access);
        set_generic_password_options(secret, options).map_err(|e| e.to_string())
    }
    pub fn get(service: &str, id: &str) -> Result<Vec<u8>, String> {
        get_generic_password(service, id).map_err(|e| e.to_string())
    }
    pub fn delete(service: &str, id: &str) {
        let _ = delete_generic_password(service, id);
    }
}

#[cfg(all(not(target_os = "android"), not(target_os = "ios")))]
mod plain {
    fn entry(service: &str, id: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(service, id).map_err(|e| e.to_string())
    }
    pub fn put(service: &str, id: &str, secret: &[u8]) -> Result<(), String> {
        entry(service, id)?.set_secret(secret).map_err(|e| e.to_string())
    }
    pub fn get(service: &str, id: &str) -> Result<Vec<u8>, String> {
        entry(service, id)?.get_secret().map_err(|e| e.to_string())
    }
    pub fn delete(service: &str, id: &str) {
        if let Ok(e) = entry(service, id) {
            let _ = e.delete_credential();
        }
    }
}

#[cfg(not(target_os = "android"))]
fn key_of(id: &str) -> Result<SigningKey, String> {
    let secret = plain::get(KEYCHAIN, id).map_err(|_| "refused".to_string())?;
    SigningKey::from_slice(&secret).map_err(|_| "refused".to_string())
}

/// The key of this phone in its secure chip (Secure Enclave). The private key cannot leave the chip,
/// and each signature asks for Face ID, Touch ID or the code of the phone.
#[cfg(target_os = "ios")]
mod chip {
    use core_foundation::{
        base::ToVoid, boolean::CFBoolean, dictionary::CFMutableDictionary, number::CFNumber,
        string::CFString,
    };
    use security_framework::{
        access_control::{ProtectionMode, SecAccessControl},
        item::{ItemClass, ItemSearchOptions, KeyClass, Reference, SearchResult},
        key::{Algorithm, SecKey},
    };
    use security_framework_sys::{
        access_control::{kSecAccessControlPrivateKeyUsage, kSecAccessControlUserPresence},
        item::{
            kSecAttrAccessControl, kSecAttrIsPermanent, kSecAttrKeySizeInBits, kSecAttrKeyType,
            kSecAttrKeyTypeECSECPrimeRandom, kSecAttrLabel, kSecAttrTokenID,
            kSecAttrTokenIDSecureEnclave, kSecPrivateKeyAttrs,
        },
    };

    /// Makes a key under `label`. `None` when the phone has no chip or no code: the caller falls back to a plain key.
    #[allow(deprecated)] // `SecKey::new` leaves out the access rule on iOS: the attributes are written here.
    pub fn create(label: &str) -> Option<SecKey> {
        let access = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
            kSecAccessControlPrivateKeyUsage | kSecAccessControlUserPresence,
        )
        .ok()?;
        let name = CFString::new(label);
        let bits = CFNumber::from(256i32);
        unsafe {
            let private = CFMutableDictionary::from_CFType_pairs(&[
                (kSecAttrIsPermanent.to_void(), CFBoolean::true_value().to_void()),
                (kSecAttrAccessControl.to_void(), access.to_void()),
            ]);
            let attributes = CFMutableDictionary::from_CFType_pairs(&[
                (kSecAttrKeyType.to_void(), kSecAttrKeyTypeECSECPrimeRandom.to_void()),
                (kSecAttrKeySizeInBits.to_void(), bits.to_void()),
                (kSecAttrTokenID.to_void(), kSecAttrTokenIDSecureEnclave.to_void()),
                (kSecAttrLabel.to_void(), name.to_void()),
                (kSecPrivateKeyAttrs.to_void(), private.to_void()),
            ]);
            SecKey::generate(attributes.to_immutable()).ok()
        }
    }

    pub fn find(label: &str) -> Option<SecKey> {
        let found = ItemSearchOptions::new()
            .class(ItemClass::key())
            .key_class(KeyClass::private())
            .label(label)
            .load_refs(true)
            .limit(1)
            .search()
            .ok()?;
        found.into_iter().find_map(|item| match item {
            SearchResult::Ref(Reference::Key(key)) => Some(key),
            _ => None,
        })
    }

    /// The public key, as an uncompressed point (X9.63).
    pub fn public(key: &SecKey) -> Option<Vec<u8>> {
        Some(key.public_key()?.external_representation()?.to_vec())
    }

    /// Signs with SHA-256; the phone asks its owner first. The signature is in DER, which the computer takes too.
    pub fn sign(key: &SecKey, message: &[u8]) -> Option<Vec<u8>> {
        key.create_signature(Algorithm::ECDSASignatureMessageX962SHA256, message).ok()
    }

    pub fn forget(label: &str) {
        if let Some(key) = find(label) {
            let _ = key.delete();
        }
    }
}

/// A new key for a new computer: in the secure chip when the phone has one. Gives the name of the key
/// in the chip (if any) and the public key, as the computer reads it (SPKI, DER).
#[cfg(mobile)]
fn new_label() -> String {
    use rand_core::RngCore;
    let mut random = [0u8; 8];
    rand_core::OsRng.fill_bytes(&mut random);
    format!("{KEYCHAIN}.{}", random.iter().map(|b| format!("{b:02x}")).collect::<String>())
}

#[allow(unused_variables)]
fn new_key(app: &AppHandle) -> Result<(Option<String>, Option<SigningKey>, Vec<u8>), String> {
    // Android: always in the keystore of the phone (plugins/device-key); there is no keychain to keep a plain key.
    #[cfg(target_os = "android")]
    {
        use base64::engine::general_purpose::STANDARD;
        use tauri_plugin_device_key::DeviceKeyExt;
        let label = new_label();
        let public = app.device_key().create(&label).map_err(|_| "no-key".to_string())?;
        let der = STANDARD.decode(public).map_err(|_| "no-key".to_string())?;
        return Ok((Some(label), None, der));
    }
    #[cfg(target_os = "ios")]
    {
        let label = new_label();
        // Used only if the key can be found again by its name: a key the app cannot find later would lock the phone out.
        if let Some(point) = chip::create(&label).and_then(|_| chip::find(&label)).and_then(|key| chip::public(&key)) {
            let der = p256::PublicKey::from_sec1_bytes(&point)
                .map_err(|e| e.to_string())?
                .to_public_key_der()
                .map_err(|e| e.to_string())?;
            return Ok((Some(label), None, der.as_bytes().to_vec()));
        }
        chip::forget(&label);
    }
    #[cfg(not(target_os = "android"))]
    {
        let key = SigningKey::random(&mut rand_core::OsRng);
        let der = key.verifying_key().to_public_key_der().map_err(|e| e.to_string())?;
        Ok((None, Some(key), der.as_bytes().to_vec()))
    }
}

/// Signs the challenge of a computer. "locked": the owner of the phone did not unlock the key.
#[allow(unused_variables)]
fn sign(app: &AppHandle, computer: &Computer, message: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "android")]
    {
        use base64::engine::general_purpose::STANDARD;
        use tauri_plugin_device_key::DeviceKeyExt;
        let label = computer.chip.as_deref().ok_or("refused")?;
        let signature = app
            .device_key()
            .sign(label, STANDARD.encode(message), &computer.name)
            .map_err(|e| if e.contains("refused") { "refused".to_string() } else { "locked".to_string() })?;
        return STANDARD.decode(signature).map_err(|_| "locked".to_string());
    }
    #[cfg(target_os = "ios")]
    if let Some(label) = &computer.chip {
        let key = chip::find(label).ok_or("refused")?;
        return chip::sign(&key, message).ok_or_else(|| "locked".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let signature: Signature = key_of(&computer.id)?.sign(message);
        Ok(signature.to_bytes().to_vec())
    }
}

/// Removes the key of a computer from the chip or the keystore of the phone.
#[allow(unused_variables)]
fn forget_key(app: &AppHandle, label: &str) {
    #[cfg(target_os = "ios")]
    chip::forget(label);
    #[cfg(target_os = "android")]
    {
        use tauri_plugin_device_key::DeviceKeyExt;
        app.device_key().forget(label);
    }
}

// ---------- Talking to a computer ----------

fn agent(seconds: u64) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(seconds))
        .redirects(0)
        .build()
}

/// POST with a JSON body. `Err("refused")` when the computer answers no, `Err("unreachable")` when it does not answer.
fn post(url: &str, body: Value, bearer: Option<&str>) -> Result<Value, String> {
    let mut req = agent(10).post(url);
    if let Some(token) = bearer {
        req = req.set("authorization", &format!("Bearer {token}"));
    }
    match req.send_json(body) {
        Ok(res) => res
            .into_json::<Value>()
            .map_err(|_| "unreachable".to_string()),
        Err(ureq::Error::Status(..)) => Err("refused".into()),
        Err(_) => Err("unreachable".into()),
    }
}

/// An address of a private network that follows the phone: Tailscale gives 100.64.0.0/10 and *.ts.net names.
fn private_net(url: &str) -> bool {
    let Some(host) = Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)) else {
        return false;
    };
    if host.ends_with(".ts.net") {
        return true;
    }
    match host.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => {
            let [a, b, ..] = ip.octets();
            a == 100 && (64..128).contains(&b)
        }
        Err(_) => false,
    }
}

/// The first address that answers as a Marcel Deck. All are tried at once: a phone on the
/// home network and a phone on a private network do not reach the same one.
///
/// It tries again for a while: the first time, iOS asks the user to allow the local network,
/// and every connection fails until the user answers.
fn reach(urls: &[String]) -> Option<String> {
    // A saved address that breaks the network rule is not tried (a file written by an older version).
    let urls: &[String] = &urls.iter().filter(|u| origin_of(u).is_some()).cloned().collect::<Vec<_>>();
    let until = Instant::now() + Duration::from_secs(20);
    loop {
        let started = Instant::now();
        let (tx, rx) = mpsc::channel();
        for url in urls.iter().cloned() {
            let tx = tx.clone();
            thread::spawn(move || {
                let ok = agent(4)
                    .get(&format!("{url}/api/auth/hello"))
                    .call()
                    .ok()
                    .and_then(|r| r.into_json::<Value>().ok())
                    .is_some_and(|v| v["app"] == "marcel-deck");
                let _ = tx.send(ok.then_some(url));
            });
        }
        drop(tx);
        // The private network (Tailscale: 100.64.0.0/10, *.ts.net) answers wherever the phone is: when the home Wi-Fi
        // answers first, the private address still gets a short moment, so that leaving home does not cut the deck.
        let mut first = None;
        let mut wait_until: Option<Instant> = None;
        loop {
            let next = match wait_until {
                Some(t) => match rx.recv_timeout(t.saturating_duration_since(Instant::now())) {
                    Ok(v) => Some(v),
                    Err(_) => None,
                },
                None => rx.recv().ok(),
            };
            let Some(answer) = next else { break };
            let Some(url) = answer else { continue };
            if private_net(&url) {
                return Some(url);
            }
            if first.is_none() {
                if !urls.iter().any(|u| private_net(u)) {
                    return Some(url);
                }
                first = Some(url);
                wait_until = Some(Instant::now() + Duration::from_millis(900));
            }
        }
        if first.is_some() {
            return first;
        }
        if Instant::now() >= until {
            return None;
        }
        // A refusal comes back at once: wait a little, not to spin.
        thread::sleep(Duration::from_millis(1500).saturating_sub(started.elapsed()));
    }
}

/// The six digits both sides show while a pairing waits: the first four bytes of SHA-256 of
/// "marcel-deck-pair-v1\n" + pairing code + "\n" + the public key as sent, as a number, modulo 10^6.
/// Same rule as `pairDigits` in server/auth.mjs.
fn pair_digits(code: &str, public_key: &str) -> String {
    let h = Sha256::digest(format!("marcel-deck-pair-v1\n{code}\n{public_key}").as_bytes());
    format!("{:06}", u32::from_be_bytes([h[0], h[1], h[2], h[3]]) % 1_000_000)
}

/// Asks the computer every two seconds where the pairing stands, for five minutes at most. Gives the id of this
/// device once the person accepted. "pair-declined": the person refused. "pair-failed": too old, or unknown.
fn wait_for_accept(url: &str, waiting: &str) -> Result<String, String> {
    let until = Instant::now() + Duration::from_secs(5 * 60 + 10);
    let mut misses = 0;
    while Instant::now() < until {
        thread::sleep(Duration::from_secs(2));
        match post(&format!("{url}/api/auth/pair/state"), json!({ "id": waiting }), None) {
            Ok(v) => {
                misses = 0;
                match v["state"].as_str() {
                    Some("accepted") => return text(&v["device"], "id"),
                    Some("refused") => return Err("pair-declined".into()),
                    Some("pending") => {}
                    _ => return Err("pair-failed".into()),
                }
            }
            // A network blip is not an answer: wait a little longer, up to a minute of silence.
            Err(_) => {
                misses += 1;
                if misses > 30 {
                    return Err("unreachable".into());
                }
            }
        }
    }
    Err("pair-failed".into())
}

fn text(v: &Value, key: &str) -> Result<String, String> {
    v[key]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "refused".to_string())
}

fn parse_link(link: &str) -> Result<PairLink, String> {
    let data = link
        .trim()
        .strip_prefix("marceldeck://pair#")
        .ok_or("bad-link")?;
    let bytes = B64
        .decode(data.trim_end_matches('='))
        .map_err(|_| "bad-link")?;
    let mut card: PairLink = serde_json::from_slice(&bytes).map_err(|_| "bad-link")?;
    card.urls = card
        .urls
        .iter()
        .filter(|u| origin_of(u).is_some())
        .take(8)
        .map(|u| u.trim_end_matches('/').to_string())
        .collect();
    if card.v != 1 || card.urls.is_empty() || card.code.is_empty() {
        return Err("bad-link".into());
    }
    Ok(card)
}

// ---------- Commands of the first page (mobile/ui) ----------

#[tauri::command]
fn shell_state(app: AppHandle) -> Vec<Computer> {
    computers(&app)
}

/// Pairs with the computer of a pairing link, with a new key made for it.
#[tauri::command(async)]
fn shell_pair(app: AppHandle, link: String, device_name: String) -> Result<Computer, String> {
    let card = parse_link(&link)?;
    let url = reach(&card.urls).ok_or("unreachable")?;
    #[allow(unused_variables)]
    let (chip, key, public) = new_key(&app)?;
    let forget_chip = || {
        if let Some(label) = &chip {
            forget_key(&app, label);
        }
    };
    let name: String = device_name.trim().chars().take(60).collect();
    let public_text = B64.encode(&public);
    let answer = post(
        &format!("{url}/api/auth/pair"),
        json!({ "code": card.code, "name": if name.is_empty() { "Phone".into() } else { name }, "publicKey": public_text }),
        None,
    )
    .map_err(|e| {
        forget_chip(); // no computer knows this key: it would stay in the chip for nothing
        if e == "refused" { "pair-failed".to_string() } else { e }
    })?;
    // The computer now shows the name of this phone and six digits, and waits for its owner to accept. The same six
    // digits are shown here, worked out from this phone's own key: a stranger who sent his key first cannot match them.
    let waiting = text(&answer["pairing"], "id").inspect_err(|_| forget_chip())?;
    let _ = app.emit("pair-digits", pair_digits(&card.code, &public_text));
    let id = match wait_for_accept(&url, &waiting) {
        Ok(id) => id,
        Err(e) => {
            forget_chip();
            return Err(e);
        }
    };
    #[cfg(not(target_os = "android"))]
    if let Some(key) = &key {
        plain::put(KEYCHAIN, &id, &key.to_bytes())?;
    }
    let computer = Computer {
        id,
        name: card.name.chars().take(80).collect(),
        urls: card.urls,
        chip,
    };
    let mut list = computers(&app);
    list.push(computer.clone());
    save_computers(&app, &list)?;
    Ok(computer)
}

/// Signs in on a paired computer and shows its deck in the web view.
#[tauri::command(async)]
fn shell_open(app: AppHandle, id: String) -> Result<(), String> {
    let computer = computers(&app)
        .into_iter()
        .find(|c| c.id == id)
        .ok_or("refused")?;
    let url = reach(&computer.urls).ok_or("unreachable")?;
    let nonce = text(
        &post(
            &format!("{url}/api/auth/challenge"),
            json!({ "deviceId": id }),
            None,
        )?,
        "nonce",
    )?;
    let signature = sign(&app, &computer, format!("marcel-deck-auth-v1\n{id}\n{nonce}").as_bytes())?;
    let session = post(
        &format!("{url}/api/auth/session"),
        json!({ "deviceId": id, "nonce": nonce, "signature": B64.encode(&signature) }),
        None,
    )?;
    let token = text(&session, "token")?;
    let ticket = text(
        &post(&format!("{url}/api/auth/ticket"), json!({}), Some(&token))?,
        "ticket",
    )?;
    let enter =
        Url::parse(&format!("{url}/api/auth/enter?ticket={ticket}")).map_err(|e| e.to_string())?;
    app.get_webview_window(WINDOW)
        .ok_or("no window")?
        .navigate(enter)
        .map_err(|e| e.to_string())
}

/// The pairing link that opened the app, once. The first page shows it and the user confirms.
#[tauri::command]
fn shell_pending(shell: State<Shell>) -> Option<String> {
    shell.pending.lock().unwrap().take()
}

/// Forgets a computer on this phone. The computer still lists the phone until the user removes it there.
#[tauri::command]
fn shell_forget(app: AppHandle, id: String) -> Result<Vec<Computer>, String> {
    let (gone, list): (Vec<Computer>, Vec<Computer>) = computers(&app).into_iter().partition(|c| c.id == id);
    save_computers(&app, &list)?;
    for label in gone.iter().filter_map(|c| c.chip.as_ref()) {
        forget_key(&app, label);
    }
    #[cfg(not(target_os = "android"))]
    plain::delete(KEYCHAIN, &id);
    Ok(list)
}

// ---------- The window ----------

fn go_home(app: &AppHandle, why: Option<&str>) {
    let home = app.state::<Shell>().home.lock().unwrap().clone();
    if let (Some(mut home), Some(window)) = (home, app.get_webview_window(WINDOW)) {
        home.set_query(why);
        let _ = window.navigate(home);
    }
}

/// A `marceldeck://pair#…` link opened the app: keep it and show the first page, which asks before it pairs.
fn take_link(app: &AppHandle, urls: &[Url]) {
    let Some(link) = urls
        .iter()
        .map(Url::as_str)
        .find(|u| u.starts_with("marceldeck://pair#"))
    else {
        return;
    };
    *app.state::<Shell>().pending.lock().unwrap() = Some(link.to_string());
    go_home(app, Some("pair"));
}

/// The web view shows the pages of the app and the decks of the paired computers, nothing else.
fn may_go(app: &AppHandle, origins: &Mutex<Vec<String>>, dev: Option<&Url>, url: &Url) -> bool {
    if url.scheme() == HOME_SCHEME {
        // The deck asks for the first page (signed out, or the session ended).
        let app = app.clone();
        let why = url.query().map(str::to_owned);
        thread::spawn(move || go_home(&app, why.as_deref()));
        return false;
    }
    // The pages of the app: tauri://localhost on iOS, http://tauri.localhost on Android, the dev server in development.
    if matches!(url.scheme(), "tauri" | "about")
        || url.host_str() == Some("tauri.localhost")
        || dev.is_some_and(|d| d.origin() == url.origin())
    {
        return true;
    }
    origins
        .lock()
        .unwrap()
        .contains(&url.origin().ascii_serialization())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let origins = Arc::new(Mutex::new(Vec::new()));
    tauri::Builder::default()
        .manage(Shell {
            home: Mutex::new(None),
            pending: Mutex::new(None),
            origins: origins.clone(),
        })
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![
            shell_state,
            shell_pending,
            shell_pair,
            shell_open,
            shell_forget
        ])
        .setup(move |app| {
            #[cfg(mobile)]
            app.handle().plugin(tauri_plugin_barcode_scanner::init())?;
            #[cfg(target_os = "android")]
            app.handle().plugin(tauri_plugin_device_key::init())?;
            let handle = app.handle().clone();
            save_computers(&handle, &computers(&handle))?; // fills the list of allowed origins
            let nav = handle.clone();
            let dev = app.config().build.dev_url.clone();
            let window =
                WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
                    // The colour of the first page (--bg of ui/shell.css): no white flash before it paints.
                    .background_color(tauri::webview::Color(13, 15, 36, 255))
                    .initialization_script(MARK)
                    .on_navigation(move |url| may_go(&nav, &origins, dev.as_ref(), url))
                    .build()?;
            // Android does not know the address of the page yet, here: it is the one of its app pages.
            let home = window.url().ok().filter(|u| u.scheme() != "about").or_else(|| {
                let base = match &app.config().build.dev_url {
                    Some(dev) => dev.to_string(),
                    None if cfg!(target_os = "android") => "http://tauri.localhost/".into(),
                    None => "tauri://localhost/".into(),
                };
                Url::parse(&base).and_then(|b| b.join("index.html")).ok()
            });
            *app.state::<Shell>().home.lock().unwrap() = home;
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                take_link(&handle, &urls);
            }
            let links = handle.clone();
            app.deep_link()
                .on_open_url(move |event| take_link(&links, &event.urls()));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Marcel Deck mobile app");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_only_on_a_private_network() {
        for ok in ["http://127.0.0.1:3737", "http://localhost:3737", "http://[::1]:3737", "http://10.1.2.3", "http://172.16.0.5", "http://172.31.255.1",
            "http://192.168.1.20:3737", "http://100.64.0.1", "http://100.127.255.254", "http://169.254.10.10", "http://[fd12:3456::1]:3737",
            "http://mac.local:3737", "http://my-mac.tail1234.ts.net", "https://example.com", "https://203.0.113.9:3737"] {
            assert!(origin_of(ok).is_some(), "{ok}");
        }
        for no in ["http://203.0.113.9:3737", "http://example.com", "http://172.32.0.1", "http://172.15.0.1", "http://100.63.0.1", "http://100.128.0.1",
            "http://[2001:db8::1]", "http://192.169.1.1", "http://evil.local.example.com", "http://mac", "ftp://192.168.1.2", "marceldeck://pair"] {
            assert!(origin_of(no).is_none(), "{no}");
        }
    }

    #[test]
    fn the_six_digits_match_the_server() {
        // The same vector as server/test/auth.test.mjs.
        assert_eq!(pair_digits("code", "key"), "615729");
    }
}
