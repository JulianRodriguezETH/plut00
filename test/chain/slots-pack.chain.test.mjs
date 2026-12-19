// Packs of spins on a real Solana validator (see test/chain/escrow.chain.test.mjs for how to run it; one file at a
// time: --test-concurrency=1). The test plays the referee, as test/chain/slots.chain.test.mjs does.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSolanaRpc, createKeyPairSignerFromBytes, generateKeyPairSigner, lamports, signTransaction } from '@solana/kit';
import * as E from '../../lib/escrow.mjs';
import * as S from '../../lib/slots.mjs';

const RPC = process.env.PLUT00_TEST_RPC;
const skip = !RPC && 'set PLUT00_TEST_RPC to run against a validator';
const SOL = E.LAMPORTS_PER_SOL;
const STAKE = SOL / 100n;                                       // 0.01 SOL
const FEE = 5_000n;                                             // one signature
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let rpc, admin, referee, treasury, player, stranger, spinRent, packRent;
const balance = async (k) => (await rpc.getBalance(k.address ?? k, { commitment: 'confirmed' }).send()).value;

async function fund(signer, sol = 5n) {
  const sig = await rpc.requestAirdrop(signer.address ?? signer, lamports(sol * SOL), { commitment: 'confirmed' }).send();
  for (let i = 0; i < 60; i++) {
    const { value: [s] } = await rpc.getSignatureStatuses([sig]).send();
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return;
    await wait(300);
  }
  throw new Error('airdrop not confirmed');
}
async function run(ixs, signers) {
  const tx = await E.buildTransaction(rpc, { feePayer: signers[0].address, instructions: [].concat(ixs) });
  return E.sendAndConfirm(rpc, await signTransaction(signers.map((s) => s.keyPair), tx));
}
const fails = (promise, pattern) => assert.rejects(promise, (e) => {
  const text = `${e.message} ${JSON.stringify(e.context ?? {}, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`;
  return pattern ? pattern.test(text) : true;
});
const settings = () => ({ referee: referee.address, treasury: treasury.address, feeBps: 500, minStake: SOL / 100n, maxStake: SOL, timeoutSecs: 60, paused: false });
const nextNonce = async (who) => ((await E.fetchSeed(rpc, who.address))?.nonce ?? 0n) + 1n;

before(async () => {
  if (skip) return;
  rpc = createSolanaRpc(RPC);
  admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.PLUT00_TEST_ADMIN, 'utf8'))));
  [referee, treasury, player, stranger] = await Promise.all(Array.from({ length: 4 }, () => generateKeyPairSigner()));
  await Promise.all([admin, referee, player, stranger].map((k) => fund(k)));
  if (await E.fetchConfig(rpc)) await run(await E.updateConfigIx({ admin, settings: settings() }), [admin]);
  else await run(await E.initializeIx({ admin, settings: settings() }), [admin]);
  if (!(await E.fetchHouse(rpc))) await run(await E.openHouseIx({ admin }), [admin]);
  await run(await E.fundHouseIx({ from: admin, amount: 3n * SOL }), [admin]);
  spinRent = await rpc.getMinimumBalanceForRentExemption(BigInt(E.SPIN_SIZE)).send();
  packRent = await rpc.getMinimumBalanceForRentExemption(8n + 32n + 32n + 8n + 2n + 1n).send();
});

/** A server seed whose reels land on `kind` for this spin (only a test can choose). */
async function seedFor(kind, playerSeed, spin) {
  for (let i = 0; i < 200_000; i++) {
    const seed = S.randomSeed();
    const out = S.readReels(await S.chanceOf(seed, playerSeed, E.addressBytes(spin)));
    if (out.kind === kind) return { seed, out };
  }
  throw new Error(`no seed found for ${kind}`);
}

/** The referee commits, the pack's session key spins (no wallet), the referee reveals. */
async function packSpin(session, kind) {
  const spinId = E.newDuelId();
  const spin = await E.spinAddress(player.address, spinId);
  const playerSeed = S.randomSeed();
  const { seed, out } = await seedFor(kind, playerSeed, spin);
  const commitment = await S.commitmentOf(seed);
  await run(await E.commitSeedIx({ referee, player: player.address, commitment, nonce: await nextNonce(player) }), [referee]);
  await run(await E.spinFromPackIx({ player: player.address, session: session.address, spinId, playerSeed, commitment }), [session]);
  const salt = E.newSalt();
  const chance = await S.chanceOf(seed, playerSeed, E.addressBytes(spin));
  let q = null;
  if (out.kind === 'question') {
    q = S.questionOf(chance, out.theme);
    const qbytes = E.questionBytes(q);
    await run(await E.revealIx({ referee, spin, serverSeed: seed, question: qbytes, seal: await E.sealOf(spin, salt, q.answer, qbytes) }), [referee]);
  } else {
    await run(await E.revealIx({ referee, spin, serverSeed: seed }), [referee]);
  }
  return { spin, out, q, salt, commitment };
}

