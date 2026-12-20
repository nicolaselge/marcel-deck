// Adapts the Android project that `tauri android init` generates (src-tauri/gen/android, not in git).
// Run it after each `tauri android init`: `npm run android:patch`.
//
// - Plain HTTP: the deck of the computer is reached on the local or private network, by address
//   (see SECURITY.md). The template allows it only in debug builds.
// - The dark colour of the first page behind the web view and the system bars: no white flash.
// - The web view keeps clear of the system bars and of the keyboard.
// - No Android TV entry: the app needs a camera and a touch screen.
// - The icons: the full-square drawing of the iOS icon, which Android masks to its own shape.

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const android = join(root, 'src-tauri', 'gen', 'android');
const app = join(android, 'app');
if (!existsSync(app)) { console.error('No Android project: run `tauri android init` first.'); process.exit(1); }

const edit = (file, change) => {
  const before = readFileSync(file, 'utf8');
  const after = change(before);
  if (after !== before) writeFileSync(file, after);
};
const must = (text, part, file) => {
  if (!text.includes(part)) { console.error(`${file} has changed: "${part.trim()}" is missing.`); process.exit(1); }
};

const gradle = join(app, 'build.gradle.kts');
edit(gradle, s => {
  const off = 'manifestPlaceholders["usesCleartextTraffic"] = "false"';
  if (s.includes(off)) return s.replace(off, '// Plain HTTP to the computer, on the local or private network (see SECURITY.md).\n        manifestPlaceholders["usesCleartextTraffic"] = "true"');
  must(s, 'manifestPlaceholders["usesCleartextTraffic"] = "true"', 'app/build.gradle.kts');
  return s;
});

const manifest = join(app, 'src', 'main', 'AndroidManifest.xml');
edit(manifest, s => s
  .replace(/\s*<!-- AndroidTV support -->\s*<uses-feature android:name="android\.software\.leanback"[^>]*\/>/, '')
  .replace(/\s*<!-- AndroidTV support -->\s*<category android:name="android\.intent\.category\.LEANBACK_LAUNCHER" \/>/, ''));

const BG = '#FF0D0F24'; // --bg of ui/shell.css
for (const dir of ['values', 'values-night']) {
  const file = join(app, 'src', 'main', 'res', dir, 'themes.xml');
  if (!existsSync(file)) continue;
  edit(file, s => {
    if (s.includes('android:windowBackground')) return s;
    must(s, '<!-- Customize your theme here. -->', `res/${dir}/themes.xml`);
    return s.replace('<!-- Customize your theme here. -->', [
      `<item name="android:windowBackground">${BG}</item>`,
      `        <item name="android:statusBarColor">${BG}</item>`,
      `        <item name="android:navigationBarColor">${BG}</item>`,
      '        <item name="android:windowLightStatusBar">false</item>',
      '        <item name="android:windowLightNavigationBar">false</item>',
    ].join('\n'));
  });
}

// Android 15 draws apps under the system bars. The web view keeps clear of the status bar, the
// gesture bar and the keyboard: the page behind the bars is the dark background of the theme.
const activity = join(app, 'src', 'main', 'java', 'io', 'github', 'nicolaselge', 'marceldeck', 'mobile', 'MainActivity.kt');
edit(activity, s => {
  if (s.includes('__marcelDeckBack')) return s;
  must(s, 'class MainActivity : TauriActivity()', 'MainActivity.kt');
  return `package io.github.nicolaselge.marceldeck.mobile

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var web: WebView? = null

  // Back never walks the history of the web view: that history is the first page of the app, then the deck,
  // and the first page connects again at once. The page closes its top layer (a menu, a dialog, the drawer)
  // through window.__marcelDeckBack; with nothing open, the app goes to the background, the deck kept as it is.
  private val back = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      val view = web ?: return leave()
      view.evaluateJavascript("(function(){try{return !!(window.__marcelDeckBack&&window.__marcelDeckBack())}catch(e){return false}})()") { done ->
        if (done != "true") leave()
      }
    }
  }

  private fun leave() { moveTaskToBack(true) }

  // The callback added last answers first: put this one back on top after Tauri adds its own.
  private fun onTop() {
    back.remove()
    onBackPressedDispatcher.addCallback(this, back)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    web = webView
    onTop()
  }

  override fun onWebViewHistoryChanged(webView: WebView) {
    super.onWebViewHistoryChanged(webView)
    onTop()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // The web view stays clear of the system bars and of the keyboard (see scripts/android-patch.mjs).
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }
}
`;
});

// The icons: Android cuts the corners itself (round, squircle…), so it gets the full-square drawing.
const tmp = mkdtempSync(join(tmpdir(), 'marcel-deck-android-icons-'));
try {
  execFileSync('npx', ['tauri', 'icon', 'app-icon-ios.svg', '-o', tmp, '--ios-color', '#0d0f24'], { cwd: root, stdio: 'ignore' });
  const from = join(tmp, 'android');
  const res = join(app, 'src', 'main', 'res');
  const walk = dir => readdirSync(dir).flatMap(n => statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)).map(m => join(n, m)) : [n]);
  for (const rel of walk(from)) {
    mkdirSync(dirname(join(res, rel)), { recursive: true });
    copyFileSync(join(from, rel), join(res, rel));
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }

console.log('Android project patched: plain HTTP to the computer, dark background, no TV entry, icons.');
