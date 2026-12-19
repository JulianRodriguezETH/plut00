// The referee's side of the lucky question (slots). It never chooses a reel and never holds a stake:
//
//   slots:ready {wallet}         -> slots:committed {nonce}     sha256(server seed) is on chain for this wallet
//   (the page spins on chain with the wallet, or with its pack's session key, against that commitment, adding its
//    own seed)
//   slots:spun {spin}            -> slots:revealed              the seed is shown; the chain has read the reels, and
//                                                                posted the question if they ask one
//   (the page's session key picks on chain)
//                                -> slots:over {signature, salt, right}   the spin is paid out (or not) by the program
//   any failure                  -> slots:failed {reason}
//
// Server seeds and salts are not random: they are HMAC-SHA256 of the referee's own secret key with the player and the
// commitment number (or the spin address). That makes them unpredictable to anyone else, and lets this server find
// them again after a restart: every minute it reveals and settles whatever spins are left on chain, so a restart
// never leaves a spin to expire (which would pay the player the jackpot out of the house).

import { createHmac } from 'node:crypto';
import { address } from '@solana/kit';
import * as E from '../lib/escrow.mjs';
import * as S from '../lib/slots.mjs';

const SPIN_SIZE = BigInt(E.SPIN_SIZE);
const MIN_BALANCE = 15_000_000n;               // a wallet needs this much devnet SOL before the referee pays to commit for it
const asWallet = (w) => { try { return typeof w === 'string' && w.length <= 44 ? address(w) : null; } catch { return null; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * `send(instruction)` signs with the referee and confirms. `secret` is the referee's 64-byte secret key.
 * Returns { handlers, sweep }: socket handlers to register (with the server's rate limits), and the cleanup pass.
 */
export function attachSlots({ rpc, referee, secret, programId = E.PROGRAM_ID, send, log = () => {}, watchEveryMs = 500, commitsPerMinute = 120 }) {
  const hmac = (...parts) => new Uint8Array(createHmac('sha256', Buffer.from(secret)).update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest());
  const seedOf = (player, nonce) => hmac('plut00 slots seed', E.addressBytes(player), u64(nonce));
  const saltOf = (spin) => hmac('plut00 slots salt', E.addressBytes(spin));

  const busy = new Set();                      // spins being handled right now
  const committing = new Set();                // wallets with a commitment on its way
  let commits = 0, window = Date.now();

  /** What the reels say for this spin, and the question they pick (the same one anyone can work out later). */
  async function readSpin(spin, s) {
    const serverSeed = seedOf(s.player, s.seedNonce);
    if (!same(await S.commitmentOf(serverSeed), s.commitment)) return null;      // not one of this referee's seeds
    const chance = await S.chanceOf(serverSeed, s.playerSeed, E.addressBytes(spin));
    const out = S.readReels(chance);
    const question = out.kind === 'question' ? S.questionOf(chance, out.theme) : null;
    return { serverSeed, out, question };
  }

  async function reveal(spin, s) {
    const r = await readSpin(spin, s);
    if (!r) throw new Error('This spin was not committed by this referee');
    if (r.question) {
      const bytes = E.questionBytes(r.question);
      const seal = await E.sealOf(spin, saltOf(spin), r.question.answer, bytes);
      await send(await E.revealIx({ referee, spin, serverSeed: r.serverSeed, question: bytes, seal, programId }));
    } else {
      await send(await E.revealIx({ referee, spin, serverSeed: r.serverSeed, programId }));
    }
    return r;
  }

  async function settle(spin, s, r) {
    const salt = saltOf(spin), right = r.question ? r.question.answer : 0;
    const signature = await send(await E.settleSpinIx({ referee, spin, player: s.player, salt, right, programId }));
    return { signature, salt, right: r.question ? right : null };
  }

  /** Reveals a spin and sees it through to its payout. Resolves with what the page is told at the end. */
  async function run(spin, onRevealed) {
    if (busy.has(spin)) return null;
    busy.add(spin);
    try {
      let s = await E.fetchSpin(rpc, spin, programId);
      if (!s) return null;
      let r;
      if (s.state === 'rolling') {
        r = await reveal(spin, s);
        onRevealed?.();
        s = await E.fetchSpin(rpc, spin, programId);
      } else {
        r = await readSpin(spin, s);
        if (!r) return null;
      }
      if (s.state === 'asking') {
        // until the session key picks, or the chain's clock is past the time to answer
        const deadline = s.questionAt + s.answerSecs + BigInt(S.ANSWER_GRACE_SECS);
        for (;;) {
          const now = BigInt(Math.floor(Date.now() / 1000));
          if (s.choice !== E.NO_PICK || now > deadline + 1n) break;
          await wait(watchEveryMs);
          s = (await E.fetchSpin(rpc, spin, programId).catch(() => s)) || s;
        }
      }
      for (let attempt = 0; attempt < 10; attempt++) {
        const done = await settle(spin, s, r).catch((error) => { log('spin settle not yet', spin, error.message); return null; });
        if (done) return done;
        await wait(1500);                      // most often: no pick, and the chain's clock is not quite past the time
      }
      return null;
    } finally {
      busy.delete(spin);
    }
  }

  const handlers = {
    async 'slots:ready'(socket, payload) {
      const wallet = asWallet(payload?.wallet);
      if (!wallet || wallet === referee.address) return socket.emit('slots:failed', { reason: 'That is not a valid wallet.' });
      socket.data.slotsWallet = wallet;
      if (committing.has(wallet)) return;
      const seed = await E.fetchSeed(rpc, wallet, programId).catch(() => null);
      // a commitment of ours that no spin has used yet is still good
      if (seed && !seed.commitment.every((x) => x === 0) && same(await S.commitmentOf(seedOf(wallet, seed.nonce)), seed.commitment)) {
        return socket.emit('slots:committed', { nonce: seed.nonce.toString() });
      }
      const now = Date.now();
      if (now - window > 60_000) { window = now; commits = 0; }
      if (++commits > commitsPerMinute) return socket.emit('slots:failed', { reason: 'The machine is busy. Try again in a minute.' });
      const { value: funds } = await rpc.getBalance(wallet, { commitment: 'confirmed' }).send();
      if (funds < MIN_BALANCE) {
        // a wallet that has put its SOL into a pack of spins can still play them
        const pack = await E.fetchPack(rpc, wallet, programId).catch(() => null);
        if (!pack || pack.left === 0) return socket.emit('slots:failed', { reason: 'This wallet needs at least 0.015 devnet SOL to play.' });
      }
      committing.add(wallet);
      try {
        const nonce = (seed?.nonce ?? 0n) + 1n;
        const commitment = await S.commitmentOf(seedOf(wallet, nonce));
        await send(await E.commitSeedIx({ referee, player: wallet, commitment, nonce, programId }));
        socket.emit('slots:committed', { nonce: nonce.toString() });
      } catch (error) {
        log('commit failed', wallet, error.message);
        socket.emit('slots:failed', { reason: 'The machine could not get ready. Try again.' });
      } finally {
        committing.delete(wallet);
      }
    },

    async 'slots:spun'(socket, payload) {
      const wallet = socket.data.slotsWallet;
      const spin = asWallet(payload?.spin);
      if (!wallet || !spin) return;
      // nothing the page says is trusted: the spin is read from the chain
      let s = null;
      for (let i = 0; i < 20 && !s; i++) { s = await E.fetchSpin(rpc, spin, programId).catch(() => null); if (!s) await wait(500); }
      if (!s || s.player !== wallet) return socket.emit('slots:failed', { reason: 'Your spin was not found on chain.' });
      const done = await run(spin, () => socket.emit('slots:revealed', { spin })).catch((error) => { log('spin failed', spin, error.message); return null; });
      if (!done) return socket.emit('slots:failed', { reason: 'The payout is taking longer than usual. It goes through within a few minutes.' });
      socket.emit('slots:over', { spin, signature: done.signature, salt: Buffer.from(done.salt).toString('base64'), right: done.right });
    },
  };

  /** Every spin left on chain is revealed and settled; nothing is left to expire. */
  async function sweep() {
    const accounts = await rpc.getProgramAccounts(programId, { encoding: 'base64', filters: [{ dataSize: SPIN_SIZE }], commitment: 'confirmed' }).send().catch(() => []);
    for (const { pubkey } of accounts) {
      if (busy.has(pubkey)) continue;
      run(pubkey).then((done) => done && log('sweep settled spin', pubkey)).catch((error) => log('sweep could not settle spin', pubkey, error.message));
    }
  }

  return { handlers, sweep, seedOf, saltOf };
}
