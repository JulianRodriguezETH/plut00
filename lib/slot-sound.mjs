// The machine's sounds, made in the browser with Web Audio (no files): the lever, the ratchet of each reel as its
// symbols pass the middle row, the thud of a reel coming to rest (a short low note on a skull), a short dark win,
// and a slightly longer one for three skulls. A losing spin makes no sound of its own. A short hall of reverb sits
// under the dark parts. Nothing plays until a click has woken the audio, and `on` mutes it all.

let ctx = null, out = null, hall = null, noise = null;
let on = true, offline = false;

export function setSound(value) {
  on = Boolean(value);
  if (out && !offline) out.gain.setTargetAtTime(on ? 0.72 : 0, ctx.currentTime, 0.02);
}

// the bus: everything into a compressor; the dark sounds also send to a hall made from decaying noise
function build(c) {
  const master = c.createGain(); master.gain.value = on || offline ? 0.72 : 0;
  const squash = c.createDynamicsCompressor();
  squash.threshold.value = -14; squash.ratio.value = 4; squash.attack.value = 0.003; squash.release.value = 0.12;
  master.connect(squash).connect(c.destination);
  const n = c.createBuffer(1, Math.floor(c.sampleRate * 0.5), c.sampleRate), d = n.getChannelData(0);
  let s = 0x9e3779b9;
  for (let i = 0; i < d.length; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; d[i] = ((s >>> 0) / 4294967296) * 2 - 1; }
  const len = Math.floor(c.sampleRate * 2.6), ir = c.createBuffer(2, len, c.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const x = ir.getChannelData(ch);
    for (let i = 0; i < len; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; x[i] = (((s >>> 0) / 4294967296) * 2 - 1) * Math.pow(1 - i / len, 3.2); }
  }
  const verb = c.createConvolver(); verb.buffer = ir;
  const dark = c.createBiquadFilter(); dark.type = 'lowpass'; dark.frequency.value = 2600;
  const send = c.createGain(); send.gain.value = 0.55;
  send.connect(verb).connect(dark).connect(master);
  return { master, send, noise: n };
}

/** Call from a click (Spin): browsers only let audio start after one. */
export function wake() {
  if (typeof window === 'undefined') return null;
  try {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      ({ master: out, send: hall, noise } = build(ctx));
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  } catch { ctx = null; }
  return ctx;
}

const ready = () => offline || (on && ctx && ctx.state === 'running');
// a page that is being filmed can ask for the list of sounds, to render them in step with its frames
const note = (name, args) => { try { globalThis.__slotSounds?.push({ name, args, at: performance.now() }); } catch {} };

function burst({ at, dur, type = 'bandpass', freq, q = 1, gain, sweepTo, wet = 0 }) {
  const src = ctx.createBufferSource(); src.buffer = noise;
  const f = ctx.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(freq, at); f.Q.value = q;
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, at + dur);
  const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + Math.min(0.004, dur / 4));
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  src.connect(f).connect(g).connect(out);
  if (wet) { const w = ctx.createGain(); w.gain.value = wet; g.connect(w).connect(hall); }
  src.start(at, Math.random() * 0.4, dur + 0.02);
}

function tone({ at, dur, type = 'sine', from, to = from, gain, attack = 0.003, cut = 0, wet = 0, detune = 0 }) {
  const o = ctx.createOscillator(); o.type = type; o.detune.value = detune;
  o.frequency.setValueAtTime(from, at);
  if (to !== from) o.frequency.exponentialRampToValueAtTime(to, at + dur * 0.8);
  const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  let head = o;
  if (cut) { const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = cut; f.Q.value = 0.7; head = o.connect(f); }
  head.connect(g).connect(out);
  if (wet) { const w = ctx.createGain(); w.gain.value = wet; g.connect(w).connect(hall); }
  o.start(at); o.stop(at + dur + 0.02);
}

// a bell: a sine with inharmonic partials, slow to fade
function bell(at, f, gain, dur = 2.4) {
  [[1, 1], [2.76, 0.42], [5.4, 0.2], [0.5, 0.35]].forEach(([m, g], i) =>
    tone({ at, dur: dur / (1 + i * 0.6), from: f * m, gain: gain * g, attack: 0.002, wet: 0.9 }));
}

