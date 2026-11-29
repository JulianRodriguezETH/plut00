// Plut00 referee: pairs two wallets that chose the same stake, asks one question, and has the escrow program on
// Solana pay the winner. It never holds the players' money: both stakes sit in the duel's own account on chain,
// and all this server can do is name the winner, call a tie, or return an untouched stake.
//
// The flow, as the browser sees it (lib/chain-match.mjs speaks the other side):
//   join {stake, wallet, name}   -> create {duelId, stakeLamports}      first in line: put your stake in a new duel
//   created                      -> waiting                            once the deposit is seen on chain
//   join ... (second player)     -> sign-join {transaction}            the join transaction, already signed by the referee
//   joined                       -> found / question / countdown ...   once both deposits are seen on chain
//   answer <index>               -> wrong / rival-wrong / win / lose / draw {signature, reveal}
//   cancel                       -> refunded {signature}
//
// Nothing a browser says is taken on trust: every deposit is read back from the chain before it counts, the right
// answer never leaves the server until the duel is over, and the clock and the lock are kept here.
// The question and its right answer are drawn before player B joins and sealed into the duel on chain (see
// makeReveal in lib/escrow.mjs): to pay a winner, the server has to show them, and the program checks.
// Every minute the server also looks for duels left behind (a tab closed mid-deposit, a restart) and returns
// their stakes. If the server disappears for good, anyone can call the program's `expire` to get stakes back.
//
// Settings (environment):
//   REFEREE_SECRET_KEY   the referee keypair, as the JSON array solana-keygen writes. Keep it secret.
//   SOLANA_RPC           default https://api.devnet.solana.com
//   ALLOWED_ORIGIN       sites that may connect, comma-separated (default: this machine only)
//   PORT                 default 4000

import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { address, createKeyPairSignerFromBytes, createSolanaRpc, getBase64EncodedWireTransaction, getTransactionEncoder, partiallySignTransaction, signTransaction } from '@solana/kit';
import { drawQuestion, publicQuestion, STAKES, ROUND_SECONDS, LOCK_MS, INTRO_MS } from '../lib/rules.mjs';
import * as E from '../lib/escrow.mjs';
import pkg from '../package.json' with { type: 'json' };

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const DUEL_SIZE = BigInt(E.DUEL_SIZE);
const LAMPORTS_PER_THOUSANDTH = 1_000_000n;              // stakes travel as thousandths of a SOL, like the play money

