import { useEffect, useRef, useState } from 'react';
import { THEMES, CLOCKS, PRIZES, SKULL } from '@/lib/slots.mjs';
import { asset } from '@/lib/base.mjs';
import * as sfx from '@/lib/slot-sound.mjs';

// The machine, drawn on a pixel grid like the type: a bone-white reliquary with the skull on top, a ring of bulbs,
// columns of vertebrae and three windows. Its reels hold the parts of a question (theme, clock, prize), not fruit.

// ---- pixel pictures, drawn with Kling as one-bit pixel art and read back onto their own grids: '#' is a lit cell.
// Each becomes one path; the page scales every picture to the same box by a whole (or half) pixel, so it stays sharp.
const ICONS = {
  space: [
    '.........#####..........',
    '.......#####............',
    '.....######.............',
    '....#####........#......',
    '...######........##.....',
    '...#####.......##.##....',
    '...#####.........#......',
    '..######.........#......',
    '.######.................',
    '.######.................',
    '.######.................',
    '.######.............#...',
    '.######............###..',
    '.######...........##.##.',
    '.#######...........###..',
    '.#######............#...',
    '.########...............',
    '..########..............',
    '...#######..............',
    '...##########......##...',
    '....###############.....',
    '......############......',
    '.......#########........',
    '.........#####..........',
  ],
  science: [
    '........###########.........',
    '............................',
    '.........##.....##..........',
    '.........##.....##..........',
    '.........##.###.##..........',
    '.........##.###.##..........',
    '.........##.....##..........',
    '.........##.....##..........',
    '.........##.....##..........',
    '.........##.##..##..........',
    '.........##.##..##..........',
    '.........##.....##..........',
    '........##.......##.........',
    '.......##.....#...##........',
    '.......##....###..##........',
    '......##.....###...##.......',
    '......#.......#.....#.......',
    '.....#...............#......',
    '.....#.......##......#......',
    '....#..#############..#.....',
    '....#.########..#####.#.....',
    '...#..###.####..##.##..#....',
    '...#.##.########.#####.#....',
    '...#.############.####.#....',
    '...#.########..#######.#....',
    '...#...................#....',
    '...#####################....',
    '....###################.....',
  ],
  earth: [
    '..........#########...........',
    '........##.........####.......',
    '......##..#######.....##......',
    '.....#..##..#####.......#.....',
    '....#######..###........##....',
    '...######.##.##......######...',
    '..######..#..#......#.######..',
    '..######..##......#....#####..',
    '.###########.......##########.',
    '.##########........####..####.',
    '.#########........#..##.#####.',
    '#.#######..........##...######',
    '#..#####..........########.###',
    '#..##............#######.##..#',
    '#...###..........########.##.#',
    '#.....#..........########....#',
    '#.......####......#########..#',
    '#.......#####........#####...#',
    '.#.....########......####...#.',
    '.#......######.......####...#.',
    '..#......#####......####.#.#..',
    '..#......####........###.#.#..',
    '..##.....###.........##...##..',
    '...##....##..............##...',
    '....##....#.............##....',
    '.....##...#............##.....',
    '......###............###......',
    '........#####.....####........',
    '..........#########...........',
    '..............................',
  ],
  history: [
    '.....#############.....',
    '.....#...........#.....',
    '.....#############.....',
    '....#..#.#####....#....',
    '....#..#.......#..#....',
    '.....##.#######.##.....',
    '.......................',
    '.......#########.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......#.#.#.#.#.......',
    '.......................',
    '......###########......',
    '.......................',
    '.....#############.....',
    '.....#############.....',
  ],
  tech: [
    '.......##..##..##..##..##........',
    '.......##..##..##..##..##........',
    '.......##..##..##..##..##........',
    '.................................',
    '.....######################......',
    '....########################.....',
    '....##....................##.....',
    '###.##....................##.####',
    '....##....................##.....',
    '....##....................##.....',
    '######....................##.####',
    '###.##....................##.####',
    '....##....................##.....',
    '....##....................##.....',
    '###.##....................##.####',
    '###.##....................##.####',
    '....##....................##.....',
    '....##....................##.....',
    '###.##....................##.####',
    '###.##....................##.####',
    '....##....................##.....',
    '....##....................##.....',
    '###.##....................##.####',
    '....##....................##.....',
    '....##....................##.....',
    '###.##....................##.####',
    '###.##....................##.###.',
    '....########################.....',
    '.....######################......',
    '.................................',
    '.......##..##..##..##..##........',
    '.......##..##..##..##..##........',
    '.......##..##..##..##..##........',
  ],
  screen: [
    '...................................',
    '............................##.....',
    '........................######.....',
    '...................###########.....',
    '...............#########....##.....',
    '..........#########.........##.....',
    '..........##............#######....',
    '..........##.......###############.',
    '..........##############....##.###.',
    '..........#########.........##...##',
    '..........######............##...##',
    '..........##................##...##',
    '..........##................##...##',
    '..........##................##...##',
    '..........##................##...##',
    '..........##................##...##',
    '..........##................##...##',
    '..........##................##...##',
    '..........##................##.....',
    '..........##................##.....',
    '..........##................##.....',
    '..........##................##.....',
    '..........##................##.....',
    '..........##..........#####.##.....',
    '..........##........##########.....',
    '...######.##.......###########.....',
    '...######.##.......###########.....',
    '..##########.......###########.....',
    '############.......###########.....',
    '############........########.......',
    '############.........######........',
    '.###########.......................',
    '..########.........................',
    '...######..........................',
    '...................................',
  ],
  numbers: [
    '.....................................',
    '.###################################.',
    '.###################################.',
    '###...............................###',
    '##...##....##....##....##....##....##',
    '##...##....##....##....##....##....##',
    '##...##....##....##....##....##....##',
    '##...##....##....##....##....##....##',
    '##...##....##....##....##....##....##',
    '##..####..####..####..####..####...##',
    '##..####..####..####..####..####...##',
    '##.................................##',
    '##.................................##',
    '#####################################',
    '#####################################',
    '##.................................##',
    '##...##....##....##....##....##....##',
    '##...##....##....##....##....##....##',
    '##..####..####..####..####..####...##',
    '##..####..####..####..####..####...##',
    '##.................................##',
    '##..####..####..####..####..####...##',
    '##..####..####..####..####..####...##',
    '##.................................##',
    '##..####..####..####..####..####...##',
    '##..####..####..####..####..####...##',
    '##.................................##',
    '##..####..####..####..####..####...##',
    '##..####..####..####..####..####...##',
    '##.................................##',
    '##..####..####..####..####..####...##',
    '##..####..####..####..####..####...##',
    '##.................................##',
    '.##...............................##.',
    '.###################################.',
    '.###################################.',
    '.....................................',
  ],
  [SKULL]: [
    '...........#########............',
    '........###############.........',
    '........###############.........',
    '......###################.......',
    '.....#####################......',
    '.....#####################......',
    '....#######################.....',
    '....#######################.....',
    '...#########################....',
    '...##.###################.##....',
    '...##.###################.##....',
    '...##.###################.##....',
    '...#.###....#######....###.#....',
    '...#.##......#####......##.#....',
    '....##.......#####.......##.....',
    '....##.......#####.......##.....',
    '....##.......##.##.......##.....',
    '....##......###.###......##.....',
    '...###.....###...###....####....',
    '...##########....###########....',
    '....########......#########.....',
    '.....########..#..########......',
    '........###############.........',
    '......##.############..##.......',
    '......##.####.#.#.#.#..##.......',
    '......##.##.#.#.#.#.#..##.......',
    '......##...............##.......',
    '......##.##.#.#.#.#.#..##.......',
    '......###################.......',
    '........###############.........',
    '...........#########............',
    '...........#########............',
  ],
};

