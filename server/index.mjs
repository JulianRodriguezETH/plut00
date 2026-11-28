// Plut00 match server: pairs two players who chose the same stake and referees one question.
// It holds no money: Plut00 is played with play money. Run it with `npm run server` and point the site at it with
// NEXT_PUBLIC_MATCH_SERVER=http://localhost:4000 (see README).
//
// Events are the same ones the practice engine speaks (lib/practice.mjs).
//
// The server is the referee, so it trusts nothing a browser says:
//   - the right answer never leaves the server until the duel is over;
//   - the clock, the five-second lock and who answered first are decided here;
//   - every message is checked for shape before it is used, and a handler that throws cannot take the process down;
//   - each connection has a message budget, each address a connection budget, and only the allowed sites may connect.

import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { drawQuestion, publicQuestion, settle, STAKES, ROUND_SECONDS, LOCK_MS, INTRO_MS } from '../lib/rules.mjs';

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export const cleanName = (name) => (typeof name === 'string' ? name : '').replace(/[^\w .-]/g, '').trim().slice(0, 16) || 'Shade';

export function startServer({
  port = Number(process.env.PORT) || 4000,
  // Comma-separated sites that may connect, for example "https://plut00.example.com". Unset: this machine only.
  origins = (process.env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  trustProxy = process.env.TRUST_PROXY === '1',     // read the visitor's address from X-Forwarded-For (only behind your own proxy)
  maxPerAddress = 6,
  maxConnections = 2000,
  budget = { messages: 24, perMs: 6000 },           // more than this from one connection and it is dropped
  introMs = INTRO_MS,
  roundSeconds = ROUND_SECONDS,
  lockMs = LOCK_MS,
  log = () => {},
} = {}) {
  const allowed = (origin) => (origins.length ? origins.includes(origin) : LOCAL.test(origin || ''));

  const http = createServer((req, res) => {
    const health = req.method === 'GET' && req.url === '/health';
    res.writeHead(health ? 200 : 404, {
      'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
    });
    res.end(health ? 'ok\n' : 'Plut00 match server\n');
  });

  const io = new Server(http, {
    transports: ['websocket'],
    allowUpgrades: false,
    serveClient: false,
    maxHttpBufferSize: 1024,                         // nothing a player sends is longer than a name
    pingInterval: 10000,
    pingTimeout: 8000,
    connectTimeout: 8000,
    cors: { origin: (origin, done) => done(null, allowed(origin)) },
    allowRequest: (req, done) => done(null, allowed(req.headers.origin)),
  });

  const waiting = new Map();                         // stake -> socket waiting for a rival
  const perAddress = new Map();                      // address -> open connections

  const addressOf = (socket) => {
    const forwarded = trustProxy && String(socket.handshake.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || socket.handshake.address || 'unknown';
  };

  function leaveQueue(socket) {
    for (const [stake, other] of waiting) if (other === socket) waiting.delete(stake);
  }

  function startDuel(a, b, stake) {
    const question = drawQuestion();
    const { pot, payout } = settle(stake);
    const duel = { players: [a, b], question, payout, over: false, open: false, left: roundSeconds, timer: null, intro: null };
    for (const [me, rival] of [[a, b], [b, a]]) {
      me.data.duel = duel;
      me.data.lockedUntil = 0;
      me.data.tried = new Set();
      me.emit('found', { opponent: { name: rival.data.name, bot: false }, pot, introMs });
    }
    // the question goes to both at once, after the introduction
    duel.intro = setTimeout(() => {
      duel.open = true;
      duel.players.forEach((p) => p.emit('question', { question: publicQuestion(question), seconds: roundSeconds }));
      duel.timer = setInterval(() => {
        duel.left -= 1;
        duel.players.forEach((p) => p.emit('countdown', duel.left));
        if (duel.left <= 0) endDuel(duel, null);
      }, 1000);
    }, introMs);
  }

  function endDuel(duel, winner) {
    if (duel.over) return;
    duel.over = true;
    clearTimeout(duel.intro);
    clearInterval(duel.timer);
    for (const p of duel.players) {
      p.data.duel = null;
      if (!winner) p.emit('draw', { answer: duel.question.answer });
      else if (p === winner) p.emit('win', { payout: duel.payout, answer: duel.question.answer });
      else p.emit('lose', { answer: duel.question.answer });
    }
  }

  const handlers = {
    join(socket, payload) {
      const stake = payload && typeof payload === 'object' ? payload.stake : undefined;
      if (!STAKES.includes(stake) || socket.data.duel) return;
      leaveQueue(socket);
      socket.data.name = cleanName(payload.name);
      const rival = waiting.get(stake);
      if (rival && rival.connected && rival !== socket) {
        waiting.delete(stake);
        startDuel(rival, socket, stake);
      } else {
        waiting.set(stake, socket);
        socket.emit('waiting');
      }
    },

    cancel(socket) {
      if (socket.data.duel) return;                  // too late: the duel is on
      leaveQueue(socket);
      socket.emit('refunded');
    },

    answer(socket, index) {
      const duel = socket.data.duel;
      if (!duel || duel.over || !duel.open) return;
      if (!Number.isInteger(index) || index < 0 || index >= duel.question.options.length) return;
      if (Date.now() < socket.data.lockedUntil || socket.data.tried.has(index)) return;
      socket.data.tried.add(index);
      if (index === duel.question.answer) return endDuel(duel, socket);
      socket.data.lockedUntil = Date.now() + lockMs;
      socket.emit('wrong', { lockMs });
      duel.players.find((p) => p !== socket)?.emit('rival-wrong');
    },
  };

  io.on('connection', (socket) => {
    const address = addressOf(socket);
    const open = (perAddress.get(address) || 0) + 1;
    if (open > maxPerAddress || io.engine.clientsCount > maxConnections) return socket.disconnect(true);
    perAddress.set(address, open);

    let spent = 0, windowStart = Date.now();
    const withinBudget = () => {
      const now = Date.now();
      if (now - windowStart > budget.perMs) { windowStart = now; spent = 0; }
      return ++spent <= budget.messages;
    };

    for (const [event, handle] of Object.entries(handlers)) {
      socket.on(event, (payload) => {
        if (!withinBudget()) return socket.disconnect(true);
        try { handle(socket, payload); } catch (error) { log('handler failed', event, error); }
      });
    }

    socket.on('disconnect', () => {
      const left = (perAddress.get(address) || 1) - 1;
      if (left > 0) perAddress.set(address, left); else perAddress.delete(address);
      leaveQueue(socket);
      const duel = socket.data.duel;
      if (duel && !duel.over) endDuel(duel, duel.players.find((p) => p !== socket));     // leaving forfeits
    });
  });

  return new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, () => resolve({
      io, http, port: http.address().port,
      close: () => new Promise((done) => { io.close(() => done()); }),
    }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer({ log: console.error }).then((server) => {
    console.log(`Plut00 match server on :${server.port}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close().then(() => process.exit(0)));
  }).catch((error) => { console.error(error.message); process.exit(1); });
}
