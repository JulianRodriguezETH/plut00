// Plut00 referee: pairs two wallets that chose the same stake and runs the duel, but does not decide it. Both
// stakes sit in the duel's own account on chain; the question is posted there, the players' session keys answer
// there, and the escrow program pays the first right answer the chain recorded. The server cannot name a winner:
// all it can do is post the question it sealed at join time, show the sealed answer at the end, or return stakes.
//
// The flow, as the browser sees it (lib/chain-match.mjs speaks the other side):
//   (on connect)                   -> lobby {waiting: {stake: count}}  who is waiting, at which stake, kept current
//   join {stake, floor, wallet, session}
//                                  -> create {duelId, stakeLamports, floorLamports}
//                                                                      nobody to meet yet: put your stake in a new duel
//   created                        -> waiting                          once the deposit is seen on chain
//   join ... (a player who fits)   -> sign-join {transaction, stakeLamports}
//                                                                      the join, already signed by the referee. Two
//                                                                      players fit when each accepts the other's stake
//                                                                      or less: they play for the lower one, and the
//                                                                      program gives the host back the difference
//   joined                         -> found / question / countdown     once both deposits are seen on chain; the
//                                                                      question itself is read from the chain
//   (answers go to the chain)      -> wrong / rival-wrong              as the server sees them land
//                                  -> settling / win / lose / draw {signature, salt, right}
//   cancel                         -> refunded {signature}
//
// The lucky question (slots) has its own messages, in server/slots.mjs.
//
// Nothing a browser says is taken on trust: every deposit and every answer is read from the chain.
// Every minute the server also looks for duels left behind (a tab closed mid-deposit, a restart) and closes them.
// If the server disappears for good, anyone can call the program's `expire` to get stakes back.
//
// Settings (environment):
//   REFEREE_SECRET_KEY   the referee keypair, as the JSON array solana-keygen writes. Keep it secret.
//   SOLANA_RPC           default https://api.devnet.solana.com
//   ALLOWED_ORIGIN       sites that may connect, comma-separated (default: this machine only)
//   PORT                 default 4000

