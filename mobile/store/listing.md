# App Store listing — Marcel Deck (iOS)

Text to paste into App Store Connect. Limits are Apple's: name 30, subtitle 30,
promotional text 170, keywords 100 characters.

## App information

| Field | Value |
|---|---|
| Bundle ID | `io.github.nicolaselge.marceldeck.mobile` |
| SKU | `marcel-deck-mobile` |
| Primary language | French (English added as a second language) |
| Category | Developer Tools |
| Secondary category | Productivity |
| Price | Free |
| Age rating | 4+ (answer "None" to every question) |
| Content rights | No third-party content |
| Copyright | `2026 nicolaselge` |
| Privacy policy URL | https://nicolaselge.github.io/marcel-deck/en/privacy.html |
| Support URL | https://github.com/nicolaselge/marcel-deck/issues |
| Marketing URL | https://nicolaselge.github.io/marcel-deck/ |

## App privacy

Answer **"No, we do not collect data from this app"**. The app talks only to the
user's own computer. It has no account, no analytics and no third-party SDK.

## Export compliance

Already declared in the build (`ITSAppUsesNonExemptEncryption = false`): the app
uses only the encryption that ships with iOS.

## English (U.S.)

**Name**: Marcel Deck

**Subtitle**: Follow your coding sessions

**Promotional text**:
Follow the sessions that run on your computer, from your phone. Pair once with a QR code. Nothing leaves your own network.

**Keywords**:
`remote,sessions,coding,agent,developer,terminal,companion,pairing,desktop,monitor,deck`

**Description**:

Marcel Deck for iPhone and iPad is the companion of Marcel Deck, the free and open-source desktop app that runs several AI coding sessions side by side.

Leave your desk. Your sessions continue on your computer, and you follow them from your phone.

WHAT YOU CAN DO
• See every session of your deck, live.
• Read the answers, the commands and the file changes as they arrive.
• Answer a question or send the next instruction, when you allow it.

YOU STAY IN CONTROL
• Pair your phone once: scan the QR code that your computer shows, check the same 6-digit code on both screens, then accept on the computer.
• Each phone gets one of two access levels. "Follow" can read and answer. "Full access" can also start sessions and change settings.
• Remove a phone from your computer at any time.

PRIVATE BY DESIGN
• The app talks only to your own computer, on your Wi-Fi or on your private network (VPN).
• No account. No cloud relay. No analytics. No advertising.
• The key of your phone stays in the Secure Enclave. Face ID or Touch ID opens it.

WHAT YOU NEED
• Marcel Deck 0.14 or later on a Mac, a Windows PC or a Linux computer. It is free: https://nicolaselge.github.io/marcel-deck/
• Remote access turned on in the desktop app (Settings, Devices).
• The phone and the computer on the same network, or on the same private network.

Marcel Deck is open source (AGPL-3.0).

**What's new (0.14.0)**:
• Safer pairing: the device and the computer show the same 6-digit code, and you accept on the computer.
• A device that changes network (Wi-Fi, mobile data, VPN) gets its link back by itself, and the sessions on screen catch up on what they missed.
• Plain HTTP only toward your own network (local network, Tailscale); HTTPS everywhere else.

## French

**Name**: Marcel Deck

**Subtitle**: Suivez vos sessions de code

**Promotional text**:
Suivez depuis votre téléphone les sessions qui tournent sur votre ordinateur. Un seul appairage par QR code. Rien ne sort de votre réseau.

**Keywords**:
`distance,sessions,code,agent,développeur,terminal,compagnon,appairage,ordinateur,suivi,deck`

**Description**:

Marcel Deck pour iPhone et iPad accompagne Marcel Deck, l'application de bureau gratuite et open source qui fait tourner plusieurs sessions de code avec IA côte à côte.

Quittez votre bureau. Vos sessions continuent sur votre ordinateur, et vous les suivez depuis votre téléphone.

