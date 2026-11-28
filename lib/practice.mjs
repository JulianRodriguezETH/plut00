// A duel against a bot, played entirely in the browser.
// It speaks the same events as the match server (see server/index.mjs), so the screens do not care which one they face:
//
//   you send   join { stake }            answer <index>            cancel
//   you get    waiting                   found { opponent, pot, introMs }
//              question { question, seconds }                      countdown <seconds>
//              wrong { lockMs }          rival-wrong
//              win { payout, answer }    lose { answer }           draw { answer }     refunded
//
// `found` comes first and the question follows `introMs` later, so both sides read it at the same moment.

import { drawQuestion, publicQuestion, settle, ROUND_SECONDS, LOCK_MS, INTRO_MS } from './rules.mjs';

// The opponents: figures of Pluto's underworld. `speed` is the range of seconds before each attempt,
// `aim` the chance that an attempt is right.
export const RIVALS = [
  { name: 'Charon', speed: [5.0, 9.5], aim: 0.9 },      // slow and sure
  { name: 'Cerberus', speed: [1.8, 4.2], aim: 0.45 },   // bites first, thinks later
  { name: 'Lethe', speed: [3.5, 7.5], aim: 0.6 },       // forgets half of what it knew
  { name: 'Nyx', speed: [2.8, 6.0], aim: 0.72 },
  { name: 'Thanatos', speed: [4.0, 7.0], aim: 0.8 },
];

export function createPracticeMatch({ rng = Math.random, timers = globalThis, recent = [] } = {}) {
  const listeners = new Map();
  let pending = [];           // timeouts and intervals to clear when the duel ends
  let round = null;           // { question, stake, lockedUntil, over }

  const emit = (event, payload) => (listeners.get(event) || []).forEach((fn) => fn(payload));
  const later = (fn, ms) => { const id = timers.setTimeout(fn, ms); pending.push(() => timers.clearTimeout(id)); };
  const clearAll = () => { pending.forEach((stop) => stop()); pending = []; };
  const between = ([lo, hi]) => lo + rng() * (hi - lo);

  function finish(event, payload) {
    if (!round || round.over) return;
    round.over = true;
    clearAll();
    emit(event, { ...payload, answer: round.question.answer });
  }

  function start(stake) {
    const rival = RIVALS[Math.floor(rng() * RIVALS.length)];
    const question = drawQuestion(rng, recent);
    const { pot, payout } = settle(stake);
    round = { question, stake, lockedUntil: 0, over: false, open: false, payout };
    emit('found', { opponent: { name: rival.name, bot: true }, pot, introMs: INTRO_MS });
    later(() => ask(rival), INTRO_MS);
  }

  function ask(rival) {
    round.open = true;
    emit('question', { question: publicQuestion(round.question), seconds: ROUND_SECONDS });

    // the clock
    let left = ROUND_SECONDS;
    const tick = timers.setInterval(() => {
      left -= 1;
      emit('countdown', left);
      if (left <= 0) finish('draw', {});
    }, 1000);
    pending.push(() => timers.clearInterval(tick));

    // the bot: tries, and if it misses it is locked like anyone else and tries again
    let at = between(rival.speed) * 1000;
    while (at < ROUND_SECONDS * 1000) {
      const right = rng() < rival.aim;
      later(() => (right ? finish('lose', {}) : emit('rival-wrong')), at);
      if (right) break;
      at += LOCK_MS + between([0.8, 2.4]) * 1000;
    }
  }

  return {
    on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); },
    off(event) { listeners.delete(event); },
    send(event, payload) {
      if (event === 'join') {
        clearAll();
        round = null;
        emit('waiting');
        later(() => start(payload.stake), 1400 + rng() * 2200);      // "looking for an opponent"
      } else if (event === 'cancel') {
        if (round) return;                                           // too late: the duel is on
        clearAll();
        emit('refunded');
      } else if (event === 'answer') {
        if (!round || round.over || !round.open) return;
        const now = timers.Date ? timers.Date.now() : Date.now();
        if (now < round.lockedUntil) return;
        if (payload === round.question.answer) finish('win', { payout: round.payout });
        else { round.lockedUntil = now + LOCK_MS; emit('wrong', { lockMs: LOCK_MS }); }
      }
    },
    close() { clearAll(); listeners.clear(); round = null; },
  };
}
