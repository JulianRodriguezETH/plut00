import { useEffect, useMemo, useRef, useState } from 'react';
import { THEMES, CLOCKS, PRIZES, SKULL } from '@/lib/slots.mjs';
import { asset } from '@/lib/base.mjs';

// The machine, drawn on a pixel grid like the type: a bone-white reliquary with the skull on top, a ring of bulbs,
// columns of vertebrae and three windows. Its reels hold the parts of a question (theme, clock, prize), not fruit.

// ---- pixel pictures: '#' is a lit cell. Drawn small and scaled by whole numbers, so they stay sharp.
const ICONS = {
  space: [
    '.....###.....',
    '...#######...',
    '..#########.#',
    '.#########.#.',
    '.########.##.',
    '#######.####.',
    '######.#####.',
    '.###.#######.',
    '.#.########..',
    '#.#########..',
    '.#..######...',
    '.....###.....',
  ],
  science: [
    '....#####....',
    '.....###.....',
    '.....###.....',
    '.....###.....',
    '....#####....',
    '...##...##...',
    '..##..#..##..',
    '.##.......##.',
    '##..#...#..##',
    '#############',
    '#############',
    '.###########.',
  ],
  earth: [
    '....#####....',
    '..##..####...',
    '.#....#####..',
    '#....######.#',
    '#......###..#',
    '##.........##',
    '###.......###',
    '#####..#...##',
    '#.###...#...#',
    '.#.##......#.',
    '..##.....##..',
    '....#####....',
  ],
  history: [
    '.....###.....',
    '..#########..',
    '#############',
    '.###########.',
    '..#.#.#.#.#..',
    '..#.#.#.#.#..',
    '..#.#.#.#.#..',
    '..#.#.#.#.#..',
    '..#.#.#.#.#..',
    '.###########.',
    '#############',
    '#############',
  ],
  tech: [
    '..#.#.#.#.#..',
    '..#.#.#.#.#..',
    '#############',
    '.#.........#.',
    '##.#######.##',
    '.#.#.....#.#.',
    '##.#.###.#.##',
    '.#.#.....#.#.',
    '##.#######.##',
    '.#.........#.',
    '#############',
    '..#.#.#.#.#..',
  ],
  screen: [
    '.......######',
    '.......##..##',
    '.......######',
    '.......##..##',
    '.......##..##',
    '.......##..##',
    '.......##..##',
    '..#######..##',
    '.########.###',
    '.#######.####',
    '..#####..###.',
    '.........##..',
  ],
  numbers: [
    '...##...##...',
    '...##...##...',
    '#############',
    '#############',
    '...##...##...',
    '...##...##...',
    '..##...##....',
    '#############',
    '#############',
    '..##...##....',
    '..##...##....',
    '..##...##....',
  ],
  [SKULL]: [
    '...#######...',
    '.###########.',
    '#############',
    '#############',
    '##...###...##',
    '##...###...##',
    '##...###...##',
    '######.######',
    '.####...####.',
    '..#########..',
    '..#.#.#.#.#..',
    '..#########..',
  ],
};

function Pixels({ rows, cell = 5, className }) {
  const w = Math.max(...rows.map((r) => r.length)), h = rows.length;
  return (
    <svg className={className} viewBox={`0 0 ${w} ${h}`} width={w * cell} height={h * cell} shapeRendering="crispEdges" aria-hidden="true">
      {rows.flatMap((r, y) => [...r].map((c, x) => (c === '#' ? <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" /> : null)))}
    </svg>
  );
}

/** One symbol, as the reel shows it. */
export function Symbol({ reel, index, size = 'big' }) {
  const s = [THEMES, CLOCKS, PRIZES][reel][index];
  const cell = size === 'big' ? 6 : 3;   // 13 cells wide: 78px on the reel, 39px in the table
  if (s.key === SKULL) return <span className="sym skull-sym"><Pixels rows={ICONS[SKULL]} cell={cell} /></span>;
  if (reel === 0) return <span className="sym"><Pixels rows={ICONS[s.key]} cell={cell} /><i>{s.label}</i></span>;
  if (reel === 1) return <span className="sym num"><b>{s.seconds}</b><i>seconds</i></span>;
  return <span className="sym num"><b>{s.key.replace('x', '×')}</b></span>;
}

const REEL_NAMES = ['Theme', 'Clock', 'Prize'];
const LOOPS = 5;                                       // how many times each strip goes round before it stops

/**
 * `stops`: where each reel ends ([theme, clock, prize] indexes), or null while it is not decided yet.
 * `spinning`: the reels turn. Once `stops` arrives they stop one after the other, then `onStopped` is called.
 * `skull`: 'still', or which clip plays on top ('loading', 'win', 'lose'). `lit`: '', 'win', 'lose' or 'jackpot'.
 */
export default function Machine({ stops, spinning, lit = '', onStopped, compact = false, skull = 'still' }) {
  const [landed, setLanded] = useState([false, false, false]);
  const timers = useRef([]);
  const reels = [THEMES, CLOCKS, PRIZES];

  // a strip: every symbol LOOPS times, then the one it stops on
  const strips = useMemo(() => reels.map((reel, r) => {
    const list = [];
    for (let k = 0; k < LOOPS; k++) reel.forEach((_, i) => list.push(i));
    list.push(stops ? stops[r] : 0);
    return list;
  }), [stops]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    timers.current.forEach(clearTimeout);
    if (!spinning) return;
    setLanded([false, false, false]);
    if (!stops) return;
    // they stop left to right, each one a beat after the last
    [900, 1500, 2200].forEach((ms, r) => timers.current.push(setTimeout(() => setLanded((l) => l.map((v, i) => (i === r ? true : v))), ms)));
    timers.current.push(setTimeout(() => onStopped?.(), 2650));
    return () => timers.current.forEach(clearTimeout);
  }, [spinning, stops]); // eslint-disable-line react-hooks/exhaustive-deps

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
              <span className="label">{REEL_NAMES[r]}</span>
              <div className="glass" aria-label={`${REEL_NAMES[r]}: ${stops && (landed[r] || !spinning) ? labelOf(r, stops[r]) : 'turning'}`}>
                {spinning ? (
                  <div className="strip" style={{ '--n': strips[r].length - 1, '--len': reel.length, '--d': `${0.32 + r * 0.05}s` }}>
                    {strips[r].map((i, k) => <Symbol key={k} reel={r} index={i} />)}
                  </div>
                ) : (
                  <div className="strip still">
                    <Symbol reel={r} index={stops ? stops[r] : r === 0 ? 0 : reel.length - 2} />
                  </div>
                )}
              </div>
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

function labelOf(r, i) {
  const s = [THEMES, CLOCKS, PRIZES][r][i];
  if (r === 0) return s.label;
  if (r === 1) return `${s.seconds} seconds`;
  return s.key === SKULL ? 'skull' : s.key.replace('x', '×');
}