function pathOf(rows) {
  let d = '';
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== '#') continue;
      let w = 1;
      while (row[x + w] === '#') w++;
      d += `M${x} ${y}h${w}v1h-${w}z`;
      x += w - 1;
    }
  });
  return d;
}
const PATHS = Object.fromEntries(Object.entries(ICONS).map(([k, rows]) => [k, pathOf(rows)]));

function Pic({ name }) {
  const n = ICONS[name].length;
  return <svg className="pic" viewBox={`0 0 ${n} ${n}`} style={{ '--n': n }} shapeRendering="crispEdges" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}

/** One symbol, as the reel shows it: a picture for the theme or the skull, a number for the clock and the prize. */
export function Symbol({ reel, index, hit = false }) {
  const s = [THEMES, CLOCKS, PRIZES][reel][index];
  const h = hit ? ' hit' : '';
  if (s.key === SKULL) return <span className={`sym skull-sym${h}`}><Pic name={SKULL} /></span>;
  if (reel === 0) return <span className={`sym${h}`}><Pic name={s.key} /></span>;
  if (reel === 1) return <span className={`sym num${h}`}><b>{s.seconds}</b></span>;
  return <span className={`sym num${h}`}><b>{s.key.replace('x', '×')}</b></span>;
}

const REEL_NAMES = ['Theme', 'Clock', 'Prize'];

