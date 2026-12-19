// The lucky question: a slot machine whose three reels build a question instead of a line of fruit.
//
//   THEME  which part of the question bank the question comes from (a skull: any theme)
//   CLOCK  how many seconds there are to answer it (a skull: 3 seconds)
//   PRIZE  what a right answer multiplies the stake by (a skull: the skull eats the stake, no question)
//
// Three skulls is the jackpot: paid at once, no question. Everything else asks one question; a right answer in time
// pays stake × prize, a wrong or late one loses the stake.
//
// The reels come from 32 bytes of chance that neither side can choose alone: sha256(server seed, player seed, spin
// address). The referee commits sha256(server seed) on chain before the player picks a seed, and the program checks
// the seed against it and reads the reels itself. These tables must match the program's (chain/.../lib.rs) exactly.

import { QUESTIONS } from './questions.mjs';

export const SLOT_STAKES = [10, 25, 50];           // 0.01, 0.025 and 0.05 SOL (thousandths, like the duel stakes)
export const JACKPOT_X = 50;                       // three skulls
export const ANSWER_GRACE_SECS = 3;                // the program takes an answer this long after the clock runs out
export const SKULL = 'skull';

// Each reel reads one byte: a symbol covers as many of the 256 values as its weight.
export const THEMES = [
  { key: 'space', label: 'Space', prefix: 's', weight: 34 },
  { key: 'science', label: 'Science', prefix: 'c', weight: 34 },
  { key: 'earth', label: 'Earth', prefix: 'g', weight: 34 },
  { key: 'history', label: 'History', prefix: 'h', weight: 34 },
  { key: 'tech', label: 'Tech', prefix: 't', weight: 34 },
  { key: 'screen', label: 'Music & film', prefix: 'm', weight: 34 },
  { key: 'numbers', label: 'Numbers', prefix: 'n', weight: 34 },
  { key: SKULL, label: 'Any theme', prefix: '', weight: 18 },
];
export const CLOCKS = [
  { key: '10', seconds: 10, weight: 70 },
  { key: '8', seconds: 8, weight: 66 },
  { key: '6', seconds: 6, weight: 56 },
  { key: '4', seconds: 4, weight: 44 },
  { key: SKULL, seconds: 3, weight: 20 },
];
export const PRIZES = [                            // basis points: 11000 = × 1.1
  { key: 'x1.1', bps: 11_000, weight: 64 },
  { key: 'x1.3', bps: 13_000, weight: 60 },
  { key: 'x1.6', bps: 16_000, weight: 44 },
  { key: 'x2.5', bps: 25_000, weight: 26 },
  { key: 'x4', bps: 40_000, weight: 14 },
  { key: 'x6', bps: 60_000, weight: 8 },
  { key: SKULL, bps: 0, weight: 40 },
];
export const REELS = [THEMES, CLOCKS, PRIZES];
for (const reel of REELS) if (reel.reduce((n, s) => n + s.weight, 0) !== 256) throw new Error('a reel must cover all 256 values');

/** The symbol a byte lands on. */
export function symbolOf(reel, byte) {
  let edge = 0;
  for (let i = 0; i < reel.length; i++) {
    edge += reel[i].weight;
    if (byte < edge) return i;
  }
  return reel.length - 1;
}

async function sha256(...parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', all));
}

/** sha256 of the server seed: what the referee commits before the spin. */
export const commitmentOf = (serverSeed) => sha256(serverSeed);

/** The 32 bytes of chance of a spin: sha256(server seed, player seed, spin address bytes). */
export const chanceOf = (serverSeed, playerSeed, spinBytes) => sha256(serverSeed, playerSeed, spinBytes);

/**
 * Where the reels stop, and what that means. `chance` is the 32 bytes above.
 * Returns { reels: [theme, clock, prize] (indexes), theme, clock, prize, kind: 'jackpot' | 'eaten' | 'question', x }.
 */
export function readReels(chance) {
  const reels = [symbolOf(THEMES, chance[0]), symbolOf(CLOCKS, chance[1]), symbolOf(PRIZES, chance[2])];
  const theme = THEMES[reels[0]], clock = CLOCKS[reels[1]], prize = PRIZES[reels[2]];
  const skulls = [theme, clock, prize].every((s) => s.key === SKULL);
  const kind = skulls ? 'jackpot' : prize.key === SKULL ? 'eaten' : 'question';
  return { reels, theme, clock, prize, kind, x: kind === 'jackpot' ? JACKPOT_X : kind === 'eaten' ? 0 : prize.bps / 10_000 };
}

/** The questions a theme draws from (a skull: all of them). */
export function poolOf(theme) {
  return theme.key === SKULL ? QUESTIONS : QUESTIONS.filter((q) => q.id.replace(/\d+$/, '') === theme.prefix);
}

/**
 * The question the reels pick, the same for the referee and for anyone who checks it later: bytes 3 to 6 of the
 * chance choose it in its theme, bytes 7 and on shuffle its options. Returns { id, question, options, answer }.
 */
export function questionOf(chance, theme) {
  const pool = poolOf(theme);
  const n = (chance[3] | (chance[4] << 8) | (chance[5] << 16) | (chance[6] << 24)) >>> 0;
  const picked = pool[n % pool.length];
  const order = picked.o.map((_, i) => i);
  for (let i = order.length - 1, k = 7; i > 0; i--, k++) {
    const j = chance[k] % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return { id: picked.id, question: picked.q, options: order.map((i) => picked.o[i]), answer: order.indexOf(picked.a) };
}

/** What a spin pays back in total (the stake included), in thousandths: `right` only matters for a question. */
export function payoutOf(stake, outcome, right) {
  if (outcome.kind === 'jackpot') return stake * JACKPOT_X;
  if (outcome.kind === 'eaten' || !right) return 0;
  return Math.floor((stake * outcome.prize.bps) / 10_000);
}

/**
 * The share of what is staked that comes back on average, for a player who answers right with probability
 * `accuracy(clock seconds)`. 1 = break even. Used by the tests, to keep the tables honest.
 */
export function expectedReturn(accuracy = () => 0.62) {
  let total = 0;
  for (const t of THEMES) for (const c of CLOCKS) for (const p of PRIZES) {
    const chance = (t.weight * c.weight * p.weight) / 256 ** 3;
    const out = readReels(Uint8Array.from([firstByte(THEMES, t), firstByte(CLOCKS, c), firstByte(PRIZES, p)]));
    if (out.kind === 'jackpot') total += chance * JACKPOT_X;
    else if (out.kind === 'question') total += chance * accuracy(c.seconds) * (p.bps / 10_000);
  }
  return total;
}
function firstByte(reel, symbol) {
  let edge = 0;
  for (const s of reel) { if (s === symbol) return edge; edge += s.weight; }
  return 0;
}

/** How likely each kind of spin is. */
export const odds = (() => {
  const skull = (reel) => reel.find((s) => s.key === SKULL).weight / 256;
  const jackpot = skull(THEMES) * skull(CLOCKS) * skull(PRIZES);
  const eaten = skull(PRIZES) - jackpot;
  return { jackpot, eaten, question: 1 - skull(PRIZES) };
})();

export const randomSeed = () => globalThis.crypto.getRandomValues(new Uint8Array(32));
