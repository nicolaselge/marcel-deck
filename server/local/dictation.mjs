// Live dictation: the page sends 16 kHz mono PCM (Int16) over the WebSocket; the server sends back the text.
// The current phrase is transcribed again about once a second while the user speaks (text shown as it comes),
// and becomes final at a pause. The sound stays in memory and is dropped at the end: nothing is written to disk.

const RATE = 16000;
const MAX_SECONDS = 300;          // a dictation stops after 5 minutes
const SILENCE_END_S = 30;         // or after 30 seconds without a word
const PAUSE_MS = 700;             // a pause this long ends a phrase
const MAX_PHRASE_S = 25;          // a phrase longer than this is cut (whisper works on 30 s windows)
const PARTIAL_EVERY_MS = 900;
const MIN_SPEECH_MS = 250;

/** Root mean square of Int16 samples, 0..1. */
export function rms(samples) {
  if (!samples.length) return 0;
  let s = 0;
  for (let i = 0; i < samples.length; i++) { const v = samples[i] / 32768; s += v * v; }
  return Math.sqrt(s / samples.length);
}

/**
 * A voice detector with an adaptive floor: speech is a frame clearly above the noise of the room.
 * Frames of 20 ms. Returns true for speech.
 */
export function createVad({ ratio = 3, minLevel = 0.012 } = {}) {
  let floor = 0.005;
  return frame => {
    const level = rms(frame);
    const speech = level > Math.max(minLevel, floor * ratio);
    // The floor follows the quiet frames fast, the loud ones very slowly.
    floor = speech ? floor * 0.999 + level * 0.001 : floor * 0.95 + level * 0.05;
    return speech;
  };
}

/**
 * One dictation. `transcribe(pcm Int16Array, { lang, prompt })` → { text }. `send(msg)` goes to the page only.
 * Returns { push(Int16Array), stop(), cancel() }.
 */
export function createDictation({ id, lang = 'auto', transcribe, send, onEnd = () => {}, now = Date.now }) {
  const vad = createVad();
  const frame = RATE / 50;            // 20 ms
  let phrase = [], phraseSamples = 0, speechMs = 0, silenceMs = 0, total = 0, lastSpeech = now(), sinceSpeechMs = 0;
  let pending = Promise.resolve(), lastPartial = 0, ended = false, finals = [], partialBusy = false, carry = new Int16Array(0);

  const joined = () => { const out = new Int16Array(phraseSamples); let o = 0; for (const c of phrase) { out.set(c, o); o += c.length; } return out; };
  const context = () => finals.join(' ').slice(-300);   // the end of what was said: whisper keeps the style and the names

  async function partial() {
    if (partialBusy || ended || speechMs < MIN_SPEECH_MS) return;
    partialBusy = true; lastPartial = now();
    try {
      const r = await transcribe(joined(), { lang, prompt: context() });
      if (!ended && r.text) send({ type: 'dictate.partial', id, text: r.text });
    } catch (e) { if (!ended && e.code !== 'BUSY') send({ type: 'dictate.error', id, message: e.message, key: e.key || e.message, vars: e.vars, code: e.code || null }); }   // a busy engine only skips a preview
    finally { partialBusy = false; }
  }

  function finalize() {
    if (speechMs < MIN_SPEECH_MS) { phrase = []; phraseSamples = 0; speechMs = 0; return pending; }
    const pcm = joined();
    phrase = []; phraseSamples = 0; speechMs = 0;
    pending = pending.then(async () => {
      try {
        const r = await transcribe(pcm, { lang, prompt: context() });
        if (r.text) { finals.push(r.text); send({ type: 'dictate.final', id, text: r.text }); }
      } catch (e) { send({ type: 'dictate.error', id, message: e.message, key: e.key || e.message, vars: e.vars, code: e.code || null }); }
    });
    return pending;
  }

  async function end(reason) {
    if (ended) return;
    ended = true;
    await finalize();
    await pending;
    send({ type: 'dictate.end', id, reason });
    onEnd();
  }

  return {
    push(samples) {
      if (ended) return;
      // Whole 20 ms frames: what is left of a chunk waits for the next one.
      let data = samples;
      if (carry.length) { const all = new Int16Array(carry.length + samples.length); all.set(carry); all.set(samples, carry.length); data = all; }
      const whole = data.length - (data.length % frame);
      carry = data.slice(whole);
      for (let i = 0; i < whole; i += frame) {
        const f = data.subarray(i, i + frame);
        const speech = vad(f);
        total += frame;
        if (speech) { speechMs += 20; silenceMs = 0; sinceSpeechMs = 0; lastSpeech = now(); }
        else { silenceMs += 20; sinceSpeechMs += 20; }
        // Silence before the first word is not kept, except a short lead-in (whisper hears the attack of the first word).
        if (speech || speechMs > 0) { phrase.push(f.slice()); phraseSamples += f.length; }
        else { phrase.push(f.slice()); phraseSamples += f.length; if (phraseSamples > RATE * 0.3) { phraseSamples -= phrase.shift().length; } }
        if (speechMs > 0 && silenceMs >= PAUSE_MS) finalize();
        else if (phraseSamples >= RATE * MAX_PHRASE_S) finalize();
      }
      if (total >= RATE * MAX_SECONDS) { end('max'); return; }
      if (sinceSpeechMs >= SILENCE_END_S * 1000) { end('silence'); return; }
      if (speechMs >= MIN_SPEECH_MS && silenceMs < PAUSE_MS && now() - lastPartial >= PARTIAL_EVERY_MS) partial();
    },
    stop: () => end('stop'),
    cancel() { if (ended) return; ended = true; phrase = []; send({ type: 'dictate.end', id, reason: 'cancel' }); onEnd(); },
    get ended() { return ended; },
  };
}

/** Int16 samples from a base64 string (little endian), checked: even length, 1 MB at most per chunk. */
export function decodeChunk(b64) {
  if (typeof b64 !== 'string' || b64.length > 1.4e6 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4) throw new Error('Morceau de son invalide.');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length % 2) throw new Error('Morceau de son invalide.');
  const out = new Int16Array(buf.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}