// ---- the motion. A reel's place is one curve of time, measured in symbols: it speeds up, turns at full speed, and
// once its stop is known it slows into it with a small bounce, arriving at the same moment as before (the answer
// clock is already running on chain). Nothing switches from one animation to another, so nothing jumps.
const SPEED = 16;                       // symbols a second at full speed
const SPIN_UP = 0.4;                    // seconds to get there
const BOUNCE = 0.9;                     // how far past its stop a reel swings before it settles
const K = BOUNCE + 3;                   // the slope the slowing curve starts with, so the speed carries on unbroken
const LAND = [0.9, 1.5, 2.2];           // seconds after the stops arrive that each reel comes to rest
const SETTLE = 0.45;                    // then a beat before the machine says it is done
const slow = (u) => { const v = u - 1; return 1 + (BOUNCE + 1) * v * v * v + BOUNCE * v * v; };
const cruise = (t) => (t < SPIN_UP ? (SPEED * t * t) / (2 * SPIN_UP) : SPEED * (t - SPIN_UP / 2));

/** When to start slowing, so the reel rests on symbol `stop` at `end`, without its speed jumping. */
function planStop(now, end, stop, len) {
  const lo = Math.max(now, SPIN_UP), hi = end - 0.35, want = end - 1;
  const reach = (ts) => cruise(ts) + (SPEED * (end - ts)) / K;            // where it rests if it starts slowing at ts
  const startFor = (P) => (P / SPEED + SPIN_UP / 2 - end / K) / (1 - 1 / K);
  let best = null;
  if (hi > lo) {
    for (let P = Math.ceil((reach(lo) - stop) / len) * len + stop; P <= reach(hi); P += len) {
      const ts = startFor(P);
      if (ts >= lo - 1e-6 && ts <= hi + 1e-6 && (!best || Math.abs(ts - want) < Math.abs(best.ts - want))) best = { ts, P, dur: end - ts };
    }
  }
  if (!best) {                                                         // too late for that moment: rest a little later
    const ts = lo, from = cruise(ts), P = Math.ceil((from + 2 - stop) / len) * len + stop;
    best = { ts, P, dur: (K * (P - from)) / SPEED };
  }
  best.from = cruise(best.ts);
  return best;
}

function placeAt(t, plan) {
  if (!plan || t < plan.ts) return cruise(t);
  const u = Math.min((t - plan.ts) / plan.dur, 1);
  return plan.from + (plan.P - plan.from) * slow(u);
}

/**
 * `stops`: where each reel ends ([theme, clock, prize] indexes), or null while it is not decided yet.
 * `spinning`: the reels turn. Once `stops` arrives they stop one after the other, then `onStopped` is called.
 * `skull`: 'still', or which clip plays on top ('loading', 'win', 'lose'). `lit`: '', 'win', 'lose' or 'jackpot'.
 */
