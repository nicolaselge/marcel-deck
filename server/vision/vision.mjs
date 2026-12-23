// Local image redaction (macOS only): finds text lines and faces, blurs boxes, irreversibly.
// The helper is desktop/vision/DeckVision.swift. Which text is personal is decided by the caller.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.resolve(here, '..', '..', 'desktop', 'vision', 'DeckVision.swift');
const BUNDLED = path.join(here, 'deck-vision');   // the desktop build compiles it here, in resources/server/vision
const TIMEOUT = 20_000;
const COLD_TIMEOUT = 120_000;   // the first text recognition loads the system models: it can take a minute
let warm = false;

let dataDir = null;
let helperPromise = null;

export function init({ dataDir: dir } = {}) { dataDir = dir || null; helperPromise = null; }

function typed(code, message) { return Object.assign(new Error(message), { code }); }
const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// A helper that exists now: the env path, then the bundled one.
function findBuilt() {
  const env = process.env.MARCEL_DECK_VISION;
  if (env && isFile(env)) return env;
  if (isFile(BUNDLED)) return BUNDLED;
  return null;
}

export function available() {
  return process.platform === 'darwin' && (!!findBuilt() || isFile(SOURCE));
}

function run(file, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: warm ? TIMEOUT : COLD_TIMEOUT, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) { warm = true; return resolve(stdout); }
      const m = /ERR (\w+): (.*)/.exec(stderr || '');
      reject(typed(m ? m[1] : (err.killed ? 'timeout' : 'failed'), m ? m[2] : (stderr || err.message).trim().slice(0, 300)));
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

// Compiles the source once into <dataDir or tmp>/bin/deck-vision-<sha of source>.
async function compile() {
  if (!isFile(SOURCE)) throw typed('unavailable', 'no vision helper and no source to build it');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(SOURCE)).digest('hex').slice(0, 16);
  const dir = path.join(dataDir || os.tmpdir(), 'bin');
  const out = path.join(dir, `deck-vision-${sha}`);
  if (isFile(out)) return out;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    await new Promise((resolve, reject) => execFile('swiftc', ['-O', SOURCE, '-o', tmp], { timeout: 300_000 }, (err, _o, stderr) => err ? reject(new Error(String(stderr || err.message).slice(0, 300))) : resolve()));
    fs.renameSync(tmp, out);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw typed('unavailable', `cannot build the vision helper: ${e.message}`);
  }
  return out;
}

function helper() {
  if (process.platform !== 'darwin') return Promise.reject(typed('unavailable', 'image redaction needs macOS'));
  if (!helperPromise) {
    const built = findBuilt();
    helperPromise = (built ? Promise.resolve(built) : compile()).catch(e => { helperPromise = null; throw e; });
  }
  return helperPromise;
}

async function call(args, opts) {
  const exe = await helper();
  try { return await run(exe, args, opts); }
  catch (e) { throw e.code ? e : typed('failed', e.message); }
}

export async function analyze(file) {
  const out = await call(['analyze', file]);
  try { return JSON.parse(out); } catch { throw typed('failed', 'the helper returned no JSON'); }
}

export async function blur(file, boxes, outPath) {
  await call(['blur', file, outPath, '-'], { input: JSON.stringify(boxes.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h }))) });
}

export async function blurAll(file, outPath) {
  await call(['blur', '--all', file, outPath]);
}

// decide(lines) returns the boxes or the words to blur: items with {x,y,w,h} or {box:{x,y,w,h}}.
// Faces are always blurred, except with all:true, where everything is.
export async function redactImage({ path: src, buffer, mediaType } = {}, { decide, all = false } = {}) {
  if (process.platform !== 'darwin') throw typed('unavailable', 'image redaction needs macOS');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-vision-'));
  try {
    let input = src;
    if (!input) {
      if (!buffer) throw typed('failed', 'no image given');
      const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/heic': '.heic' }[mediaType] || '.img';
      input = path.join(dir, 'in' + ext);
      fs.writeFileSync(input, buffer);
    }
    const out = path.join(dir, 'out.png');
    const blurred = { text: 0, faces: 0 };
    if (all) {
      await blurAll(input, out);
    } else {
      const info = await analyze(input);
      const picked = (decide ? await decide(info.lines || [], info) : []) || [];
      const text = picked.map(p => p.box || p).filter(b => b && b.w > 0 && b.h > 0);
      const faces = (info.faces || []).map(f => f.box);
      blurred.text = text.length; blurred.faces = faces.length;
      await blur(input, [...text, ...faces], out);
    }
    return { buffer: fs.readFileSync(out), mediaType: 'image/png', blurred };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
