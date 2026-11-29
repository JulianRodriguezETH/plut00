// A duel with real (devnet) SOL: the browser side of server/index.mjs.
// Same shape as the practice match (on / off / send / close), plus a `status` event that says what the wallet is
// being asked to do. `wallet` is anything with { address, signTransaction(bytes) -> bytes }: a browser wallet
// (lib/wallet.mjs) or, in the tests, a plain keypair.

import { createSolanaRpc, getTransactionDecoder, getTransactionEncoder } from '@solana/kit';
import * as E from './escrow.mjs';

export const MATCH_SERVER = process.env.NEXT_PUBLIC_MATCH_SERVER || '';
export const SOLANA_RPC = process.env.NEXT_PUBLIC_SOLANA_RPC || 'https://api.devnet.solana.com';
export const CLUSTER = process.env.NEXT_PUBLIC_SOLANA_CLUSTER || 'devnet';

/** Wakes the referee early (free hosting sleeps when idle), so it is up by the time the player finds a duel. */
export function wakeReferee(server = MATCH_SERVER) {
  if (server) fetch(`${server.replace(/\/$/, '')}/health`, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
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

  let stakeThousandths = 0;
  // what this player saw, to check the referee's reveal against the seal on chain once the duel is over
  const seen = { duel: null, seal: null, question: null };

  socket.on('create', async (p) => {
    try {
      const duelId = BigInt(text(p?.duelId, 24));
      const stake = BigInt(text(p?.stakeLamports, 24));
      if (stake !== BigInt(stakeThousandths) * 1_000_000n) throw new Error('The server asked for a different stake');
      const tx = await E.buildTransaction(rpc, { feePayer: wallet.address, instructions: [await E.createDuelIx({ playerA: wallet.address, duelId, stake })] });
      const signature = await signAndSend(tx);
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
      // look before signing: it must be one join of this program, paid by this wallet, for the agreed stake
      const duelAddress = text(p?.duel, 44);
      const [duel, config] = await Promise.all([E.fetchDuel(rpc, duelAddress), E.fetchConfig(rpc)]);
      if (!duel || duel.state !== 'open' || duel.stake !== BigInt(stakeThousandths) * 1_000_000n) throw new Error('The duel on offer is not the one agreed');
      if (!config || !E.isJoinOf(tx, { wallet: wallet.address, duel: duelAddress, referee: config.referee })) throw new Error('The server sent a transaction that is not a plain join');
      const signature = await signAndSend(tx);
      emit('status', { step: 'deposited', signature });
      socket.emit('joined');
    } catch (error) {
      emit('failed', { reason: explain(error), cause: error });
      socket.emit('cancel');
    }
  });

  /** true: the reveal opens the seal and names this answer for the question shown; false: it does not; null: no reveal. */
  async function verify(p) {
    if (typeof p?.reveal !== 'string' || !seen.duel || !Number.isInteger(p?.answer)) return null;
    try {
      seen.seal ||= (await E.fetchDuel(rpc, seen.duel))?.answerSeal ?? null;
      if (!seen.seal) return null;
      return await E.revealMatches({ duel: seen.duel, seal: seen.seal, reveal: fromBase64(text(p.reveal, 1000)), question: seen.question, answer: p.answer });
    } catch {
      return null;
    }
  }

  socket.on('found', (p) => {
    seen.duel = text(p?.duel, 44) || null;
    // the duel is locked by now: read its seal while the question is on, before any payout closes the account
    if (seen.duel) E.fetchDuel(rpc, seen.duel).then((d) => { if (d) seen.seal = d.answerSeal; }).catch(() => {});
  });
  socket.on('question', (p) => { seen.question = p?.question ?? null; });

  // what the referee says goes on to the screens, with its shape checked
  const pass = {
    waiting: () => null,
    found: (p) => ({ opponent: { name: text(p?.opponent?.name, 16) || 'Rival', bot: false }, pot: Number.isFinite(p?.pot) ? p.pot : stakeThousandths * 2, introMs: Number.isFinite(p?.introMs) ? Math.min(p.introMs, 10000) : 2400 }),
    question: (p) => (Array.isArray(p?.question?.options) && p.question.options.length === 4
      ? { question: { id: text(p.question.id, 40), question: text(p.question.question, 240), options: p.question.options.map((o) => text(o, 80)) }, seconds: Math.min(Number(p.seconds) || 12, 120) }
      : undefined),
    countdown: (n) => (Number.isFinite(n) ? Math.max(0, Math.min(120, Math.round(n))) : undefined),
    wrong: (p) => ({ lockMs: Math.min(Number(p?.lockMs) || 5000, 30000) }),
    'rival-wrong': () => null,
    settling: (p) => (['win', 'lose', 'draw'].includes(p?.outcome) ? { outcome: p.outcome, answer: Number.isInteger(p?.answer) ? p.answer : null } : undefined),
    win: async (p) => ({ answer: Number.isInteger(p?.answer) ? p.answer : null, signature: signatureOf(p), sealed: await verify(p) }),
    lose: async (p) => ({ answer: Number.isInteger(p?.answer) ? p.answer : null, signature: signatureOf(p), sealed: await verify(p) }),
    draw: async (p) => ({ answer: Number.isInteger(p?.answer) ? p.answer : null, signature: signatureOf(p), sealed: await verify(p) }),
    refunded: (p) => ({ signature: signatureOf(p) }),
    failed: (p) => ({ reason: text(p?.reason, 200) || 'The duel could not go on.' }),
  };
  for (const [event, check] of Object.entries(pass)) {
    socket.on(event, async (payload) => {
      const checked = await check(payload);
      if (checked !== undefined) emit(event, checked ?? undefined);
    });
  }

  return {
    on(event, fn) {
      if (event === 'offline') return socket.on('connect_error', () => fn());
      listeners.set(event, [...(listeners.get(event) || []), fn]);
    },
    off: (event) => listeners.delete(event),
    send(event, payload) {
      if (event === 'join') { stakeThousandths = payload.stake; socket.emit('join', { stake: payload.stake, wallet: wallet.address, name }); }
      else socket.emit(event, payload);
    },
    close: () => socket.close(),
    onDrop: (fn) => socket.on('disconnect', (reason) => reason !== 'io client disconnect' && fn()),
  };
}