CE QUE VOUS POUVEZ FAIRE
• Voir toutes les sessions de votre deck, en direct.
• Lire les réponses, les commandes et les modifications de fichiers dès qu'elles arrivent.
• Répondre à une question ou envoyer la consigne suivante, si vous l'autorisez.

VOUS GARDEZ LA MAIN
• Appairez votre téléphone une seule fois : scannez le QR code affiché par votre ordinateur, vérifiez le même code à 6 chiffres sur les deux écrans, puis acceptez sur l'ordinateur.
• Chaque téléphone reçoit un niveau d'accès. « Suivi » peut lire et répondre. « Accès complet » peut aussi lancer des sessions et changer les réglages.
• Retirez un téléphone depuis votre ordinateur à tout moment.

PRIVÉ PAR CONCEPTION
• L'application parle seulement à votre ordinateur, sur votre Wi-Fi ou votre réseau privé (VPN).
• Pas de compte. Pas de relais dans le cloud. Pas de mesure d'audience. Pas de publicité.
• La clé de votre téléphone reste dans la Secure Enclave. Face ID ou Touch ID l'ouvre.

CE QU'IL VOUS FAUT
• Marcel Deck 0.14 ou plus récent sur un Mac, un PC Windows ou un ordinateur Linux. Il est gratuit : https://nicolaselge.github.io/marcel-deck/fr/
• L'accès à distance activé dans l'application de bureau (Réglages, Appareils).
• Le téléphone et l'ordinateur sur le même réseau, ou sur le même réseau privé.

Marcel Deck est open source (AGPL-3.0).

**Nouveautés (0.14.0)** :
• Appairage plus sûr : l'appareil et l'ordinateur affichent le même code à 6 chiffres, et vous acceptez sur l'ordinateur.
• Un appareil qui change de réseau (Wi-Fi, données mobiles, VPN) retrouve seul sa liaison, et les sessions à l'écran rattrapent ce qu'elles ont manqué.
• HTTP simple seulement vers votre propre réseau (réseau local, Tailscale) ; HTTPS partout ailleurs.

## Notes for App Review

Paste this into "App Review Information > Notes". No sign-in is needed.

> Marcel Deck for iPhone and iPad is a companion app. It has no account and no server of
> ours: it connects only to the Marcel Deck desktop app that runs on the user's
> own computer, on the local network.
>
> To test it:
> 1. On a Mac, download the free desktop app from
>    https://github.com/nicolaselge/marcel-deck/releases/latest (signed and
>    notarized), and open it.
> 2. In the desktop app, open Settings > Devices, turn on "Remote access", then
>    click "Pair a device". A QR code appears.
> 3. On the iPhone, on the same Wi-Fi network, open Marcel Deck and tap
>    "Scan the code". Check the computer name, then tap "Pair". The iPhone
>    and the computer show the same 6-digit code: accept on the computer.
> 4. The deck of the computer opens on the iPhone.
>
> Permissions: the camera reads the pairing QR code; the local network is
> needed to reach the computer; Face ID protects the device key.
>
> The app uses plain HTTP on the local network only
> (NSAllowsLocalNetworking). Pairing uses a one-time code and a P-256 key held
> in the Secure Enclave; every session is opened with a signed challenge.

Apple may ask for a demo video when the reviewer cannot set up the desktop
app. Record the four steps above on a real iPhone and attach the link.

## Screenshots

French captures, taken in the iOS Simulator (status bar 9:41).

| Size | Files |
|---|---|
| iPhone 6.9" (1320 × 2868) | `iphone/1-welcome.png`, `iphone/2-session.png` |
| iPad 13" (2064 × 2752) | `ipad/1-welcome.png`, `ipad/2-sessions.png` |

## Build

```bash
cd mobile
npx tauri ios build --export-method app-store-connect --ci
```

The file to upload is `src-tauri/gen/apple/build/arm64/Marcel Deck.ipa`.
Upload it with the Transporter app (Mac App Store), then pick the build in
App Store Connect.
