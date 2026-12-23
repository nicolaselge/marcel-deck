// Images that a tool returns: text that holds personal data and faces are blurred before Claude sees them.
import { detect } from './detect.mjs';
import { isImageBlock } from './redact.mjs';

export const MASKED_TEXT = '[image masquée]';
const MAGIC = [['iVBOR', 'image/png'], ['/9j/', 'image/jpeg'], ['R0lGO', 'image/gif'], ['UklGR', 'image/webp']];
const sniff = b64 => MAGIC.find(([m]) => b64.startsWith(m))?.[1] || 'image/png';

/**
 * The words to blur in the lines of a picture (lines: [{text, box, words: [{text, box}]}]).
 * A line with personal data gives the words that overlap it. When one of those words cannot be placed (no box, or not found
 * in the text of the line), the whole line is blurred: a part of a value must not stay readable.
 */
export function decideBoxes(lines, { dictionary } = {}) {
  const boxes = [];
  for (const line of lines || []) {
    const text = String(line.text || '');
    const spans = detect(text, { dictionary });
    if (!spans.length) continue;
    const hit = new Set();
    let at = 0, lost = false;
    for (const w of line.words || []) {
      const i = text.indexOf(w.text, at);
      if (i < 0) { lost = true; continue; }
      at = i + w.text.length;
      if (spans.some(sp => i < sp.end && at > sp.start)) { if (w.box) hit.add(w.box); else lost = true; }
    }
    // Every span needs at least one word that carries it.
    const covered = spans.every(sp => { let from = 0; return (line.words || []).some(w => { const i = text.indexOf(w.text, from); if (i < 0) return false; from = i + w.text.length; return i < sp.end && from > sp.start && w.box; }); });
    if (lost || !covered || !hit.size) {
      if (line.box) boxes.push(line.box);
      else boxes.push(...(line.words || []).map(w => w.box).filter(Boolean));
    } else boxes.push(...hit);
  }
  return boxes;
}

/** Where the picture data sits in a block: { data (base64), mediaType, put(block, data, mediaType) } or null. */
export function imageParts(block) {
  if (!block || typeof block !== 'object') return null;
  if (block.isImage === true && typeof block.stdout === 'string') {
    return { data: block.stdout, mediaType: sniff(block.stdout), put: (b, data) => ({ ...b, stdout: data }), text: b => ({ ...b, stdout: MASKED_TEXT, isImage: false }) };
  }
  const text = () => ({ type: 'text', text: MASKED_TEXT });
  if (typeof block.source?.data === 'string') return { data: block.source.data, mediaType: block.source.media_type || sniff(block.source.data), put: (b, data, mt) => ({ ...b, source: { ...b.source, data, media_type: mt } }), text };
  if (typeof block.file?.base64 === 'string') return { data: block.file.base64, mediaType: block.file.type || sniff(block.file.base64), put: (b, data, mt) => ({ ...b, file: { ...b.file, base64: data, type: mt } }),
    text: b => ({ type: 'text', file: { filePath: typeof b.file.filePath === 'string' ? b.file.filePath : '', content: MASKED_TEXT, numLines: 1, startLine: 1, totalLines: 1 } }) };
  if (typeof block.base64 === 'string') return { data: block.base64, mediaType: block.mediaType || block.media_type || sniff(block.base64), put: (b, data, mt) => ({ ...b, base64: data, ...(b.mediaType ? { mediaType: mt } : {}), ...(b.media_type ? { media_type: mt } : {}) }), text };
  if (typeof block.data === 'string' && (block.type === 'image' || block.type === 'base64')) return { data: block.data, mediaType: block.mimeType || block.media_type || sniff(block.data), put: (b, data, mt) => ({ ...b, data, ...(b.media_type ? { media_type: mt } : { mimeType: mt }) }), text };
  return null;
}

export const IMAGE_BUDGET_MS = 60e3;
const slow = (ms, work) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('vision budget')), ms);
  t.unref?.();
  work.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
});

/**
 * Blurs one image block. Without a working vision helper, on a failure, or after the budget (60 s), the block is replaced by a
 * text block. An image block of a shape that is not known is replaced too: it never passes as it is.
 * @param {{vision: {available(): boolean, redactImage: Function}|null, dictionary?: any, all?: boolean, budgetMs?: number}} ctx
 * @returns {Promise<{block: object, blurred: boolean}>}
 */
export async function maskImage(block, ctx) {
  const parts = imageParts(block);
  if (!parts) return isImageBlock(block) ? { block: { type: 'text', text: MASKED_TEXT }, blurred: false } : { block, blurred: false };
  try {
    if (!ctx.vision?.available()) throw new Error('no vision');
    const r = await slow(ctx.budgetMs ?? IMAGE_BUDGET_MS, ctx.vision.redactImage({ buffer: Buffer.from(parts.data, 'base64'), mediaType: parts.mediaType },
      { decide: lines => decideBoxes(lines, { dictionary: ctx.dictionary }), all: !!ctx.all }));
    return { block: parts.put(block, r.buffer.toString('base64'), r.mediaType), blurred: true };
  } catch {
    return { block: parts.text(block), blurred: false };
  }
}

/** Puts new values at paths in a copy of `root` (objects and arrays on the way were copied by redactDeep already). */
export function setPaths(root, edits) {
  let out = root;
  for (const { path, value } of edits) {
    if (!path.length) { out = value; continue; }
    let o = out;
    for (let i = 0; i < path.length - 1; i++) o = o[path[i]];
    o[path[path.length - 1]] = value;
  }
  return out;
}
