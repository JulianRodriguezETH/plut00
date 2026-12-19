// The lucky question from the browser's side (server/slots.mjs speaks the other side). The wallet signs once per
// spin, for the stake, or once for a whole pack of spins; the answers (and a pack's spins) are signed by a session
// key made here. Nothing the referee says is believed: the
// commitment, the reels and the question are read from the chain and checked here, and the payout is read from the
// program's own event.

import { createKeyPairSignerFromPrivateKeyBytes, createSolanaRpc, generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, signTransaction } from '@solana/kit';
import * as E from './escrow.mjs';
import * as S from './slots.mjs';
import { MATCH_SERVER, SOLANA_RPC, explain } from './chain-match.mjs';

const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) ? Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16)) : null);

// A pack's session key is kept in this browser so the pack can be played after a reload. It can only spin the
// pack's spins and answer them; whatever they pay goes to the wallet, never to it.
const PACK_KEY = (wallet) => `plut00.pack.${wallet}`;
function readPackKey(wallet) { try { return unhex(localStorage.getItem(PACK_KEY(wallet))); } catch { return null; } }
function writePackKey(wallet, bytes) { try { if (bytes) localStorage.setItem(PACK_KEY(wallet), hex(bytes)); else localStorage.removeItem(PACK_KEY(wallet)); } catch {} }

/** What one spin account holds as rent while it is open (it comes back when the spin closes). */
export const SPIN_RENT = BigInt((E.SPIN_SIZE + 128) * 6960);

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
  let packSession = null;                            // the session key of this wallet's pack, when this browser has it

  /** Waits for one message from the referee (or its failure). */
  const next = (event, ms = 60_000) => new Promise((resolve, reject) => {
    const done = () => { socket.off(event, ok); socket.off('slots:failed', no); clearTimeout(timer); };
    const ok = (p) => { done(); resolve(p); };
    const no = (p) => { done(); reject(new Error(typeof p?.reason === 'string' ? p.reason.slice(0, 200) : 'The machine stopped.')); };
    const timer = setTimeout(() => { done(); reject(new Error('The referee did not answer in time.')); }, ms);
    socket.on(event, ok);
    socket.on('slots:failed', no);
  });

  async function spin(stakeThousandths, { onSign = () => {}, onRolling = () => {}, onQuestion = () => {}, fromPack = false } = {}) {
    if (fromPack && !packSession) throw new Error('This browser does not hold the key for that pack. Take the spins back instead.');
    // 1. the referee commits its seed; the commitment is read from the chain, not from the referee
    socket.emit('slots:ready', { wallet: wallet.address });
    await next('slots:committed');
    const seed = await E.fetchSeed(rpc, wallet.address);
    if (!seed || seed.commitment.every((x) => x === 0)) throw new Error('The machine is not ready yet. Try again.');

    // 2. the spin: the stake, a seed of our own, against that commitment
    const playerSeed = S.randomSeed();
    const spinId = E.newDuelId();
    const spinAt = await E.spinAddress(wallet.address, spinId);
    if (fromPack) {
      // one of the pack's spins: the session key signs it, so the wallet is not asked
      current = { spin: spinAt, session: packSession, chosen: null, funded: false, pack: true };
      const tx = await E.buildTransaction(rpc, { feePayer: packSession.address, instructions: [await E.spinFromPackIx({
        player: wallet.address, session: packSession.address, spinId, playerSeed, commitment: seed.commitment,
      })] });
      try { await E.sendAndConfirm(rpc, await signTransaction([packSession.keyPair], tx)); } catch (error) { throw new Error(explain(error)); }
    } else {
      const session = await generateKeyPairSigner();
      current = { spin: spinAt, session, chosen: null, funded: false };
      const tx = await E.buildTransaction(rpc, { feePayer: wallet.address, instructions: [await E.spinIx({
        player: wallet.address, spinId, stake: BigInt(stakeThousandths) * 1_000_000n, playerSeed, commitment: seed.commitment, session: session.address,
      })] });
      onSign();
      let signed;
      try { signed = decode.decode(await wallet.signTransaction(encode.encode(tx))); } catch (error) { throw new Error(explain(error)); }
      try { await E.sendAndConfirm(rpc, signed); } catch (error) { throw new Error(explain(error)); }
    }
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
    if (current.pack) {
      // the pack's key stays for the next spin, until the last one is played
      const left = await E.fetchPack(rpc, wallet.address).catch(() => null);
      if (!left || left.left === 0) await retirePackKey();
    } else emptySession();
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

  /** The wallet's pack: { left, stake (thousandths), playable here } or null. */
  async function pack() {
    const p = await E.fetchPack(rpc, wallet.address).catch(() => null);
    if (!p || p.left === 0) {
      if (!current?.pack) await retirePackKey();
      return null;
    }
    if (!packSession || packSession.address !== p.session) {
      const bytes = readPackKey(wallet.address);
      const signer = bytes ? await createKeyPairSignerFromPrivateKeyBytes(bytes).catch(() => null) : null;
      packSession = signer && signer.address === p.session ? signer : null;
    }
    return { left: p.left, stake: Number(p.stake / 1_000_000n), playable: Boolean(packSession) };
  }

  /** Buys `count` spins at a stake with one wallet signature. */
  async function buyPack(stakeThousandths, count, { onSign = () => {} } = {}) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const signer = await createKeyPairSignerFromPrivateKeyBytes(bytes);
    writePackKey(wallet.address, bytes);             // kept before paying, so a closed tab never strands the pack
    const tx = await E.buildTransaction(rpc, { feePayer: wallet.address, instructions: [await E.buyPackIx({
      player: wallet.address, stake: BigInt(stakeThousandths) * 1_000_000n, count, session: signer.address,
    })] });
    onSign();
    let signed;
    try { signed = decode.decode(await wallet.signTransaction(encode.encode(tx))); } catch (error) { writePackKey(wallet.address, null); throw new Error(explain(error)); }
    try { await E.sendAndConfirm(rpc, signed); } catch (error) { writePackKey(wallet.address, null); throw new Error(explain(error)); }
    packSession = signer;
    return pack();
  }

  /** Takes the spins left in the pack back to the wallet, and empties its key. */
  async function closePack({ onSign = () => {} } = {}) {
    const tx = await E.buildTransaction(rpc, { feePayer: wallet.address, instructions: [await E.closePackIx({ player: wallet.address })] });
    onSign();
    let signed;
    try { signed = decode.decode(await wallet.signTransaction(encode.encode(tx))); } catch (error) { throw new Error(explain(error)); }
    try { await E.sendAndConfirm(rpc, signed); } catch (error) { throw new Error(explain(error)); }
    await retirePackKey();
  }

  /** The pack is done: its key's float goes back to the wallet and the key is forgotten. */
  async function retirePackKey() {
    if (!packSession) {
      const bytes = readPackKey(wallet.address);
      if (!bytes) return;
      packSession = await createKeyPairSignerFromPrivateKeyBytes(bytes).catch(() => null);
    }
    const key = packSession;
    packSession = null;
    if (key) await E.emptySession(rpc, key, wallet.address).catch(() => {});
    writePackKey(wallet.address, null);
  }

  /** What is left in the session key goes back to the wallet. */
  function emptySession() {
    const c = current;
    if (!c?.funded || c.emptied || c.pack) return;
    c.emptied = true;
    E.emptySession(rpc, c.session, wallet.address).catch(() => {});
  }

  return {
    spin, pick, pack, buyPack, closePack,
    onOffline: (fn) => socket.on('connect_error', () => fn()),
    close: () => { emptySession(); socket.close(); },
  };
}
