// The Xcode project of the iOS app is generated (src-tauri/gen, not in the repository).
// This script puts back what the generator does not know: a dark launch screen and the
// permission texts in the languages of the app. Safe to run again: `npm run ios:patch`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const apple = join(dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'gen', 'apple');
if (!existsSync(apple)) { console.error('No iOS project yet: run `npm run ios:init` first.'); process.exit(1); }

// 1. The launch screen takes the background of the first page (--bg of ui/shell.css, #0d0f24): no white flash.
const board = join(apple, 'LaunchScreen.storyboard');
const dark = '<color key="backgroundColor" red="0.0510" green="0.0588" blue="0.1412" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>';
writeFileSync(board, readFileSync(board, 'utf8').replace(/<color key="backgroundColor"[^>]*\/>/, dark));

// 2. What iOS shows when it asks for the camera and for the local network.
const TEXTS = {
  en: ['Marcel Deck reads the pairing code shown on your computer.', 'Marcel Deck connects to your computer on your network.'],
  fr: ["Marcel Deck lit le code d'appairage affiché sur votre ordinateur.", 'Marcel Deck se connecte à votre ordinateur sur votre réseau.'],
  de: ['Marcel Deck liest den Kopplungscode, den dein Computer anzeigt.', 'Marcel Deck verbindet sich in deinem Netzwerk mit deinem Computer.'],
  es: ['Marcel Deck lee el código de emparejamiento que muestra tu equipo.', 'Marcel Deck se conecta a tu equipo en tu red.'],
  it: ['Marcel Deck legge il codice di abbinamento mostrato dal tuo computer.', 'Marcel Deck si connette al tuo computer sulla tua rete.'],
  nl: ['Marcel Deck leest de koppelcode die je computer toont.', 'Marcel Deck maakt verbinding met je computer op je netwerk.'],
  'pt-BR': ['O Marcel Deck lê o código de pareamento mostrado no seu computador.', 'O Marcel Deck se conecta ao seu computador na sua rede.'],
  ja: ['Marcel Deck は、コンピュータに表示されたペアリングコードを読み取ります。', 'Marcel Deck は、ネットワーク上のコンピュータに接続します。'],
  ko: ['Marcel Deck이 컴퓨터에 표시된 페어링 코드를 읽습니다.', 'Marcel Deck이 네트워크에서 컴퓨터에 연결합니다.'],
  'zh-Hans': ['Marcel Deck 读取电脑上显示的配对码。', 'Marcel Deck 通过你的网络连接到你的电脑。'],
};
const quote = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
for (const [lang, [camera, network]] of Object.entries(TEXTS)) {
  const dir = join(apple, 'Localized', `${lang}.lproj`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'InfoPlist.strings'), `"NSCameraUsageDescription" = "${quote(camera)}";\n"NSLocalNetworkUsageDescription" = "${quote(network)}";\n`);
}

// 3. The project lists these files, then Xcode's project is made again from that list.
const yml = join(apple, 'project.yml');
let project = readFileSync(yml, 'utf8');
if (!project.includes('- path: Localized')) {
  const at = '      - path: LaunchScreen.storyboard\n';
  if (!project.includes(at)) { console.error('project.yml has changed: the launch screen entry is missing.'); process.exit(1); }
  writeFileSync(yml, project.replace(at, `${at}      - path: Localized\n`));
}
execFileSync('xcodegen', ['generate'], { cwd: apple, stdio: 'inherit' });
console.log('iOS project patched: dark launch screen, permission texts in', Object.keys(TEXTS).length, 'languages.');
