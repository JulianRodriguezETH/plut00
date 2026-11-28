// A duel against another person, through the match server (server/index.mjs).
// Same shape as the practice match: on / off / send / close.
//
// What arrives from the network is checked before the screens see it: a server that is down, wrong or hostile
// can end the duel, but it cannot put a broken value on the page.

import { STAKES, ROUND_SECONDS, LOCK_MS, INTRO_MS, settle } from './rules.mjs';

export const MATCH_SERVER = process.env.NEXT_PUBLIC_MATCH_SERVER || '';

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const within = (value, lo, hi, otherwise) => (Number.isFinite(value) && value >= lo && value <= hi ? value : otherwise);
const index = (value) => (Number.isInteger(value) && value >= 0 && value < 4 ? value : null);

/** Returns the checked payload of an incoming event, or `undefined` when it must be dropped. */
export function checkEvent(event, payload, stake) {
  const p = payload && typeof payload === 'object' ? payload : {};
  switch (event) {
    case 'waiting': case 'refunded': case 'rival-wrong':
      return null;
    case 'found':
      return {
        opponent: { name: text(p.opponent?.name, 16).replace(/[^\w .-]/g, '') || 'Rival', bot: false },
        pot: settle(STAKES.includes(stake) ? stake : STAKES[0]).pot,      // the pot follows from the stake; it is not taken on trust
        introMs: within(p.introMs, 0, 10000, INTRO_MS),
      };
    case 'question': {
      const q = p.question;
      const options = Array.isArray(q?.options) ? q.options.map((o) => text(o, 80)) : [];
      if (!text(q?.id, 40) || !text(q?.question, 240) || options.length !== 4 || options.some((o) => !o)) return undefined;
      return { question: { id: text(q.id, 40), question: text(q.question, 240), options }, seconds: within(p.seconds, 1, 120, ROUND_SECONDS) };
    }
    case 'countdown':
      return Number.isFinite(payload) ? Math.max(0, Math.min(120, Math.round(payload))) : undefined;
    case 'wrong':
      return { lockMs: within(p.lockMs, 0, 30000, LOCK_MS) };
    case 'win': case 'lose': case 'draw':
      return { answer: index(p.answer) };
    default:
      return undefined;
  }
}

export async function createLiveMatch({ name }) {
  const { io } = await import('socket.io-client');           // loaded only when someone plays live
  const socket = io(MATCH_SERVER, { transports: ['websocket'], reconnection: false, timeout: 6000 });
  let stake = 0;
  return {
    on(event, fn) {
      if (event === 'offline') return socket.on('connect_error', () => fn());
      socket.on(event, (payload) => {
        const checked = checkEvent(event, payload, stake);
        if (checked !== undefined) fn(checked ?? undefined);
      });
    },
    off: (event) => socket.off(event),
    send(event, payload) {
      if (event === 'join') { stake = payload.stake; socket.emit('join', { stake, name }); }
      else socket.emit(event, payload);
    },
    close: () => socket.close(),
    onDrop: (fn) => socket.on('disconnect', (reason) => reason !== 'io client disconnect' && fn()),
  };
}
