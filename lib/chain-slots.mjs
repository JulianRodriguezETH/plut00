// The lucky question from the browser's side (server/slots.mjs speaks the other side). The wallet signs once per
// spin, for the stake; the answer is signed by a session key made here. Nothing the referee says is believed: the
// commitment, the reels and the question are read from the chain and checked here, and the payout is read from the
// program's own event.

import { createSolanaRpc, generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, signTransaction } from '@solana/kit';
import * as E from './escrow.mjs';
import * as S from './slots.mjs';
import { MATCH_SERVER, SOLANA_RPC, explain } from './chain-match.mjs';

const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const signatureOf = (p) => (typeof p?.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{60,90}$/.test(p.signature) ? p.signature : null);

/**
 * One visit to the machine. `wallet` is { address, signTransaction(bytes) -> bytes }.
 * spin(stakeThousandths, { onSign, onRolling, onQuestion, onOver }) plays one spin end to end; pick(index) answers.
 */
export async function openSlots({ wallet, server = MATCH_SERVER, rpcUrl = SOLANA_RPC, io: ioFactory, transports = ['websocket'] }) {
  const io = ioFactory || (await import('socket.io-client')).io;
  const socket = io(server, { transports, reconnection: false, timeout: 20000 });
  const rpc = createSolanaRpc(rpcUrl);
  const decode = getTransactionDecoder(), encode = getTransactionEncoder();
  let current = null;                                // the spin in play: { spin, session, chosen }

  /** Waits for one message from the referee (or its failure). */
  const next = (event, ms = 60_000) => new Promise((resolve, reject) => {
    const done = () => { socket.off(event, ok); socket.off('slots:failed', no); clearTimeout(timer); };
    const ok = (p) => { done(); resolve(p); };
    const no = (p) => { done(); reject(new Error(typeof p?.reason === 'string' ? p.reason.slice(0, 200) : 'The machine stopped.')); };
    const timer = setTimeout(() => { done(); reject(new Error('The referee did not answer in time.')); }, ms);
    socket.on(event, ok);
    socket.on('slots:failed', no);
  });

  async function spin(stakeThousandths, { onSign = () => {}, onRolling = () => {}, onQuestion = () => {} } = {}) {
    // 1. the referee commits its seed; the commitment is read from the chain, not from the referee
    socket.emit('slots:ready', { wallet: wallet.address });
    await next('slots:committed');
    const seed = await E.fetchSeed(rpc, wallet.address);
    if (!seed || seed.commitment.every((x) => x === 0)) throw new Error('The machine is not ready yet. Try again.');

    // 2. the spin: the stake, a seed of our own, against that commitment
    const playerSeed = S.randomSeed();
    const spinId = E.newDuelId();
    const spinAt = await E.spinAddress(wallet.address, spinId);
    const session = await generateKeyPairSigner();
    current = { spin: spinAt, session, chosen: null, funded: false };
    const tx = await E.buildTransaction(rpc, { feePayer: wallet.address, instructions: [await E.spinIx({
      player: wallet.address, spinId, stake: BigInt(stakeThousandths) * 1_000_000n, playerSeed, commitment: seed.commitment, session: session.address,
    })] });
    onSign();
    let signed;
    try { signed = decode.decode(await wallet.signTransaction(encode.encode(tx))); } catch (error) { throw new Error(explain(error)); }
    try { await E.sendAndConfirm(rpc, signed); } catch (error) { throw new Error(explain(error)); }
    current.funded = true;
    onRolling();

    // 3. the referee shows its seed; the reels are read from the chain and checked here
    const over = next('slots:over', 120_000);
    socket.emit('slots:spun', { spin: spinAt });
    let s = null;
    for (let i = 0; i < 120; i++) {
      s = await E.fetchSpin(rpc, spinAt).catch(() => null);
      if (!s || s.state !== 'rolling') break;
      await wait(400);
    }
    let fair = null, out = null, question = null;
    if (s && s.state !== 'rolling') {
      const committed = await S.commitmentOf(s.serverSeed);
      const chance = await S.chanceOf(s.serverSeed, s.playerSeed, E.addressBytes(spinAt));
      out = S.readReels(chance);
      fair = committed.every((x, i) => x === s.commitment[i])
        && s.playerSeed.every((x, i) => x === playerSeed[i]) && out.reels.every((x, i) => x === s.reels[i]);
      if (s.state === 'asking') {
        question = E.readQuestion(s.question);
        const expected = S.questionOf(chance, out.theme);
        if (!question || question.id !== expected.id) fair = false;     // the reels pick the question: the referee does not
        onQuestion({ out, question, seconds: Number(s.answerSecs), fair });
      }
    }

    // 4. the payout, read from the program's event
    const end = await over.catch((error) => ({ error }));
    const signature = signatureOf(end);
    const closed = signature ? await E.spinClosedOf(rpc, signature) : null;
    let sealed = null;
    if (question && typeof end?.salt === 'string' && Number.isInteger(end?.right)) {
      sealed = await E.revealMatches({ duel: spinAt, seal: s.answerSeal, question: s.question, salt: fromBase64(end.salt.slice(0, 64)), right: end.right });
    }
    emptySession();
    const result = {
      out, question, fair: fair === true && sealed !== false, signature, chosen: current?.chosen ?? null,
      answer: Number.isInteger(end?.right) ? end.right : null,
      paid: closed ? Number(closed.paid / 1_000_000n) : 0,
      error: end?.error ? String(end.error.message) : null,
    };
    current = null;
    return result;
  }

  /** The session key answers on chain, once. */
  async function pick(index) {
    const c = current;
    if (!c || c.chosen != null || !Number.isInteger(index) || index < 0 || index > 3) return false;
    c.chosen = index;
    try {
      const tx = await E.buildTransaction(rpc, { feePayer: c.session.address, instructions: [E.pickIx({ session: c.session.address, spin: c.spin, index })] });
      await E.sendAndConfirm(rpc, await signTransaction([c.session.keyPair], tx), { timeoutMs: 20_000 });
      return true;
    } catch {
      c.chosen = null;                               // it did not land (most often: too late)
      return false;
    }
  }

  /** What is left in the session key goes back to the wallet. */
  function emptySession() {
    const c = current;
    if (!c?.funded || c.emptied) return;
    c.emptied = true;
    E.emptySession(rpc, c.session, wallet.address).catch(() => {});
  }

  return {
    spin, pick,
    onOffline: (fn) => socket.on('connect_error', () => fn()),
    close: () => { emptySession(); socket.close(); },
  };
}