import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { address, createKeyPairSignerFromBytes, createSolanaRpc, getBase64EncodedWireTransaction, getTransactionEncoder, partiallySignTransaction, signTransaction } from '@solana/kit';
import { drawQuestion, STAKES, ROUND_SECONDS, LOCK_MS, INTRO_MS } from '../lib/rules.mjs';
import * as E from '../lib/escrow.mjs';
import { attachSlots } from './slots.mjs';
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
  watchEveryMs = 500,              // how often the duel account is read while the question is open
  sweepEveryMs = 60_000,
  abandonedAfterSecs = 180,        // an open duel nobody is waiting on is returned after this
  preferOwnMs = 15_000,            // how long a player looks for a rival at their own stake before playing for less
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
  // A ticket is one player's place in the game: { socket, wallet, session, stake, floor, phase, duel, duelId, timer }.
  // `stake` is what the player asked for and `floor` the least they also accept (both in thousandths of a SOL).
  // phase: 'creating' (told to deposit) -> 'waiting' (deposit seen: a host others can join) ;
  //        'pending' (in the queue) -> 'joining' (signing the join of a host's duel) ; both -> 'playing'.
  const tickets = new Map();             // wallet -> ticket
  const hosts = new Set();               // tickets whose duel others may join ('creating' or 'waiting'), oldest first
  let queue = [];                        // tickets looking for a host, oldest first
  const busy = new Set();                // duel addresses this server is handling right now
  const owed = new Map();                // duel address -> { salt, right } (or {} for a tie) whose settle has not gone through yet
  const perAddress = new Map();

  const fits = (h, t) => h.floor <= t.stake && t.floor <= h.stake;          // each accepts what the other can put up
  const playable = (h, t) => Math.min(h.stake, t.stake);

  async function send(instruction) {
    const tx = await E.buildTransaction(rpc, { feePayer: referee.address, instructions: [instruction] });
    return E.sendAndConfirm(rpc, await signTransaction([referee.keyPair], tx));
  }

  // the lucky question: one player against the house, with seeds this server commits before each spin
  const slots = attachSlots({ rpc, referee, secret: Uint8Array.from(JSON.parse(refereeSecret)), programId, send, log });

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

  /** How many hosts wait at each stake: the home screen shows it, so few players can find each other. */
  let lobbyTimer = null;
  const lobbyNow = () => {
    const waiting = Object.fromEntries(STAKES.map((x) => [x, 0]));
    for (const h of hosts) if (h.phase === 'waiting' && !h.joiner) waiting[h.stake] += 1;
    for (const t of queue) waiting[t.stake] += 1;
    return { waiting };
  };
  function lobbyChanged() {
    clearTimeout(lobbyTimer);
    lobbyTimer = setTimeout(() => io.emit('lobby', lobbyNow()), 200);
  }

  function drop(ticket) {
    clearTimeout(ticket.timer);
    if (tickets.get(ticket.wallet) === ticket) tickets.delete(ticket.wallet);
    if (ticket.socket.data.ticket === ticket) ticket.socket.data.ticket = null;
    queue = queue.filter((t) => t !== ticket);
    if (hosts.delete(ticket)) lobbyChanged();
    match();
  }

  /**
   * Pairs the queue with the hosts. A player's own stake comes first: a rival who chose the same stake is always
   * taken over one with another. Two players with different stakes are paired (at the lower one) only once the one
   * who would play for less than they chose has looked for their own stake for preferOwnMs. A player nobody fits
   * becomes a host and deposits.
   */
  let matchTimer = null;
  function match() {
    const now = Date.now();
    let next = Infinity;
    const take = (t) => { queue = queue.filter((x) => x !== t); };
    for (const t of [...queue]) {
      if (!queue.includes(t)) continue;
      const free = [...hosts].filter((h) => !h.joiner && h.wallet !== t.wallet && fits(h, t));
      // 1. someone at the same stake
      const same = free.filter((h) => h.stake === t.stake);
      const sameReady = same.find((h) => h.phase === 'waiting');
      if (sameReady) { take(t); offer(sameReady, t); continue; }
      if (same.length) continue;                                     // their deposit is on its way: wait for it
      if (queue.some((u) => u !== t && u.stake === t.stake)) {       // another player wants the same: one hosts
        take(t); host(t); continue;
      }
      // 2. someone at another stake, once whoever would come down has had their time to find their own
      const others = free.filter((h) => h.phase === 'waiting').map((h) => ({
        h, due: Math.max(h.stake > t.stake ? h.waitingSince + preferOwnMs : 0, t.stake > h.stake ? t.since + preferOwnMs : 0),
      }));
      const ready = others.filter((x) => x.due <= now).sort((x, y) => playable(y.h, t) - playable(x.h, t) || x.h.waitingSince - y.h.waitingSince);
      if (ready.length) { take(t); offer(ready[0].h, t); continue; }
      if (others.length) { next = Math.min(next, ...others.map((x) => x.due)); continue; }
      if (free.length) continue;                                     // a host that fits is still depositing
      // 3. nobody: this player hosts at their own stake
      take(t); host(t);
    }
    clearTimeout(matchTimer);
    if (next < Infinity) matchTimer = setTimeout(match, Math.max(next - now, 0) + 20);
    lobbyChanged();
  }

  function host(ticket) {
    ticket.phase = 'creating';
    ticket.duelId = E.newDuelId();
    hosts.add(ticket);
    E.duelAddress(ticket.wallet, ticket.duelId, programId).then((duel) => {
      ticket.duel = duel;
      ticket.socket.emit('create', {
        duelId: ticket.duelId.toString(), programId,
        stakeLamports: (BigInt(ticket.stake) * LAMPORTS_PER_THOUSANDTH).toString(),
        floorLamports: (BigInt(ticket.floor) * LAMPORTS_PER_THOUSANDTH).toString(),
      });
      ticket.timer = setTimeout(() => { ticket.socket.emit('failed', { reason: 'Your stake did not arrive in time.' }); drop(ticket); }, createWithinMs);
    });
  }

  /** A host's deposit is in and a ticket fits it: the ticket is asked to join, for the lower of the two stakes. */
  async function offer(h, joiner) {
    const stake = playable(h, joiner);
    joiner.phase = 'joining';
    joiner.duel = h.duel;
    joiner.host = h;
    joiner.playing = stake;
    h.joiner = joiner;
    lobbyChanged();
    const release = () => { if (h.joiner === joiner) h.joiner = null; lobbyChanged(); };
    try {
      // the question is chosen now and sealed into the duel by the join itself
      h.question = drawQuestion();
      h.questionBytes = E.questionBytes(h.question);
      h.salt = E.newSalt();
      h.seal = await E.sealOf(h.duel, h.salt, h.question.answer, h.questionBytes);
      const lamports = BigInt(stake) * LAMPORTS_PER_THOUSANDTH;
      const tx = await E.buildTransaction(rpc, { feePayer: joiner.wallet, instructions: [await E.joinDuelIx({ playerB: joiner.wallet, playerA: h.wallet, referee, duel: h.duel, seal: h.seal, stake: lamports, session: joiner.session, programId })] });
      const half = await partiallySignTransaction([referee.keyPair], tx);
      joiner.socket.emit('sign-join', { transaction: toBase64(getTransactionEncoder().encode(half)), duel: h.duel, stakeLamports: lamports.toString() });
      joiner.timer = setTimeout(() => {
        joiner.socket.emit('failed', { reason: 'The join was not signed in time.' });
        release();
        drop(joiner);
      }, joinWithinMs);
    } catch (error) {
      log('offer failed', error);
      joiner.socket.emit('failed', { reason: 'Could not prepare the duel. Try again.' });
      release();
      drop(joiner);
    }
  }

  // ---------- the duel itself ----------

  function startDuel(a, b, onChain) {
    const { pot, payout } = E.payoutOf(onChain.stake, onChain.feeBps);       // the stake played and the fee the duel was opened with
    const duel = {
      a, b, address: a.duel, salt: a.salt, right: a.question.answer, questionBytes: a.questionBytes, payout,
      over: false, open: false, left: roundSeconds, seen: 0,
    };
    busy.add(duel.address);
    owed.set(duel.address, { salt: duel.salt, right: duel.right });           // whatever happens, the sweep can finish it
    for (const [me, rival] of [[a, b], [b, a]]) {
      clearTimeout(me.timer);
      me.phase = 'playing';
      me.match = duel;
      me.socket.emit('found', { opponent: { name: rival.name }, pot: Number(pot / LAMPORTS_PER_THOUSANDTH), introMs, duel: duel.address });
    }
    hosts.delete(a);
    lobbyChanged();
    duel.intro = setTimeout(() => openQuestion(duel).catch((error) => { log('open question failed', duel.address, error.message); finish(duel, true); }), introMs);
    match();
  }

  /** Posts the question on chain; once it is there, the players read it and the clock runs. */
  async function openQuestion(duel) {
    if (duel.over) return;
    await send(await E.openQuestionIx({ referee, duel: duel.address, question: duel.questionBytes, programId }));
    duel.open = true;
    for (const p of [duel.a, duel.b]) p.socket.emit('question', { seconds: roundSeconds });
    duel.timer = setInterval(() => {
      duel.left -= 1;
      for (const p of [duel.a, duel.b]) p.socket.emit('countdown', Math.max(duel.left, 0));
      if (duel.left <= 0) { clearInterval(duel.timer); finish(duel); }
    }, 1000);
    watch(duel);
  }

  /** Reads the duel while the question is open: tells each player about wrong answers, and ends it on a right one. */
  async function watch(duel) {
    while (!duel.over) {
      const d = await E.fetchDuel(rpc, duel.address, programId).catch(() => null);
      if (d && d.state === 'asking') {
        for (const e of d.answers.slice(duel.seen)) {
          const me = e.by === 0 ? duel.a : duel.b, rival = e.by === 0 ? duel.b : duel.a;
          if (e.index === duel.right) return finish(duel);
          me.socket.emit('wrong', { lockMs, index: e.index });
          rival.socket.emit('rival-wrong');
        }
        duel.seen = d.answers.length;
      }
      await wait(watchEveryMs);
    }
  }

  /**
   * Has the program settle: on a right answer at once, otherwise once the chain's clock is past the time to answer.
   * The program decides who is paid; what the players are told is read back from the settle's own event.
   */
  async function finish(duel, unopened = false) {
    if (duel.over) return;
    duel.over = true;
    clearTimeout(duel.intro);
    clearInterval(duel.timer);
    const reveal = { salt: duel.salt, right: duel.right };
    let signature = null, d = null, closed = false, told = null;
    for (let attempt = 0; attempt < 12 && !signature; attempt++) {
      const fresh = await E.fetchDuel(rpc, duel.address, programId).catch(() => undefined);
      if (fresh === null && attempt > 0) { closed = true; break; }   // an earlier settle landed after all
      if (fresh) d = fresh;
      const expected = d && d.state === 'asking' ? E.firstRight(d.answers, duel.right) : null;
      // the right answer is shown only once it can no longer change anything: when someone already has it. Until the
      // chain's time to answer is over, a tie in the making is announced without it.
      if (told !== (expected || 'none')) {
        told = expected || 'none';
        const outcome = (p) => (!expected ? 'draw' : (expected === 'A') === (p === duel.a) ? 'win' : 'lose');
        for (const p of [duel.a, duel.b]) p.socket.emit('settling', { answer: expected ? duel.right : null, outcome: outcome(p) });
      }
      signature = await send(await E.settleIx({ referee, duel: duel.address, playerA: duel.a.wallet, playerB: duel.b.wallet, treasury: config.treasury, ...(d?.state === 'asking' ? reveal : {}), programId }))
        .catch((error) => { log('settle not yet', duel.address, error.message); return null; });
      if (!signature) await wait(1500);                        // most often: nobody right yet, and the chain's clock is not past the time
    }
    busy.delete(duel.address);
    if (signature || closed) owed.delete(duel.address);      // otherwise the sweep keeps trying
    const winner = signature ? await E.outcomeOf(rpc, signature) : null;
    const asked = !unopened && d?.state === 'asking';
    const salt = asked ? toBase64(duel.salt) : null;
    const right = asked ? duel.right : null;
    for (const p of [duel.a, duel.b]) {
      drop(p);
      if (!signature) {
        p.socket.emit('failed', { reason: closed ? 'The duel was closed on chain; your wallet shows the result.' : 'The payout is taking longer than usual. It goes through within a few minutes, or both stakes come back.' });
      } else if (winner !== 'A' && winner !== 'B') p.socket.emit('draw', { answer: right, signature, salt, right });
      else if ((winner === 'A') === (p === duel.a)) p.socket.emit('win', { payout: Number(duel.payout / LAMPORTS_PER_THOUSANDTH), answer: right, signature, salt, right });
      else p.socket.emit('lose', { answer: right, signature, salt, right });
    }
  }

  // ---------- what players send ----------

  const handlers = {
    join(socket, payload) {
      if (socket.data.ticket || !payload || typeof payload !== 'object') return;
      const wallet = asWallet(payload.wallet);
      const session = asWallet(payload.session);
      const stake = payload.stake;
      const floor = payload.floor ?? stake;
      if (!wallet || !STAKES.includes(stake) || !STAKES.includes(floor) || floor > stake) return socket.emit('failed', { reason: 'That is not a valid wallet or stake.' });
      if (!session || session === wallet || session === referee.address) return socket.emit('failed', { reason: 'That is not a valid session key.' });
      if (wallet === referee.address) return socket.emit('failed', { reason: 'The referee cannot play.' });
      const lamports = BigInt(stake) * LAMPORTS_PER_THOUSANDTH;
      if (lamports < config.minStake || lamports > config.maxStake || BigInt(floor) * LAMPORTS_PER_THOUSANDTH < config.minStake) return socket.emit('failed', { reason: 'That stake is not allowed right now.' });
      if (config.paused) return socket.emit('failed', { reason: 'Duels are paused.' });
      if (tickets.has(wallet)) return socket.emit('failed', { reason: 'This wallet is already in a duel.' });

      const ticket = { socket, wallet, session, stake, floor, name: `${wallet.slice(0, 4)}…${wallet.slice(-4)}`, phase: 'pending', since: Date.now() };     // players are known by their wallet
      tickets.set(wallet, ticket);
      socket.data.ticket = ticket;
      queue.push(ticket);
      match();
      if (ticket.phase === 'pending') socket.emit('waiting');
    },

    async created(socket) {
      const t = socket.data.ticket;
      if (!t || t.phase !== 'creating' || t.verifying) return;
      t.verifying = true;
      const expected = BigInt(t.stake) * LAMPORTS_PER_THOUSANDTH;
      const floor = BigInt(t.floor) * LAMPORTS_PER_THOUSANDTH;
      const d = await seen(t.duel, (x) => x.state === 'open' && x.playerA === t.wallet && x.stake === expected && x.floor === floor && x.sessionA === t.session);
      t.verifying = false;
      if (tickets.get(t.wallet) !== t) return;                    // left meanwhile; the sweep returns the stake
      if (!d) return socket.emit('failed', { reason: 'Your stake was not found on chain yet. Try again.' });
      clearTimeout(t.timer);
      t.phase = 'waiting';
      t.waitingSince = Date.now();
      socket.emit('waiting', { duel: t.duel });
      lobbyChanged();
      match();
    },

    async joined(socket) {
      const t = socket.data.ticket;
      if (!t || t.phase !== 'joining' || t.verifying) return;
      t.verifying = true;
      const h = t.host;
      const d = await seen(t.duel, (x) => x.state === 'locked' && x.playerB === t.wallet);
      t.verifying = false;
      const sealed = d && h?.seal && d.sessionB === t.session && d.stake === BigInt(t.playing) * LAMPORTS_PER_THOUSANDTH
        && d.answerSeal.every((x, i) => x === h.seal[i]);
      if (!d || !sealed || !h || h.joiner !== t || tickets.get(h.wallet) !== h) {
        if (d) {
          // both stakes are in but the duel cannot be played as sealed (the host is gone): both go back
          owed.set(t.duel, {});
          sweep();
        }
        socket.emit('failed', { reason: d ? 'Your rival left before the duel began. Both stakes are being returned.' : 'Your join was not found on chain.' });
        if (h && h.joiner === t) h.joiner = null;
        drop(t);
        return;
      }
      startDuel(h, t, d);
    },

    cancel(socket) {
      const t = socket.data.ticket;
      if (!t || t.phase === 'playing') return;
      leave(t, 'cancel');
    },
  };

  /** A player leaves before the duel: their stake goes back if it is in, and whoever they were matched with moves on. */
  async function leave(t, why) {
    const { phase, duel } = t;
    if (phase === 'playing') return;              // the duel goes on without them: their rival may still answer
    const h = phase === 'joining' ? t.host : t;
    drop(t);
    if (phase === 'joining' && h && h.joiner === t) {
      // the join may already be on chain: look before offering the host's duel to someone else
      await wait(4000);
      const d = await E.fetchDuel(rpc, duel, programId).catch(() => null);
      h.joiner = null;
      if (d && d.state === 'locked') {
        owed.set(duel, {});
        h.socket.emit('failed', { reason: 'Your rival left before the duel began. Both stakes are being returned.' });
        drop(h);
        sweep();
      } else {
        lobbyChanged();
        match();
      }
    }
    if (phase === 'waiting') {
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
          if (d.state === 'locked' || d.state === 'asking') {
            const due = owed.get(pubkey);
            if (tracked.has(pubkey) && !due) continue;
            if (d.state === 'locked' || due?.salt) {
              // a locked duel whose question never opened ends as a tie; an asking one is settled with its seal
              await send(await E.settleIx({ referee, duel: pubkey, playerA: d.playerA, playerB: d.playerB, treasury: config.treasury, ...(d.state === 'asking' ? due : {}), programId }));
              owed.delete(pubkey);
              log('sweep settled', pubkey);
            } else if (now - d.lockedAt > BigInt(config.timeoutSecs)) {
              // asked, but this server no longer has the seal (a restart): past the time limit, both stakes go back
              await send(await E.expireIx({ caller: referee, duel: pubkey, playerA: d.playerA, playerB: d.playerB, programId }));
              log('sweep expired', pubkey);
            }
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
    await slots.sweep().catch((error) => log('slots sweep failed', error.message));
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
    socket.emit('lobby', lobbyNow());

    let spent = 0, windowStart = Date.now();
    const withinBudget = () => {
      const now = Date.now();
      if (now - windowStart > budget.perMs) { windowStart = now; spent = 0; }
      return ++spent <= budget.messages;
    };
    for (const [event, handle] of Object.entries({ ...handlers, ...slots.handlers })) {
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
      close: () => new Promise((done) => { clearInterval(sweeper); clearTimeout(matchTimer); clearTimeout(lobbyTimer); io.close(() => done()); }),
    }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer({ log: (...a) => console.error(new Date().toISOString(), ...a) }).then((server) => {
    console.log(`Plut00 referee ${server.referee} on :${server.port}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close().then(() => process.exit(0)));
  }).catch((error) => { console.error(error.message); process.exit(1); });
}
