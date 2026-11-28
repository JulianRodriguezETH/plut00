// The rules of a duel, shared by the practice engine (in the browser) and the match server.
// Money is counted in thousandths of a SOL (whole numbers) so the sums are exact.

import { QUESTIONS } from './questions.mjs';

export const STAKES = [50, 100, 250];        // 0.05, 0.1 and 0.25 SOL
export const ROUND_SECONDS = 12;             // time to answer
export const LOCK_MS = 5000;                 // a wrong answer locks your buttons this long
export const INTRO_MS = 2400;                // both sides see who they face before the question appears
export const FEE_PERCENT = 5;                // the house keeps this share of the pot
export const START_BALANCE = 1000;           // 1 play SOL

/** What each side gets: the winner takes the pot minus the fee. */
export function settle(stake) {
  const pot = stake * 2;
  const fee = Math.round((pot * FEE_PERCENT) / 100);
  return { pot, fee, payout: pot - fee, net: pot - fee - stake };
}

export function formatSol(thousandths, { sign = false } = {}) {
  const n = thousandths / 1000;
  const text = Math.abs(n).toFixed(3);
  if (!sign) return (n < 0 ? '-' : '') + text;
  return (n < 0 ? '-' : '+') + text;
}

function shuffle(list, rng) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Draws a question and shuffles its options.
 * Returns { id, question, options, answer }: `answer` is the index of the right option after the shuffle.
 * Callers that talk to a player send everything except `answer`.
 */
export function drawQuestion(rng = Math.random, avoid = []) {
  const pool = QUESTIONS.filter((q) => !avoid.includes(q.id));
  const from = pool.length ? pool : QUESTIONS;
  const picked = from[Math.floor(rng() * from.length)];
  const order = shuffle(picked.o.map((_, i) => i), rng);
  return {
    id: picked.id,
    question: picked.q,
    options: order.map((i) => picked.o[i]),
    answer: order.indexOf(picked.a),
  };
}

export function publicQuestion({ id, question, options }) {
  return { id, question, options };
}