export default function Machine({ stops, spinning, lit = '', onStopped, compact = false, skull = 'still' }) {
  const [landed, setLanded] = useState([false, false, false]);
  const timers = useRef([]);
  const started = useRef(0);
  const plans = useRef([null, null, null]);
  const strips = [useRef(null), useRef(null), useRef(null)];
  const reels = [THEMES, CLOCKS, PRIZES];
  const still = useRef(false);
  // each reel starts turning from where it rests, so nothing jumps when the spin begins
  const rest = useRef([0, 1, 2].map((r) => restOf(r, stops)));
  const base = useRef(rest.current);
  if (!spinning) rest.current = [0, 1, 2].map((r) => restOf(r, stops));

  // the frames: each reel's strip is moved straight on the compositor, no re-render
  useEffect(() => {
    if (!spinning) return;
    still.current = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    started.current = performance.now();
    base.current = rest.current.slice();
    plans.current = [null, null, null];
    setLanded([false, false, false]);
    const last = base.current.slice(), fast = [false, false, false];
    const cellAt = base.current.slice();                 // which symbol was last on the middle row, for the ratchet
    sfx.lever();
    let prev = 0, raf = 0;
    const frame = (ms) => {
      const t = (ms - started.current) / 1000, dt = Math.max(t - prev, 1 / 240);
      prev = t;
      reels.forEach((reel, r) => {
        const el = strips[r].current;
        if (!el) return;
        const len = reel.length, plan = plans.current[r];
        const p = base.current[r] + (still.current ? (plan && t >= plan.ts + plan.dur ? plan.P : 0) : placeAt(t, plan));
        const x = ((p % len) + len) % len;
        el.style.transform = `translate3d(0, calc(var(--cell) * ${-(len + x)}), 0)`;
        const speed = Math.abs(p - last[r]) / dt;
        const c = Math.floor(p + 0.5);
        if (c !== cellAt[r]) { cellAt[r] = c; sfx.tick(r, speed); }
        const f = !still.current && t > 0.05 && speed > 7;
        if (f !== fast[r]) { fast[r] = f; el.classList.toggle('fast', f); }
        last[r] = p;
      });
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [spinning]); // eslint-disable-line react-hooks/exhaustive-deps

  // the stops arrive: plan each reel's landing, then say when they are all at rest
  useEffect(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (!spinning || !stops) return;
    const now = (performance.now() - started.current) / 1000;
    let end = 0;
    plans.current = stops.map((stop, r) => {
      const len = reels[r].length, plan = planStop(now, now + LAND[r], (((stop - base.current[r]) % len) + len) % len, len);
      end = Math.max(end, plan.ts + plan.dur);
      timers.current.push(setTimeout(() => {
        sfx.stop(r, reels[r][stop].key === SKULL);
        setLanded((l) => l.map((v, i) => (i === r ? true : v)));
      }, (plan.ts + plan.dur - now) * 1000));
      return plan;
    });
    timers.current.push(setTimeout(() => onStopped?.(), (end - now + SETTLE) * 1000));
    return () => timers.current.forEach(clearTimeout);
  }, [spinning, stops]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (lit === 'jackpot') sfx.jackpot(); }, [lit]);

  const state = (r) => (!spinning ? 'rest' : landed[r] ? 'landed' : 'turning');

  return (
    <div className={`machine${compact ? ' compact' : ''}${spinning && !landed[2] ? ' is-spinning' : ''}${lit ? ` lit-${lit}` : ''}`}>
      <div className="crown">
        <span className="halo" aria-hidden="true">{Array.from({ length: 13 }, (_, i) => <i key={i} style={{ '--i': i }} />)}</span>
        {skull === 'still'
          ? <img className="head" src={asset('/media/skull.webp')} alt="" width="320" height="320" />
          : <video key={skull} className="head" src={asset(`/media/skull-${skull}.mp4`)} autoPlay muted loop playsInline aria-hidden="true" />}
      </div>
      <div className="body">
        <span className="bulbs" aria-hidden="true">{Array.from({ length: 22 }, (_, i) => <i key={i} style={{ '--i': i }} />)}</span>
        <div className="windows">
          {reels.map((reel, r) => (
            <div key={r} className={`window ${state(r)}`}>
              <div className="glass" aria-label={`${REEL_NAMES[r]}: ${stops && (landed[r] || !spinning) ? labelOf(r, stops[r]) : 'turning'}`}>
                {/* the whole strip is always there, so the rows above and below show at rest too */}
                <div className={`strip${spinning ? '' : ' still'}`} ref={strips[r]}
                     style={{ transform: `translate3d(0, calc(var(--cell) * ${-(reel.length + (spinning ? rest.current[r] : restOf(r, stops)))}), 0)` }}>
                  {[0, 1, 2].flatMap((k) => reel.map((_, i) => <Symbol key={`${k}-${i}`} reel={r} index={i} hit={!spinning && k === 1 && i === restOf(r, stops)} />))}
                </div>
              </div>
              <span className="caption" aria-hidden="true">{spinning && !landed[r] ? REEL_NAMES[r] : labelOf(r, restOf(r, stops))}</span>
            </div>
          ))}
        </div>
        <span className="filigree left" aria-hidden="true" />
        <span className="filigree right" aria-hidden="true" />
      </div>
      <div className="plinth" aria-hidden="true"><i /><i /><i /></div>
    </div>
  );
}

// where a reel sits when it is not turning
function restOf(r, stops) {
  return stops ? stops[r] : r === 0 ? 0 : [THEMES, CLOCKS, PRIZES][r].length - 2;
}

function labelOf(r, i) {
  const s = [THEMES, CLOCKS, PRIZES][r][i];
  if (r === 0) return s.label;
  if (r === 1) return `${s.seconds} seconds`;
  return s.key === SKULL ? 'skull' : s.key.replace('x', '×');
}
