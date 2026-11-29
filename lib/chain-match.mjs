// A duel with real (devnet) SOL: the browser side of server/index.mjs.
// on / off / send / close, plus a `status` event that says what the wallet is being asked to do. `wallet` is
// anything with { address, signTransaction(bytes) -> bytes }: a browser wallet (lib/wallet.mjs) or, in the tests, a
// plain keypair. The wallet signs twice per duel (the stake, and for player B the join); answers are signed by a
// session key made here and sent straight to the chain, and the question is read from the chain, not the referee.

import { createSolanaRpc, generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, signTransaction } from '@solana/kit';
import * as E from './escrow.mjs';

export const MATCH_SERVER = process.env.NEXT_PUBLIC_MATCH_SERVER || '';
export const SOLANA_RPC = process.env.NEXT_PUBLIC_SOLANA_RPC || 'https://api.devnet.solana.com';
export const CLUSTER = process.env.NEXT_PUBLIC_SOLANA_CLUSTER || 'devnet';

/** Wakes the referee early (free hosting sleeps when idle), so it is up by the time the player finds a duel. */
export function wakeReferee(server = MATCH_SERVER) {
  if (server) fetch(`${server.replace(/\/$/, '')}/health`, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
}

/**
 * Keeps `onLobby({ waiting: { [stake]: count } })` current with how many players wait at each stake, for the home
 * screen. Returns a function that stops it. Also wakes the referee.
 */
export async function watchLobby(onLobby, { server = MATCH_SERVER, io: ioFactory, transports = ['websocket'] } = {}) {
  if (!server) return () => {};
  const io = ioFactory || (await import('socket.io-client')).io;
  const socket = io(server, { transports, reconnectionDelay: 5000, reconnectionDelayMax: 30000, timeout: 20000 });
  socket.on('lobby', (p) => {
    const waiting = {};
    for (const [k, v] of Object.entries(p?.waiting || {})) if (/^\d{1,4}$/.test(k) && Number.isInteger(v) && v >= 0) waiting[k] = Math.min(v, 99);
    onLobby({ waiting });
  });
  return () => socket.close();
}

export const explorer = (signature) => `https://explorer.solana.com/tx/${signature}?cluster=${CLUSTER}`;

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const signatureOf = (p) => (typeof p?.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{60,90}$/.test(p.signature) ? p.signature : null);

/** Turns a wallet's refusal or a failed transaction into a sentence for the player. */
export function explain(error) {
  const m = String(error?.message || error || '');
  if (/reject|denied|cancel/i.test(m)) return 'You declined in your wallet. Nothing was sent.';
  if (/insufficient|0x1\b|lamports/i.test(m)) return 'Not enough devnet SOL in this wallet for the stake and the fee.';
  if (/blockhash|expired/i.test(m)) return 'The request expired before it was signed. Try again.';
  return 'The transaction did not go through. Nothing was taken; try again.';
}

export async function createChainMatch({ wallet, name, server = MATCH_SERVER, rpcUrl = SOLANA_RPC, io: ioFactory, transports = ['websocket'] }) {
  const io = ioFactory || (await import('socket.io-client')).io;
  const socket = io(server, { transports, reconnection: false, timeout: 20000 });     // a sleeping free server takes a while to wake
  const rpc = createSolanaRpc(rpcUrl);
  const listeners = new Map();
  const emit = (event, payload) => (listeners.get(event) || []).forEach((fn) => fn(payload));
  const decode = getTransactionDecoder(), encode = getTransactionEncoder();

  /** Has the wallet sign, then sends it ourselves and waits for confirmation. */
  async function signAndSend(transaction) {
    emit('status', { step: 'sign' });
    const signed = decode.decode(await wallet.signTransaction(encode.encode(transaction)));
    emit('status', { step: 'send' });
    return E.sendAndConfirm(rpc, signed);
  }

  let stakeThousandths = 0, floorThousandths = 0;
  // a key made here for this duel: it answers on chain without asking the wallet each time, and the program funds
  // it with E.SESSION_LAMPORTS from the stake's owner; whatever it has left goes back to the wallet at the end
  const session = await generateKeyPairSigner();
  let funded = false;
  // the duel as this player saw it on chain: its seal and its question, to check the referee's reveal at the end
  const seen = { duel: null, seal: null, questionBytes: null };

  socket.on('create', async (p) => {
    try {
      const duelId = BigInt(text(p?.duelId, 24));
      const stake = BigInt(text(p?.stakeLamports, 24));
      const floor = BigInt(text(p?.floorLamports, 24) || stake);
      if (stake !== BigInt(stakeThousandths) * 1_000_000n || floor !== BigInt(floorThousandths) * 1_000_000n) throw new Error('The server asked for a different stake');
      const tx = await E.buildTransaction(rpc, { feePayer: wallet.address, instructions: [await E.createDuelIx({ playerA: wallet.address, duelId, stake, floor, session: session.address })] });
      const signature = await signAndSend(tx);
      funded = true;
      emit('status', { step: 'deposited', signature });
      socket.emit('created');
    } catch (error) {
      emit('failed', { reason: explain(error), cause: error });
      socket.emit('cancel');
    }
  });

  socket.on('sign-join', async (p) => {
    try {
      const tx = decode.decode(fromBase64(text(p?.transaction, 4000)));
      // look before signing: it must be one join of this program, paid by this wallet, with this page's session key,
      // for the agreed stake
      const duelAddress = text(p?.duel, 44);
      const stake = BigInt(text(p?.stakeLamports, 24));
      const [duel, config] = await Promise.all([E.fetchDuel(rpc, duelAddress), E.fetchConfig(rpc)]);
      // the stake must be one this player accepted, and one the host's duel accepts
      if (stake > BigInt(stakeThousandths) * 1_000_000n || stake < BigInt(floorThousandths) * 1_000_000n) throw new Error('The duel on offer is not the one agreed');
      if (!duel || duel.state !== 'open' || stake > duel.stake || stake < duel.floor) throw new Error('The duel on offer is not the one agreed');
      if (!config || !E.isJoinOf(tx, { wallet: wallet.address, duel: duelAddress, playerA: duel.playerA, stake, referee: config.referee, session: session.address })) throw new Error('The server sent a transaction that is not a plain join');
      const signature = await signAndSend(tx);
      funded = true;
      emit('status', { step: 'deposited', signature });
      socket.emit('joined');
    } catch (error) {
      emit('failed', { reason: explain(error), cause: error });
      socket.emit('cancel');
    }
  });

  /** The question as the program stores it, read from the chain (never from the referee), and kept for the end. */
  async function readQuestion() {
    for (let i = 0; i < 12 && seen.duel; i++) {
      const d = await E.fetchDuel(rpc, seen.duel).catch(() => null);
      if (d?.state === 'asking') {
        seen.seal = d.answerSeal;
        seen.questionBytes = d.question;
        return E.readQuestion(d.question);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return null;
  }

  /** true: the referee's salt and answer open the seal for the question this player saw; false: they do not. */
  async function verify(p) {
    if (typeof p?.salt !== 'string' || !seen.duel || !seen.seal || !seen.questionBytes) return null;
    try {
      return await E.revealMatches({ duel: seen.duel, seal: seen.seal, question: seen.questionBytes, salt: fromBase64(text(p.salt, 64)), right: p.right });
    } catch {
      return null;
    }
  }

  /** What is left in the session key goes back to the wallet, once. */
  let emptied = false;
  function emptySession() {
    if (!funded || emptied) return;
    emptied = true;
    E.emptySession(rpc, session, wallet.address).catch(() => {});
  }

  socket.on('found', (p) => { seen.duel = text(p?.duel, 44) || null; });

  const result = async (p) => {
    const right = Number.isInteger(p?.right) && p.right >= 0 && p.right < 4 ? p.right : null;
    const out = { answer: right, signature: signatureOf(p), sealed: await verify({ ...p, right }) };
    emptySession();
    return out;
  };

  // what the referee says goes on to the screens, with its shape checked
  const pass = {
    waiting: () => null,
    found: (p) => ({ opponent: { name: text(p?.opponent?.name, 16) || 'Rival', bot: false }, pot: Number.isFinite(p?.pot) ? p.pot : stakeThousandths * 2, introMs: Number.isFinite(p?.introMs) ? Math.min(p.introMs, 10000) : 2400 }),
    question: async (p) => {
      const question = await readQuestion();
      return question ? { question, seconds: Math.min(Number(p?.seconds) || 12, 120) } : undefined;
    },
    countdown: (n) => (Number.isFinite(n) ? Math.max(0, Math.min(120, Math.round(n))) : undefined),
    wrong: (p) => (Number.isInteger(p?.index) && p.index >= 0 && p.index < 4 ? { index: p.index } : undefined),
    'rival-wrong': () => null,
    settling: (p) => (['win', 'lose', 'draw'].includes(p?.outcome) ? { outcome: p.outcome, answer: Number.isInteger(p?.answer) ? p.answer : null } : undefined),
    win: result,
    lose: result,
    draw: result,
    refunded: (p) => { emptySession(); return { signature: signatureOf(p) }; },
    failed: (p) => { emptySession(); return { reason: text(p?.reason, 200) || 'The duel could not go on.' }; },
  };
  for (const [event, check] of Object.entries(pass)) {
    socket.on(event, async (payload) => {
      const checked = await check(payload);
      if (checked !== undefined) emit(event, checked ?? undefined);
    });
  }

  /** Sends an answer to the chain with the session key. */
  async function answer(index) {
    if (!seen.duel || !Number.isInteger(index) || index < 0 || index > 3) return;
    try {
      const tx = await E.buildTransaction(rpc, { feePayer: session.address, instructions: [E.answerIx({ session: session.address, duel: seen.duel, index })] });
      await E.sendAndConfirm(rpc, await signTransaction([session.keyPair], tx), { timeoutMs: 20_000 });
    } catch (error) {
      const m = String(error?.message || '');
      const reason = /0x1771|6017|time to answer is over/i.test(m) ? 'Too late: the time to answer was over.'
        : /0x1772|6018|too soon/i.test(m) ? 'Too soon after your last answer.' : 'Your answer did not reach the chain.';
      emit('unsent', { index, reason });
    }
  }

  return {
    on(event, fn) {
      if (event === 'offline') return socket.on('connect_error', () => fn());
      listeners.set(event, [...(listeners.get(event) || []), fn]);
    },
    off: (event) => listeners.delete(event),
    send(event, payload) {
      if (event === 'join') {
        stakeThousandths = payload.stake;
        floorThousandths = payload.floor ?? payload.stake;
        socket.emit('join', { stake: stakeThousandths, floor: floorThousandths, wallet: wallet.address, session: session.address, name });
      }
      else if (event === 'answer') answer(payload);
      else socket.emit(event, payload);
    },
    close: () => { socket.close(); emptySession(); },
    onDrop: (fn) => socket.on('disconnect', (reason) => reason !== 'io client disconnect' && fn()),
  };
}
