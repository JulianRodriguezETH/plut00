// The play-money purse: balance, record and the last duels, kept in this browser only.
// Nothing here is real SOL. Storage can be missing, blocked, full or edited by hand, so every read is checked
// and repaired, and every access is guarded: a broken purse must never break the game.

import { START_BALANCE, STAKES, settle } from './rules.mjs';

const KEY = 'plut00.purse.v1';
const MAX_BALANCE = 1_000_000_000;
const OUTCOMES = ['win', 'lose', 'draw'];

export const fresh = () => ({ balance: START_BALANCE, held: 0, wins: 0, losses: 0, draws: 0, duels: [], seen: [], name: '' });

const count = (n, max = 1_000_000) => (Number.isFinite(n) ? Math.min(max, Math.max(0, Math.round(n))) : 0);
export const cleanName = (name) => (typeof name === 'string' ? name : '').replace(/[^\w .-]/g, '').slice(0, 16);

/**
 * Turns whatever was in storage into a purse the game can use.
 * `settleHeld`: a stake still on the table means the tab was closed or crashed mid-duel, so it goes back.
 * Pass false when another tab of this browser is in a duel right now and the stake is really out.
 */
export function repair(saved, { settleHeld = true } = {}) {
  if (!saved || typeof saved !== 'object' || !Number.isFinite(saved.balance)) return fresh();
  const purse = {
    balance: count(saved.balance, MAX_BALANCE),
    held: STAKES.includes(saved.held) ? saved.held : 0,
    wins: count(saved.wins), losses: count(saved.losses), draws: count(saved.draws),
    duels: (Array.isArray(saved.duels) ? saved.duels : [])
      .filter((d) => d && OUTCOMES.includes(d.outcome) && Number.isFinite(d.change) && Number.isFinite(d.at))
      .slice(0, 6)
      .map((d) => ({ outcome: d.outcome, change: Math.round(d.change), opponent: cleanName(d.opponent) || 'Rival', at: d.at })),
    seen: (Array.isArray(saved.seen) ? saved.seen : []).filter((id) => typeof id === 'string' && id.length < 40).slice(0, 30),
    name: cleanName(saved.name),
  };
  if (purse.held && settleHeld) { purse.balance += purse.held; purse.held = 0; }
  return purse;
}

export function loadPurse(options) {
  try { return repair(JSON.parse(globalThis.localStorage?.getItem(KEY) || 'null'), options); } catch { return fresh(); }
}

export function savePurse(purse) {
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(purse)); } catch { /* play on without saving */ }
  return purse;
}

/** Calls `onChange` with the repaired purse when another tab of this browser saves one. Returns a function that stops it. */
export function watchPurse(onChange) {
  const listen = (event) => {
    if (event.key !== KEY || !event.newValue) return;
    try { onChange(repair(JSON.parse(event.newValue), { settleHeld: false })); } catch { /* ignore a purse we cannot read */ }
  };
  globalThis.addEventListener?.('storage', listen);
  return () => globalThis.removeEventListener?.('storage', listen);
}

/** Applies a finished duel. `outcome` is 'win' | 'lose' | 'draw'. The stake left the purse when the search began. */
export function applyResult(purse, { outcome, stake, opponent, questionId }) {
  const { payout, net } = settle(stake);
  const change = outcome === 'win' ? net : outcome === 'lose' ? -stake : 0;
  const back = outcome === 'win' ? payout : outcome === 'draw' ? stake : 0;
  return {
    ...purse,
    balance: purse.balance + back,
    held: 0,
    wins: purse.wins + (outcome === 'win' ? 1 : 0),
    losses: purse.losses + (outcome === 'lose' ? 1 : 0),
    draws: purse.draws + (outcome === 'draw' ? 1 : 0),
    duels: [{ outcome, change, opponent, at: Date.now() }, ...purse.duels].slice(0, 6),
    // do not repeat recent questions
    seen: questionId == null ? purse.seen : [questionId, ...purse.seen.filter((id) => id !== questionId)].slice(0, 30),
  };
}

/** Puts the stake on the table. A purse with a stake already out, or too little in it, is returned untouched. */
export const hold = (purse, stake) => (purse.held || purse.balance < stake ? purse : { ...purse, balance: purse.balance - stake, held: stake });
export const refund = (purse) => ({ ...purse, balance: purse.balance + purse.held, held: 0 });
export const refill = (purse) => ({ ...purse, balance: START_BALANCE, held: 0 });

/**
 * One duel per browser: the tab that is duelling holds a lock, and it is let go by itself if that tab closes or crashes.
 * Resolves to a function that releases the lock, or to null when another tab has it.
 */
export function takeDuelLock() {
  const locks = globalThis.navigator?.locks;
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    locks.request('plut00.duel', { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(null); return undefined; }
      return new Promise((release) => resolve(release));
    }).catch(() => resolve(() => {}));
  });
}
