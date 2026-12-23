// Images that a tool returns: text that holds personal data and faces are blurred before Claude sees them.
import { detect } from './detect.mjs';

export const MASKED_TEXT = '[image masquée]';
const MAGIC = [['iVBOR', 'image/png'], ['/9j/', 'image/jpeg'], ['R0lGO', 'image/gif'], ['UklGR', 'image/webp']];
const sniff = b64 => MAGIC.find(([m]) => b64.startsWith(m))?.[1] || 'image/png';

/**
 * The words to blur in the lines of a picture (lines: [{text, box, words: [{text, box}]}]).
 * A line with personal data gives the words that overlap it, or the whole line when the words cannot be placed.
 */
export function decideBoxes(lines, { dictionary } = {}) {
  const boxes = [];
  for (const line of lines || []) {
    const spans = detect(String(line.text || ''), { dictionary });
    if (!spans.length) continue;
    let at = 0, placed = 0;
    for (const w of line.words || []) {
      const i = String(line.text).indexOf(w.text, at);
      if (i < 0) continue;
      at = i + w.text.length;
      if (spans.some(s => i < s.end && at > s.start) && w.box) { boxes.push(w.box); placed++; }
    }
    if (!placed && line.box) boxes.push(line.box);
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
  if (typeof block.file?.base64 === 'string') return { data: block.file.base64, mediaType: block.file.type || sniff(block.file.base64), put: (b, data, mt) => ({ ...b, file: { ...b.file, base64: data, type: mt } }), text };
  if (typeof block.base64 === 'string') return { data: block.base64, mediaType: block.mediaType || block.media_type || sniff(block.base64), put: (b, data, mt) => ({ ...b, base64: data, ...(b.mediaType ? { mediaType: mt } : {}), ...(b.media_type ? { media_type: mt } : {}) }), text };
  if (typeof block.data === 'string' && block.type === 'image') return { data: block.data, mediaType: block.mimeType || sniff(block.data), put: (b, data, mt) => ({ ...b, data, mimeType: mt }), text };
  return null;
}

/**
 * Blurs one image block. Without a working vision helper (or on a failure) the block is replaced by a text block.
 * @param {{vision: {available(): boolean, redactImage: Function}|null, dictionary?: any, all?: boolean}} ctx
 * @returns {Promise<{block: object, blurred: boolean}>}
 */
export async function maskImage(block, ctx) {
  const parts = imageParts(block);
  if (!parts) return { block, blurred: false };
  try {
    if (!ctx.vision?.available()) throw new Error('no vision');
    const r = await ctx.vision.redactImage({ buffer: Buffer.from(parts.data, 'base64'), mediaType: parts.mediaType },
      { decide: lines => decideBoxes(lines, { dictionary: ctx.dictionary }), all: !!ctx.all });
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