// an organ chord: detuned saws, closed down to a murmur
function organ(at, freqs, gain, dur) {
  freqs.forEach((f) => [-7, 7].forEach((d) => tone({ at, dur, type: 'sawtooth', from: f, gain: gain / freqs.length, attack: 0.08, cut: 900, wet: 0.7, detune: d })));
}

const A = 55;                                            // A1; the machine speaks in A minor, phrygian for the jackpot
const st = (n) => A * Math.pow(2, n / 12);

/** The lever: a short rising whirr as the reels start. */
export function lever(t) {
  note('lever', []);
  if (!ready()) return;
  t ??= ctx.currentTime;
  burst({ at: t, dur: 0.34, freq: 380, sweepTo: 2400, q: 1.6, gain: 0.7 });
  tone({ at: t + 0.02, dur: 0.14, type: 'square', from: 196, to: 392, gain: 0.09 });
}

/** One symbol passing the middle row of reel `r`; `speed` in symbols a second (quieter when fast). */
export function tick(r, speed, t) {
  note('tick', [r, speed]);
  if (!ready()) return;
  t ??= ctx.currentTime;
  const slow = 1 - Math.min(speed / 16, 1);
  burst({ at: t, dur: 0.02 + slow * 0.014, freq: [2300, 2700, 3100][r], q: 3, gain: 0.32 + slow * 0.5 });
  tone({ at: t, dur: 0.012, type: 'square', from: [1800, 2000, 2200][r], gain: 0.025 + slow * 0.04 });
}

/** Reel `r` comes to rest; on a skull it tolls. */
export function stop(r, skull, t) {
  note('stop', [r, skull]);
  if (!ready()) return;
  t ??= ctx.currentTime;
  burst({ at: t, dur: 0.05, type: 'lowpass', freq: 1400, gain: 0.3 });
  tone({ at: t, dur: 0.16, from: 170 + r * 22, to: 58, gain: 0.55 });
  if (skull) tone({ at: t + 0.01, dur: 0.28, type: 'triangle', from: 110 - r * 7, gain: 0.2, attack: 0.005 });
}

/** A right answer paid: short and dark, a low bell and a minor third up, under half a second before it rings out. */
export function win(t) {
  note('win', []);
  if (!ready()) return;
  t ??= ctx.currentTime;
  tone({ at: t, dur: 0.5, from: st(12), gain: 0.4, attack: 0.004, wet: 0.25 });                // A2, the floor
  bell(t, st(24), 0.26, 0.9);                                                                   // A3
  bell(t + 0.09, st(27), 0.22, 0.8);                                                            // C4
}

/** Three skulls: two quick tolls and a dark chord, about a second. */
export function jackpot(t) {
  note('jackpot', []);
  if (!ready()) return;
  t ??= ctx.currentTime;
  [0, 0.16].forEach((d) => { bell(t + d, st(12), 0.34, 0.9); tone({ at: t + d, dur: 0.3, from: st(0), gain: 0.38, wet: 0.2 }); });
  organ(t + 0.32, [st(12), st(15), st(19), st(24)], 0.5, 0.8);                                  // A minor
  bell(t + 0.32, st(36), 0.18, 1);
}

/** Renders a list of sounds ({ name, args, at } with `at` in seconds) to an AudioBuffer, for filming the machine. */
export async function renderSounds(list, seconds, rate = 48000) {
  const keep = [ctx, out, hall, noise];
  const off = new OfflineAudioContext(2, Math.ceil(seconds * rate), rate);
  offline = true;
  ctx = off; ({ master: out, send: hall, noise } = build(off));
  const fns = { lever, tick, stop, win, jackpot };
  const was = globalThis.__slotSounds; globalThis.__slotSounds = null;
  try { for (const e of list) fns[e.name](...e.args, Math.max(e.at, 0)); } finally { globalThis.__slotSounds = was; }
  try { return await off.startRendering(); } finally { offline = false; [ctx, out, hall, noise] = keep; }
}
