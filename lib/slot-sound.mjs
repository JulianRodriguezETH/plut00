// The machine's sounds, made in the browser with Web Audio (no files): the lever, the ratchet of each reel as its
// symbols pass the middle row, the thud of a reel coming to rest (a low toll when it rests on a skull), and a
// chiptune run for three skulls. Nothing plays until a click has woken the audio, and `on` mutes it all.

let ctx = null, out = null, noise = null;
let on = true, offline = false;

export function setSound(value) { on = Boolean(value); if (!on && out) out.gain.setTargetAtTime(0, ctx.currentTime, 0.02); else if (out) out.gain.setTargetAtTime(0.8, ctx.currentTime, 0.02); }

/** Call from a click (Spin): browsers only let audio start after one. */
export function wake() {
  if (typeof window === 'undefined') return null;
  try {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      out = ctx.createGain(); out.gain.value = on ? 0.8 : 0;
      const squash = ctx.createDynamicsCompressor();
      squash.threshold.value = -14; squash.ratio.value = 4; squash.attack.value = 0.003; squash.release.value = 0.12;
      out.connect(squash).connect(ctx.destination);
      noise = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.5), ctx.sampleRate);
      const d = noise.getChannelData(0);
      let s = 0x9e3779b9;
      for (let i = 0; i < d.length; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; d[i] = ((s >>> 0) / 4294967296) * 2 - 1; }
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  } catch { ctx = null; }
  return ctx;
}

const ready = () => offline || (on && ctx && ctx.state === 'running');
// a page that is being filmed can ask for the list of sounds, to render them in step with its frames
const note = (name, args) => { try { globalThis.__slotSounds?.push({ name, args, at: performance.now() }); } catch {} };

function burst({ at, dur, type = 'bandpass', freq, q = 1, gain, sweepTo }) {
  const src = ctx.createBufferSource(); src.buffer = noise;
  const f = ctx.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(freq, at); f.Q.value = q;
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, at + dur);
  const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + Math.min(0.004, dur / 4));
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  src.connect(f).connect(g).connect(out);
  src.start(at, Math.random() * 0.4, dur + 0.02);
}

function tone({ at, dur, type = 'sine', from, to = from, gain, attack = 0.003 }) {
  const o = ctx.createOscillator(); o.type = type;
  o.frequency.setValueAtTime(from, at);
  if (to !== from) o.frequency.exponentialRampToValueAtTime(to, at + dur * 0.8);
  const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  o.connect(g).connect(out);
  o.start(at); o.stop(at + dur + 0.02);
}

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
  if (skull) {
    tone({ at: t + 0.01, dur: 0.75, type: 'triangle', from: 110 - r * 7, gain: 0.22, attack: 0.01 });
    tone({ at: t + 0.01, dur: 0.75, type: 'triangle', from: 116.5 - r * 7, gain: 0.12, attack: 0.01 });
  }
}

/** Three skulls: a fast run up in square waves, twice. */
export function jackpot(t) {
  note('jackpot', []);
  if (!ready()) return;
  t ??= ctx.currentTime;
  const notes = [262, 330, 392, 523, 659, 784, 1047];
  for (let k = 0; k < 2; k++) notes.forEach((f, i) => tone({ at: t + k * 0.46 + i * 0.06, dur: 0.09, type: 'square', from: f, gain: 0.12 }));
  tone({ at: t + 0.92, dur: 0.6, type: 'square', from: 1047, gain: 0.1 });
}

/** Renders a list of sounds ({ name, args, at } with `at` in seconds) to an AudioBuffer, for filming the machine. */
export async function renderSounds(list, seconds, rate = 48000) {
  const keep = [ctx, out, noise];
  const off = new OfflineAudioContext(2, Math.ceil(seconds * rate), rate);
  ctx = off; out = off.createGain(); out.gain.value = 0.8;
  const squash = off.createDynamicsCompressor();
  squash.threshold.value = -14; squash.ratio.value = 4; squash.attack.value = 0.003; squash.release.value = 0.12;
  out.connect(squash).connect(off.destination);
  noise = off.createBuffer(1, Math.floor(rate * 0.5), rate);
  const d = noise.getChannelData(0);
  let s = 0x9e3779b9;
  for (let i = 0; i < d.length; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; d[i] = ((s >>> 0) / 4294967296) * 2 - 1; }
  offline = true;
  const fns = { lever, tick, stop, jackpot };
  const was = globalThis.__slotSounds; globalThis.__slotSounds = null;
  try { for (const e of list) fns[e.name](...e.args, Math.max(e.at, 0)); } finally { offline = false; globalThis.__slotSounds = was; }
  const buffer = await off.startRendering();
  [ctx, out, noise] = keep;
  return buffer;
}
