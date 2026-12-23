// Marcel Deck — the audio worklet of the dictation (local.js): the microphone down to 16 kHz mono, Int16, frames of 100 ms.
// A file of its own: the page's content security policy allows scripts from the server only, not from a blob.
class P extends AudioWorkletProcessor {
  constructor() { super(); this.r = sampleRate / 16000; this.acc = 0; this.n = 0; this.pos = 0; this.out = new Int16Array(1600); this.k = 0; this.sq = 0; }
  process(inputs) {
    const c = inputs[0] && inputs[0][0];
    if (!c) return true;
    for (let i = 0; i < c.length; i++) {
      this.acc += c[i]; this.n++; this.pos += 1;
      if (this.pos >= this.r) {
        this.pos -= this.r;
        const v = Math.max(-1, Math.min(1, this.acc / this.n)); this.acc = 0; this.n = 0;
        this.out[this.k++] = v < 0 ? v * 32768 : v * 32767; this.sq += v * v;
        if (this.k === 1600) { this.port.postMessage({ pcm: this.out.buffer, rms: Math.sqrt(this.sq / 1600) }, [this.out.buffer]); this.out = new Int16Array(1600); this.k = 0; this.sq = 0; }
      }
    }
    return true;
  }
}
registerProcessor('dictate-pcm', P);
