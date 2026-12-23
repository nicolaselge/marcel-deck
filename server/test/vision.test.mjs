import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vision from '../vision/vision.mjs';

const skip = process.platform !== 'darwin' ? 'needs macOS' : false;
const norm = s => s.toLowerCase().replace(/\s+/g, '');
let dir, img;

// A tiny Swift program draws the test image: big black text on white.
const DRAW = `
import AppKit
let out = CommandLine.arguments[1]
let w = 1400, h = 360
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSColor.white.setFill(); NSRect(x: 0, y: 0, width: w, height: h).fill()
let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 64), .foregroundColor: NSColor.black]
NSAttributedString(string: "Jean Dupont jean.dupont@acme.fr", attributes: attrs).draw(at: NSPoint(x: 40, y: 220))
NSAttributedString(string: "Facture 2024", attributes: attrs).draw(at: NSPoint(x: 40, y: 60))
NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
`;

before(() => {
  if (skip) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-test-'));
  vision.init({ dataDir: dir });
  fs.writeFileSync(path.join(dir, 'draw.swift'), DRAW);
  execFileSync('swiftc', [path.join(dir, 'draw.swift'), '-o', path.join(dir, 'draw')]);
  img = path.join(dir, 'in.png');
  execFileSync(path.join(dir, 'draw'), [img]);
});
after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

const findWord = (info, part) => info.lines.flatMap(l => l.words || []).find(w => norm(w.text).includes(part));
const hasText = (info, part) => info.lines.some(l => norm(l.text).includes(part));

test('analyze finds the e-mail with a box', { skip, timeout: 400_000 }, async () => {
  assert.ok(vision.available());
  const info = await vision.analyze(img);
  assert.equal(info.width, 1400);
  const w = findWord(info, 'acme');
  assert.ok(w, 'e-mail word found');
  assert.ok(w.box.w > 100 && w.box.h > 20);
  assert.ok(hasText(info, 'facture'));
});

test('blur of the e-mail box hides it and keeps the rest', { skip, timeout: 130_000 }, async () => {
  const info = await vision.analyze(img);
  const out = path.join(dir, 'out.png');
  await vision.blur(img, [findWord(info, 'acme').box], out);
  const after = await vision.analyze(out);
  assert.ok(!hasText(after, 'acme'));
  assert.ok(hasText(after, 'facture'));
});

test('blurAll leaves no text', { skip, timeout: 130_000 }, async () => {
  const out = path.join(dir, 'all.png');
  await vision.blurAll(img, out);
  const after = await vision.analyze(out);
  assert.equal(after.lines.length, 0);
});

test('redactImage with a buffer and decide', { skip, timeout: 130_000 }, async () => {
  const r = await vision.redactImage({ buffer: fs.readFileSync(img), mediaType: 'image/png' },
    { decide: lines => lines.flatMap(l => l.words || []).filter(w => /@/.test(w.text)) });
  assert.equal(r.mediaType, 'image/png');
  assert.equal(r.blurred.text, 1);
  const out = path.join(dir, 'r.png');
  fs.writeFileSync(out, r.buffer);
  assert.ok(!hasText(await vision.analyze(out), 'acme'));
});

test('errors are typed', { skip, timeout: 130_000 }, async () => {
  await assert.rejects(vision.analyze(path.join(dir, 'missing.png')), e => e.code === 'not_found');
});
