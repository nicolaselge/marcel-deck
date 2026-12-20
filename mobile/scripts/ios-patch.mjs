// The Xcode project of the iOS app is generated (src-tauri/gen, not in the repository).
// This script puts back what the generator does not know: a dark launch screen and the
// permission texts in the languages of the app. Safe to run again: `npm run ios:patch`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const apple = join(dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'gen', 'apple');
if (!existsSync(apple)) { console.error('No iOS project yet: run `npm run ios:init` first.'); process.exit(1); }

// 1. The launch screen takes the background of the first page (--bg of ui/shell.css, #0d0f24): no white flash.
const board = join(apple, 'LaunchScreen.storyboard');
const dark = '<color key="backgroundColor" red="0.0510" green="0.0588" blue="0.1412" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>';
writeFileSync(board, readFileSync(board, 'utf8').replace(/<color key="backgroundColor"[^>]*\/>/, dark));

// 2. What iOS shows when it asks for the camera, the local network and Face ID.
const TEXTS = {
  en: ['Marcel Deck reads the pairing code shown on your computer.', 'Marcel Deck connects to your computer on your network.', 'Marcel Deck checks that it is you before it opens your computer.'],
  fr: ["Marcel Deck lit le code d'appairage affiché sur votre ordinateur.", 'Marcel Deck se connecte à votre ordinateur sur votre réseau.', "Marcel Deck vérifie que c'est bien vous avant d'ouvrir votre ordinateur."],
  de: ['Marcel Deck liest den Kopplungscode, den dein Computer anzeigt.', 'Marcel Deck verbindet sich in deinem Netzwerk mit deinem Computer.', 'Marcel Deck prüft, dass du es bist, bevor es deinen Computer öffnet.'],
  es: ['Marcel Deck lee el código de emparejamiento que muestra tu equipo.', 'Marcel Deck se conecta a tu equipo en tu red.', 'Marcel Deck comprueba que eres tú antes de abrir tu equipo.'],
  it: ['Marcel Deck legge il codice di abbinamento mostrato dal tuo computer.', 'Marcel Deck si connette al tuo computer sulla tua rete.', 'Marcel Deck verifica che sei tu prima di aprire il tuo computer.'],
  nl: ['Marcel Deck leest de koppelcode die je computer toont.', 'Marcel Deck maakt verbinding met je computer op je netwerk.', 'Marcel Deck controleert of jij het bent voordat het je computer opent.'],
  'pt-BR': ['O Marcel Deck lê o código de pareamento mostrado no seu computador.', 'O Marcel Deck se conecta ao seu computador na sua rede.', 'O Marcel Deck confirma que é você antes de abrir seu computador.'],
  ja: ['Marcel Deck は、コンピュータに表示されたペアリングコードを読み取ります。', 'Marcel Deck は、ネットワーク上のコンピュータに接続します。', 'Marcel Deck は、コンピュータを開く前に本人確認を行います。'],
  ko: ['Marcel Deck이 컴퓨터에 표시된 페어링 코드를 읽습니다.', 'Marcel Deck이 네트워크에서 컴퓨터에 연결합니다.', 'Marcel Deck이 컴퓨터를 열기 전에 본인인지 확인합니다.'],
  'zh-Hans': ['Marcel Deck 读取电脑上显示的配对码。', 'Marcel Deck 通过你的网络连接到你的电脑。', 'Marcel Deck 在打开你的电脑之前确认是你本人。'],
};
const quote = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
for (const [lang, [camera, network, face]] of Object.entries(TEXTS)) {
  const dir = join(apple, 'Localized', `${lang}.lproj`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'InfoPlist.strings'), `"NSCameraUsageDescription" = "${quote(camera)}";\n"NSLocalNetworkUsageDescription" = "${quote(network)}";\n"NSFaceIDUsageDescription" = "${quote(face)}";\n`);
}

// 3. The privacy manifest the App Store asks for: the app collects nothing and tracks nothing. It names why the
//    system APIs under it are used (the web view and the Rust runtime read file dates, free space, the uptime and the
//    app's own preferences).
const reason = (type, code) => `\t\t<dict>\n\t\t\t<key>NSPrivacyAccessedAPIType</key>\n\t\t\t<string>NSPrivacyAccessedAPICategory${type}</string>\n\t\t\t<key>NSPrivacyAccessedAPITypeReasons</key>\n\t\t\t<array>\n\t\t\t\t<string>${code}</string>\n\t\t\t</array>\n\t\t</dict>\n`;
writeFileSync(join(apple, 'PrivacyInfo.xcprivacy'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>NSPrivacyTracking</key>
\t<false/>
\t<key>NSPrivacyTrackingDomains</key>
\t<array/>
\t<key>NSPrivacyCollectedDataTypes</key>
\t<array/>
\t<key>NSPrivacyAccessedAPITypes</key>
\t<array>
${reason('FileTimestamp', 'C617.1')}${reason('DiskSpace', 'E174.1')}${reason('SystemBootTime', '35F9.1')}${reason('UserDefaults', 'CA92.1')}\t</array>
</dict>
</plist>
`);

// 4. The project lists these files, then Xcode's project is made again from that list.
const yml = join(apple, 'project.yml');
let project = readFileSync(yml, 'utf8');
if (!project.includes('- path: PrivacyInfo.xcprivacy')) {
  const at = '      - path: LaunchScreen.storyboard\n';
  if (!project.includes(at)) { console.error('project.yml has changed: the launch screen entry is missing.'); process.exit(1); }
  project = project.replace(at, `${at}      - path: PrivacyInfo.xcprivacy\n        buildPhase: resources\n`);
  writeFileSync(yml, project);
}
if (!project.includes('- path: Localized')) {
  const at = '      - path: LaunchScreen.storyboard\n';
  if (!project.includes(at)) { console.error('project.yml has changed: the launch screen entry is missing.'); process.exit(1); }
  writeFileSync(yml, project.replace(at, `${at}      - path: Localized\n`));
}
// The app icons. The desktop icon is a rounded square with transparent corners; iOS rounds the corners
// itself, and App Store Connect refuses an icon that has an alpha channel (error 90717). So the icons
// come from a full-square drawing, and each one goes through JPEG to lose its alpha channel.
const root = join(apple, '..', '..', '..');
const iconset = join(apple, 'Assets.xcassets', 'AppIcon.appiconset');
const tmp = mkdtempSync(join(tmpdir(), 'marcel-deck-icons-'));
try {
  execFileSync('npx', ['tauri', 'icon', 'app-icon-ios.svg', '-o', tmp, '--ios-color', '#0d0f24'], { cwd: root, stdio: 'ignore' });
  for (const name of readdirSync(join(tmp, 'ios')).filter(n => n.endsWith('.png'))) {
    const jpg = join(tmp, 'flat.jpg'), out = join(iconset, name);
    execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '100', join(tmp, 'ios', name), '--out', jpg], { stdio: 'ignore' });
    execFileSync('sips', ['-s', 'format', 'png', jpg, '--out', out], { stdio: 'ignore' });
    if (!/hasAlpha: no/.test(execFileSync('sips', ['-g', 'hasAlpha', out], { encoding: 'utf8' }))) { console.error(`${name} still has an alpha channel.`); process.exit(1); }
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }

execFileSync('xcodegen', ['generate'], { cwd: apple, stdio: 'inherit' });
console.log('iOS project patched: dark launch screen, permission texts in', Object.keys(TEXTS).length, 'languages.');