const asWallet = (w) => { try { return typeof w === 'string' && w.length <= 44 ? address(w) : null; } catch { return null; } };
const toBase64 = (bytes) => Buffer.from(bytes).toString('base64');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startServer({
  port = Number(process.env.PORT) || 4000,
  origins = (process.env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  rpcUrl = process.env.SOLANA_RPC || 'https://api.devnet.solana.com',
  refereeSecret = process.env.REFEREE_SECRET_KEY,
  programId = E.PROGRAM_ID,
  trustProxy = process.env.TRUST_PROXY === '1',
  maxPerAddress = 6,
  maxConnections = 2000,
  budget = { messages: 24, perMs: 6000 },
  introMs = INTRO_MS,
  roundSeconds = ROUND_SECONDS,
  lockMs = LOCK_MS,
  createWithinMs = 120_000,        // time a first player has to put their stake in
  joinWithinMs = 90_000,           // time a second player has to sign the join
  verifyForMs = 25_000,            // how long to keep looking for a deposit on chain
  sweepEveryMs = 60_000,
  abandonedAfterSecs = 180,        // an open duel nobody is waiting on is returned after this
  log = () => {},
} = {}) {
  if (!refereeSecret) throw new Error('REFEREE_SECRET_KEY is not set');
  const referee = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(refereeSecret)));
  const rpc = createSolanaRpc(rpcUrl);
  const config = await E.fetchConfig(rpc, programId);
  if (!config) throw new Error(`The escrow program ${programId} has no config on ${rpcUrl}`);
  if (config.referee !== referee.address) throw new Error('REFEREE_SECRET_KEY is not the referee the program expects');

  const allowed = (origin) => (origins.length ? origins.includes(origin) : LOCAL.test(origin || ''));
  const http = createServer((req, res) => {
    const health = req.method === 'GET' && req.url === '/health';
    res.writeHead(health ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    res.end(health ? `ok ${pkg.version}\n` : 'Plut00 referee\n');
  });
  const io = new Server(http, {
    transports: ['websocket'], allowUpgrades: false, serveClient: false, maxHttpBufferSize: 1024,
    pingInterval: 10000, pingTimeout: 8000, connectTimeout: 8000,
    cors: { origin: (origin, done) => done(null, allowed(origin)) },
    allowRequest: (req, done) => done(null, allowed(req.headers.origin)),
  });

  // ---------- state ----------
  //
  // A ticket is one player's place in the game: { socket, wallet, stake, phase, duel, duelId, timer }.
  // phase: 'creating' (told to deposit) -> 'waiting' (deposit seen) ; 'pending' (second in line) -> 'joining'
  //        (signing the join) ; both -> 'playing'.
  const tickets = new Map();             // wallet -> ticket
  const hosts = new Map();               // stake -> the ticket whose duel others join ('creating' or 'waiting')
  const lines = new Map();               // stake -> tickets waiting for that host
  const busy = new Set();                // duel addresses this server is handling right now
  const owed = new Map();                // duel address -> { verdict (0, 1, 2), reveal } whose payout has not gone through yet
  const perAddress = new Map();

  const line = (stake) => lines.get(stake) || (lines.set(stake, []), lines.get(stake));

  async function send(instruction) {
    const tx = await E.buildTransaction(rpc, { feePayer: referee.address, instructions: [instruction] });
    return E.sendAndConfirm(rpc, await signTransaction([referee.keyPair], tx));
  }

  /** Looks for the duel on chain until `check` holds, for up to verifyForMs. */
  async function seen(duelAddress, check) {
    const until = Date.now() + verifyForMs;
    while (Date.now() < until) {
      const d = await E.fetchDuel(rpc, duelAddress, programId).catch(() => null);
      if (d && check(d)) return d;
      await wait(1000);
    }
    return null;
  }

  function drop(ticket) {
    clearTimeout(ticket.timer);
    if (tickets.get(ticket.wallet) === ticket) tickets.delete(ticket.wallet);
    if (ticket.socket.data.ticket === ticket) ticket.socket.data.ticket = null;
    const l = lines.get(ticket.stake);
    if (l) lines.set(ticket.stake, l.filter((t) => t !== ticket));
    if (hosts.get(ticket.stake) === ticket) {
      hosts.delete(ticket.stake);
      promote(ticket.stake);
    }
  }

  /** The host left: the next in line becomes the host and is asked to deposit. */
  function promote(stake) {
    const next = line(stake).shift();
    if (next) host(next);
  }

  function host(ticket) {
    ticket.phase = 'creating';
    ticket.duelId = E.newDuelId();
    hosts.set(ticket.stake, ticket);
    E.duelAddress(ticket.wallet, ticket.duelId, programId).then((duel) => {
      ticket.duel = duel;
      ticket.socket.emit('create', { duelId: ticket.duelId.toString(), stakeLamports: (BigInt(ticket.stake) * LAMPORTS_PER_THOUSANDTH).toString(), programId });
      ticket.timer = setTimeout(() => { ticket.socket.emit('failed', { reason: 'Your stake did not arrive in time.' }); drop(ticket); }, createWithinMs);
    });
  }

  /** The host's deposit is in: offer the duel to the first in line. */
  async function offer(stake) {
    const h = hosts.get(stake);
    if (!h || h.phase !== 'waiting' || h.joiner) return;
    const joiner = line(stake).shift();
    if (!joiner) return;
    joiner.phase = 'joining';
    joiner.duel = h.duel;
    h.joiner = joiner;
    try {
      // the question is chosen now and sealed into the duel by the join itself
      h.question = drawQuestion();
      h.reveal = E.makeReveal(h.question);
      h.seal = await E.sealOf(h.duel, h.reveal);
      const tx = await E.buildTransaction(rpc, { feePayer: joiner.wallet, instructions: [await E.joinDuelIx({ playerB: joiner.wallet, referee, duel: h.duel, seal: h.seal, programId })] });
      const half = await partiallySignTransaction([referee.keyPair], tx);
      joiner.socket.emit('sign-join', { transaction: toBase64(getTransactionEncoder().encode(half)), duel: h.duel });
      joiner.timer = setTimeout(() => {
        joiner.socket.emit('failed', { reason: 'The join was not signed in time.' });
        h.joiner = null;
        drop(joiner);
        offer(stake);
      }, joinWithinMs);
    } catch (error) {
      log('offer failed', error);
      h.joiner = null;
      joiner.socket.emit('failed', { reason: 'Could not prepare the duel. Try again.' });
      drop(joiner);
    }
  }

  // ---------- the duel itself ----------

  function startDuel(a, b, onChain) {
    const { question, reveal } = a;
    const stake = BigInt(a.stake) * LAMPORTS_PER_THOUSANDTH;
    const { pot, payout } = E.payoutOf(stake, onChain.feeBps);                // the fee the duel was opened with
    const duel = { a, b, address: a.duel, question, reveal, payout, over: false, open: false, left: roundSeconds };
    busy.add(duel.address);
    for (const [me, rival] of [[a, b], [b, a]]) {
      clearTimeout(me.timer);
      me.phase = 'playing';
      me.match = duel;
      me.lockedUntil = 0;
      me.tried = new Set();
      me.socket.emit('found', { opponent: { name: rival.name, bot: false }, pot: Number(pot / LAMPORTS_PER_THOUSANDTH), introMs, duel: duel.address });
    }
    hosts.delete(a.stake);
    duel.intro = setTimeout(() => {
      duel.open = true;
      for (const p of [a, b]) p.socket.emit('question', { question: publicQuestion(question), seconds: roundSeconds });
      duel.timer = setInterval(() => {
        duel.left -= 1;
        for (const p of [a, b]) p.socket.emit('countdown', duel.left);
        if (duel.left <= 0) endDuel(duel, null);
      }, 1000);
    }, introMs);
    promote(a.stake);                  // anyone else in line gets a new host
  }

  async function endDuel(duel, winner) {
    if (duel.over) return;
    duel.over = true;
    clearTimeout(duel.intro);
    clearInterval(duel.timer);
    const verdict = winner === duel.a ? E.WINNER.A : winner === duel.b ? E.WINNER.B : E.WINNER.NONE;
    owed.set(duel.address, { verdict, reveal: duel.reveal });
    const answer = duel.question.answer;
    for (const p of [duel.a, duel.b]) {
      p.socket.emit('settling', { answer, outcome: verdict === E.WINNER.NONE ? 'draw' : p === winner ? 'win' : 'lose' });
    }
    let signature = null;
    for (let attempt = 0; attempt < 3 && !signature; attempt++) {
      signature = await send(await E.settleIx({ referee, duel: duel.address, playerA: duel.a.wallet, playerB: duel.b.wallet, treasury: config.treasury, winner: verdict, reveal: duel.reveal, programId }))
        .catch((error) => { log('settle failed', duel.address, error.message); return null; });
    }
    if (signature) owed.delete(duel.address);              // otherwise the sweep keeps trying with the same verdict
    busy.delete(duel.address);
    const reveal = toBase64(duel.reveal);                   // each player can check it against the seal on chain
    for (const p of [duel.a, duel.b]) {
      drop(p);
      if (verdict === E.WINNER.NONE) p.socket.emit('draw', { answer, signature, reveal });
      else if (p === winner) p.socket.emit('win', { payout: Number(duel.payout / LAMPORTS_PER_THOUSANDTH), answer, signature, reveal });
      else p.socket.emit('lose', { answer, signature, reveal });
    }
  }

  // ---------- what players send ----------

  const handlers = {
    join(socket, payload) {
      if (socket.data.ticket || !payload || typeof payload !== 'object') return;
      const wallet = asWallet(payload.wallet);
      const stake = payload.stake;
      if (!wallet || !STAKES.includes(stake)) return socket.emit('failed', { reason: 'That is not a valid wallet or stake.' });
      if (wallet === referee.address) return socket.emit('failed', { reason: 'The referee cannot play.' });
      const lamports = BigInt(stake) * LAMPORTS_PER_THOUSANDTH;
      if (lamports < config.minStake || lamports > config.maxStake) return socket.emit('failed', { reason: 'That stake is not allowed right now.' });
      if (config.paused) return socket.emit('failed', { reason: 'Duels are paused.' });
      if (tickets.has(wallet)) return socket.emit('failed', { reason: 'This wallet is already in a duel.' });

      const ticket = { socket, wallet, stake, name: `${wallet.slice(0, 4)}…${wallet.slice(-4)}`, phase: 'pending' };     // players are known by their wallet
      tickets.set(wallet, ticket);
      socket.data.ticket = ticket;
      const h = hosts.get(stake);
      if (!h) return host(ticket);
      line(stake).push(ticket);
      socket.emit('waiting');
      offer(stake);
    },

    async created(socket) {
      const t = socket.data.ticket;
      if (!t || t.phase !== 'creating' || t.verifying) return;
      t.verifying = true;
      const expected = BigInt(t.stake) * LAMPORTS_PER_THOUSANDTH;
      const d = await seen(t.duel, (x) => x.state === 'open' && x.playerA === t.wallet && x.stake === expected);
      t.verifying = false;
      if (tickets.get(t.wallet) !== t) return;                    // left meanwhile; the sweep returns the stake
      if (!d) return socket.emit('failed', { reason: 'Your stake was not found on chain yet. Try again.' });
      clearTimeout(t.timer);
      t.phase = 'waiting';
      socket.emit('waiting', { duel: t.duel });
      offer(t.stake);
    },

    async joined(socket) {
      const t = socket.data.ticket;
      if (!t || t.phase !== 'joining' || t.verifying) return;
      t.verifying = true;
      const h = hosts.get(t.stake);
      const d = await seen(t.duel, (x) => x.state === 'locked' && x.playerB === t.wallet);
      t.verifying = false;
      const sealed = d && h?.seal && d.answerSeal.every((x, i) => x === h.seal[i]);
      if (!d || !sealed || !h || h.joiner !== t || tickets.get(h.wallet) !== h) {
        if (d) {
          // both stakes are in but the duel cannot be played as sealed (the host is gone): both go back
          owed.set(t.duel, { verdict: E.WINNER.NONE });
          sweep();
        }
        socket.emit('failed', { reason: d ? 'Your rival left before the duel began. Both stakes are being returned.' : 'Your join was not found on chain.' });
        if (h && h.joiner === t) h.joiner = null;
        drop(t);
        if (!d) offer(t.stake);
        return;
      }
      startDuel(h, t, d);
    },

    cancel(socket) {
      const t = socket.data.ticket;
      if (!t || t.phase === 'playing') return;
      leave(t, 'cancel');
    },

    answer(socket, index) {
      const t = socket.data.ticket;
      const duel = t?.match;
      if (!duel || duel.over || !duel.open) return;
      if (!Number.isInteger(index) || index < 0 || index >= duel.question.options.length) return;
      if (Date.now() < t.lockedUntil || t.tried.has(index)) return;
      t.tried.add(index);
      if (index === duel.question.answer) return endDuel(duel, t);
      t.lockedUntil = Date.now() + lockMs;
      t.socket.emit('wrong', { lockMs });
      (t === duel.a ? duel.b : duel.a).socket.emit('rival-wrong');
    },
  };

  /** A player leaves before the duel: their stake goes back if it is in, and whoever they were matched with moves on. */
  async function leave(t, why) {
    const { phase, duel } = t;
    if (phase === 'playing') {
      const m = t.match;
      if (m && !m.over) endDuel(m, t === m.a ? m.b : m.a);             // leaving forfeits
      return;
    }
    const h = hosts.get(t.stake);
    drop(t);
    if (phase === 'joining' && h && h.joiner === t) {
      // the join may already be on chain: look before offering the host's duel to someone else
      await wait(4000);
      const d = await E.fetchDuel(rpc, duel, programId).catch(() => null);
      h.joiner = null;
      if (d && d.state === 'locked') {
        owed.set(duel, { verdict: E.WINNER.NONE });
        h.socket.emit('failed', { reason: 'Your rival left before the duel began. Both stakes are being returned.' });
        drop(h);
        sweep();
      } else {
        offer(t.stake);
      }
    }
    if (phase === 'waiting' && h === t) {
      if (t.joiner) t.joiner.socket.emit('failed', { reason: 'Your rival left before the duel began.' });
      // return the deposit now; if the join slipped in meanwhile, the sweep settles it
      const signature = await send(await E.cancelIx({ signer: referee, playerA: t.wallet, duel, programId })).catch(() => null);
      if (why === 'cancel') t.socket.emit('refunded', { signature });
    } else if (why === 'cancel') {
      t.socket.emit('refunded', { signature: null });
    }
  }

  // ---------- the sweep: nothing is left on chain by accident ----------

  let sweeping = false;
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      const fresh = await E.fetchConfig(rpc, programId).catch(() => null);
      if (fresh) Object.assign(config, fresh);         // pauses and new limits apply without a restart
      const accounts = await rpc.getProgramAccounts(programId, { encoding: 'base64', filters: [{ dataSize: DUEL_SIZE }], commitment: 'confirmed' }).send();
      const now = BigInt(Math.floor(Date.now() / 1000));
      const tracked = new Set([...tickets.values()].map((t) => t.duel).filter(Boolean));
      for (const { pubkey, account } of accounts) {
        if (busy.has(pubkey)) continue;
        let d;
        try { d = E.decodeDuel(Uint8Array.from(Buffer.from(account.data[0], 'base64'))); } catch { continue; }
        try {
          if (d.state === 'locked') {
            // a duel left locked with no verdict here (a restart) is a tie: both stakes back, no reveal needed
            const due = owed.get(pubkey) ?? (tracked.has(pubkey) ? null : { verdict: E.WINNER.NONE });
            if (!due) continue;
            await send(await E.settleIx({ referee, duel: pubkey, playerA: d.playerA, playerB: d.playerB, treasury: config.treasury, winner: due.verdict, reveal: due.reveal, programId }));
            owed.delete(pubkey);
            log('sweep settled', pubkey, due.verdict);
          } else if (!tracked.has(pubkey) && now - d.openedAt > BigInt(abandonedAfterSecs)) {
            await send(await E.cancelIx({ signer: referee, playerA: d.playerA, duel: pubkey, programId }));
            log('sweep returned', pubkey);
          }
        } catch (error) { log('sweep could not close', pubkey, error.message); }
      }
    } catch (error) {
      log('sweep failed', error.message);
    } finally {
      sweeping = false;
    }
  }
  const sweeper = setInterval(sweep, sweepEveryMs);
  sweep();

  // ---------- connections ----------

  const addressOf = (socket) => {
    const forwarded = trustProxy && String(socket.handshake.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || socket.handshake.address || 'unknown';
  };

  io.on('connection', (socket) => {
    const where = addressOf(socket);
    const open = (perAddress.get(where) || 0) + 1;
    if (open > maxPerAddress || io.engine.clientsCount > maxConnections) return socket.disconnect(true);
    perAddress.set(where, open);

    let spent = 0, windowStart = Date.now();
    const withinBudget = () => {
      const now = Date.now();
      if (now - windowStart > budget.perMs) { windowStart = now; spent = 0; }
      return ++spent <= budget.messages;
    };
    for (const [event, handle] of Object.entries(handlers)) {
      socket.on(event, (payload) => {
        if (!withinBudget()) return socket.disconnect(true);
        Promise.resolve().then(() => handle(socket, payload)).catch((error) => log('handler failed', event, error));
      });
    }
    socket.on('disconnect', () => {
      const left = (perAddress.get(where) || 1) - 1;
      if (left > 0) perAddress.set(where, left); else perAddress.delete(where);
      const t = socket.data.ticket;
      if (t) leave(t, 'disconnect').catch((error) => log('leave failed', error));
    });
  });

  return new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, () => resolve({
      io, http, port: http.address().port, referee: referee.address, sweep,
      close: () => new Promise((done) => { clearInterval(sweeper); io.close(() => done()); }),
    }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer({ log: (...a) => console.error(new Date().toISOString(), ...a) }).then((server) => {
    console.log(`Plut00 referee ${server.referee} on :${server.port}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close().then(() => process.exit(0)));
  }).catch((error) => { console.error(error.message); process.exit(1); });
}
