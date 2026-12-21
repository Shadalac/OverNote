// Tiny shared sound helper for the timer chime and event reminders.
//
// Why this exists: WebView2 (like Chrome) starts audio "suspended" until the
// page has seen a click or key press, and an AudioContext created later from
// a timer callback can stay silent. So we unlock audio on the first
// interaction, always resume() before playing, and fall back to a plain
// <audio> element playing a generated WAV if WebAudio still isn't running.
// No sound files are shipped — the tones are synthesized.

const SOUND_KEY = "overnote-sound-on";

export function getSoundOn() {
  try {
    return localStorage.getItem(SOUND_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setSoundOn(on) {
  try {
    localStorage.setItem(SOUND_KEY, on ? "1" : "0");
  } catch {
    // best-effort
  }
}

let ctx = null;

function getCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC();
    } catch {
      ctx = null;
    }
  }
  return ctx;
}

/** Call from any user gesture (or let installAudioUnlock do it). */
export function unlockAudio() {
  const c = getCtx();
  if (c && c.state === "suspended") c.resume().catch(() => {});
}

let unlockInstalled = false;
export function installAudioUnlock() {
  if (unlockInstalled || typeof window === "undefined") return;
  unlockInstalled = true;
  const handler = () => {
    unlockAudio();
    if (ctx && ctx.state === "running") {
      window.removeEventListener("pointerdown", handler, true);
      window.removeEventListener("keydown", handler, true);
    }
  };
  window.addEventListener("pointerdown", handler, true);
  window.addEventListener("keydown", handler, true);
}

// Note patterns: [frequencyHz, startOffsetSeconds, lengthSeconds]
const PATTERNS = {
  timer: [
    [880, 0, 0.5],
    [1175, 0.16, 0.5],
    [1568, 0.32, 0.6],
  ],
  reminder: [
    [660, 0, 0.35],
    [880, 0.18, 0.35],
    [1320, 0.36, 0.55],
  ],
  soft: [
    [988, 0, 0.3],
    [1319, 0.14, 0.4],
  ],
};

function playWebAudio(pattern, volume) {
  const c = getCtx();
  if (!c || c.state !== "running") return false;
  const t0 = c.currentTime + 0.02;
  for (const [freq, off, len] of pattern) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    const s = t0 + off;
    gain.gain.setValueAtTime(0.0001, s);
    gain.gain.exponentialRampToValueAtTime(volume, s + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, s + len);
    osc.connect(gain).connect(c.destination);
    osc.start(s);
    osc.stop(s + len + 0.05);
  }
  return true;
}

// ---- WAV fallback ----------------------------------------------------------
const wavCache = {};

function makeWavUrl(name, pattern, volume) {
  if (wavCache[name]) return wavCache[name];
  const rate = 22050;
  const total = Math.ceil(
    (Math.max(...pattern.map(([, off, len]) => off + len)) + 0.1) * rate
  );
  const samples = new Int16Array(total);
  for (const [freq, off, len] of pattern) {
    const start = Math.floor(off * rate);
    const n = Math.floor(len * rate);
    for (let i = 0; i < n && start + i < total; i++) {
      const t = i / rate;
      const env = Math.min(1, t / 0.02) * Math.exp(-3.2 * (t / len));
      const v = Math.sin(2 * Math.PI * freq * t) * env * volume * 1.6;
      samples[start + i] = Math.max(
        -32768,
        Math.min(32767, samples[start + i] + Math.round(v * 32767))
      );
    }
  }
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const dv = new DataView(buf);
  const wr = (o, s) => [...s].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
  wr(0, "RIFF");
  dv.setUint32(4, 36 + samples.length * 2, true);
  wr(8, "WAVE");
  wr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  wr(36, "data");
  dv.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) dv.setInt16(44 + i * 2, samples[i], true);
  const url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  wavCache[name] = url;
  return url;
}

function playFallback(name, pattern, volume) {
  try {
    const a = new Audio(makeWavUrl(name, pattern, volume));
    a.volume = 1;
    a.play().catch(() => {});
  } catch {
    // no audio at all — visual alerts still show
  }
}

/** Play one chime. kind: "timer" | "reminder" | "soft". Respects the sound toggle unless force. */
export function playTone(kind = "timer", { force = false } = {}) {
  if (!force && !getSoundOn()) return;
  const pattern = PATTERNS[kind] || PATTERNS.timer;
  const volume = 0.3;
  const c = getCtx();
  if (c && c.state === "suspended") {
    c.resume()
      .then(() => {
        if (!playWebAudio(pattern, volume)) playFallback(kind, pattern, volume);
      })
      .catch(() => playFallback(kind, pattern, volume));
    return;
  }
  if (!playWebAudio(pattern, volume)) playFallback(kind, pattern, volume);
}