test('a pack costs exactly its stakes (plus rent that comes back), with one signature, and only one at a time', { skip }, async () => {
  const session = await generateKeyPairSigner();
  await fails(run(await E.buyPackIx({ player, stake: STAKE, count: 0, session: session.address }), [player]), /1 to 50/);
  await fails(run(await E.buyPackIx({ player, stake: STAKE, count: 51, session: session.address }), [player]), /1 to 50/);
  await fails(run(await E.buyPackIx({ player, stake: SOL / 1000n, count: 10, session: session.address }), [player]), /outside the allowed range/i);
  await fails(run(await E.buyPackIx({ player, stake: STAKE, count: 10, session: player.address }), [player]), /session/i);
  await fails(run(await E.buyPackIx({ player: referee, stake: STAKE, count: 10, session: session.address }), [referee]), /referee cannot play/i);

  const before = await balance(player);
  await run(await E.buyPackIx({ player, stake: STAKE, count: 10, session: session.address }), [player]);
  const float = spinRent + E.SESSION_LAMPORTS;
  assert.equal(before - await balance(player), 10n * (STAKE + spinRent) + float + packRent + FEE, 'ten stakes, ten spin rents, the float and the pack\'s own rent');
  assert.equal(await balance(session), float, 'the session key holds one spin\'s rent and its fees');
  const pack = await E.fetchPack(rpc, player.address);
  assert.deepEqual({ left: pack.left, stake: pack.stake, session: pack.session, player: pack.player }, { left: 10, stake: STAKE, session: session.address, player: player.address });
  // one pack at a time
  const other = await generateKeyPairSigner();
  await fails(run(await E.buyPackIx({ player, stake: STAKE, count: 5, session: other.address }), [player]), /still has spins/i);

  // only the pack's session key spins it, and the player gets what the spin pays
  const intruder = { address: stranger.address, keyPair: stranger.keyPair };
  const spinId = E.newDuelId();
  const commitment = await S.commitmentOf(S.randomSeed());
  await run(await E.commitSeedIx({ referee, player: player.address, commitment, nonce: await nextNonce(player) }), [referee]);
  await fails(run(await E.spinFromPackIx({ player: player.address, session: stranger.address, spinId, playerSeed: S.randomSeed(), commitment }), [intruder]), /session/i);

  const sessionBefore = await balance(session);
  const won = await packSpin(session, 'question');
  assert.equal(await balance(session), sessionBefore - FEE, 'the spin\'s rent went back to the session key; it only paid the fee');
  const s = await E.fetchSpin(rpc, won.spin);
  assert.equal(s.player, player.address, 'the spin is the player\'s');
  assert.equal(s.session, session.address);
  assert.equal(s.stake, STAKE);
  assert.equal((await E.fetchPack(rpc, player.address)).left, 9);
  await run(E.pickIx({ session: session.address, spin: won.spin, index: won.q.answer }), [session]);
  const playerBefore = await balance(player);
  await run(await E.settleSpinIx({ referee, spin: won.spin, player: player.address, salt: won.salt, right: won.q.answer }), [referee]);
  assert.equal(await balance(player) - playerBefore, BigInt(S.payoutOf(Number(STAKE), won.out, true)) + spinRent, 'paid to the wallet, with the spin\'s rent');

  // a commitment cannot be used twice
  await fails(run(await E.spinFromPackIx({ player: player.address, session: session.address, spinId: E.newDuelId(), playerSeed: S.randomSeed(), commitment: won.commitment }), [session]), /commitment/i);
});

test('cash out returns the spins not played and closes the pack; only the player can', { skip }, async () => {
  await fails(run(await E.closePackIx({ player: stranger }), [stranger]));
  const left = BigInt((await E.fetchPack(rpc, player.address)).left);
  const before = await balance(player);
  await run(await E.closePackIx({ player }), [player]);
  assert.equal(await balance(player) - before, left * (STAKE + spinRent) + packRent - FEE, 'every unplayed stake and its rent, and the pack\'s rent');
  assert.equal(await E.fetchPack(rpc, player.address), null);
});

test('an empty pack spins no more, and a new one can be bought over it', { skip }, async () => {
  const session = await generateKeyPairSigner();
  await run(await E.buyPackIx({ player, stake: STAKE, count: 1, session: session.address }), [player]);
  const eaten = await packSpin(session, 'eaten');
  await run(await E.settleSpinIx({ referee, spin: eaten.spin, player: player.address }), [referee]);
  assert.equal((await E.fetchPack(rpc, player.address)).left, 0);
  const commitment = await S.commitmentOf(S.randomSeed());
  await run(await E.commitSeedIx({ referee, player: player.address, commitment, nonce: await nextNonce(player) }), [referee]);
  await fails(run(await E.spinFromPackIx({ player: player.address, session: session.address, spinId: E.newDuelId(), playerSeed: S.randomSeed(), commitment }), [session]), /no spins left/i);
  const next = await generateKeyPairSigner();
  await run(await E.buyPackIx({ player, stake: STAKE * 2n, count: 3, session: next.address }), [player]);
  const pack = await E.fetchPack(rpc, player.address);
  assert.deepEqual({ left: pack.left, stake: pack.stake, session: pack.session }, { left: 3, stake: STAKE * 2n, session: next.address });
  await run(await E.closePackIx({ player }), [player]);
  assert.equal((await E.fetchHouse(rpc)).reserved, 0n, 'nothing is left set aside');
});

test('the highest stake is 0.12 SOL', { skip }, async () => {
  const session = await generateKeyPairSigner();
  await fails(run(await E.buyPackIx({ player, stake: 120_000_001n, count: 1, session: session.address }), [player]), /outside the allowed range/i);
  await run(await E.buyPackIx({ player, stake: 120_000_000n, count: 1, session: session.address }), [player]);
  assert.equal((await E.fetchPack(rpc, player.address)).stake, 120_000_000n);
  await run(await E.closePackIx({ player }), [player]);
});