/** Repeating chime (e.g. while the timer is ringing). Returns a stop function. */
export function startRinging(kind = "timer", times = 4, gapMs = 1400) {
  let left = times;
  let handle = null;
  const ring = () => {
    if (left <= 0) return;
    left--;
    playTone(kind);
    handle = setTimeout(ring, gapMs);
  };
  ring();
  return () => {
    left = 0;
    clearTimeout(handle);
  };
}

// ---- Sticker sounds --------------------------------------------------------
// "peel": adhesive crackle. "stick": a soft paper pat. "trash": a scrunch + drop.
let noiseBuf = null;
function getNoise(c) {
  if (!noiseBuf || noiseBuf.sampleRate !== c.sampleRate) {
    noiseBuf = c.createBuffer(1, Math.floor(c.sampleRate * 0.6), c.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  return noiseBuf;
}

function noiseBurst(c, t0, dur, { type = "bandpass", f0 = 1000, f1 = f0, q = 1, gain = 0.2 }) {
  const src = c.createBufferSource();
  src.buffer = getNoise(c);
  src.loop = true;
  const filt = c.createBiquadFilter();
  filt.type = type;
  filt.Q.value = q;
  filt.frequency.setValueAtTime(f0, t0);
  filt.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + Math.min(0.03, dur / 3));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  src.connect(filt).connect(g).connect(c.destination);
  src.start(t0);
  src.stop(t0 + dur + 0.05);
}

function thump(c, t0, { f0 = 200, f1 = 60, dur = 0.12, gain = 0.45 }) {
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(f0, t0);
  osc.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
  g.gain.setValueAtTime(gain, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(c.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

// Short grains of filtered noise scattered over a window -- the crackle of
// adhesive letting go. `density` runs from start to end (grains per second).
function crackle(c, t0, dur, { d0 = 40, d1 = 140, f0 = 2500, f1 = 5500, gain = 0.12 }) {
  let t = 0;
  while (t < dur) {
    const k = t / dur;
    const density = d0 + (d1 - d0) * k;
    const f = f0 + (f1 - f0) * k * (0.7 + Math.random() * 0.6);
    const g = gain * (0.35 + Math.random() * 0.65) * (0.6 + 0.4 * Math.sin(Math.PI * Math.min(1, k * 1.15)));
    noiseBurst(c, t0 + t, 0.009 + Math.random() * 0.012, { type: "bandpass", f0: f, f1: f * 0.8, q: 2.5, gain: g });
    t += (0.5 + Math.random()) / density;
  }
}

function tick(c, t0, freq, gain, dur = 0.03) {
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(freq, t0);
  osc.frequency.exponentialRampToValueAtTime(freq * 0.55, t0 + dur);
  g.gain.setValueAtTime(gain, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(c.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

export function playStickerSound(kind) {
  if (!getSoundOn()) return;
  const c = getCtx();
  if (!c) return;
  const run = () => {
    const t = c.currentTime + 0.005;
    if (kind === "peel") {
      // "krrrrt": adhesive crackle that speeds up, with a faint paper hiss
      crackle(c, t, 0.26, { d0: 35, d1: 170, f0: 2200, f1: 5200, gain: 0.14 });
      noiseBurst(c, t, 0.26, { type: "highpass", f0: 3500, f1: 6000, q: 0.5, gain: 0.025 });
    } else if (kind === "stick") {
      // "pap": a soft pat of paper on a surface, a hint of rub, a tiny tick
      noiseBurst(c, t, 0.07, { type: "lowpass", f0: 1400, f1: 350, q: 0.7, gain: 0.34 });
      thump(c, t, { f0: 170, f1: 85, dur: 0.07, gain: 0.2 });
      noiseBurst(c, t + 0.012, 0.05, { type: "bandpass", f0: 3200, f1: 2400, q: 1.1, gain: 0.07 });
      tick(c, t + 0.004, 1500, 0.05, 0.025);
      crackle(c, t + 0.035, 0.07, { d0: 70, d1: 40, f0: 3000, f1: 2200, gain: 0.05 });
    } else if (kind === "trash") {
      // paper scrunch, then a soft drop
      crackle(c, t, 0.22, { d0: 60, d1: 90, f0: 1500, f1: 3200, gain: 0.16 });
      noiseBurst(c, t + 0.2, 0.09, { type: "lowpass", f0: 900, f1: 250, q: 0.7, gain: 0.22 });
      thump(c, t + 0.2, { f0: 120, f1: 55, dur: 0.1, gain: 0.18 });
    }
  };
  if (c.state === "suspended") c.resume().then(run).catch(() => {});
  else run();
}
