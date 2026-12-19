// The lucky question on a real Solana validator (see test/chain/escrow.chain.test.mjs for how to run it; run the two
// files one after the other: --test-concurrency=1). The test plays the referee, so it can pick server seeds that land
// on each kind of spin: in the game the referee commits its seed before it sees the player's, so it cannot do that.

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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let rpc, admin, referee, treasury, player, stranger;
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
const chainNow = async () => BigInt(await rpc.getBlockTime(await rpc.getSlot({ commitment: 'confirmed' }).send()).send());
async function untilChain(t) { while (await chainNow() <= t) await wait(500); }

const settings = (over = {}) => ({ referee: referee.address, treasury: treasury.address, feeBps: 500, minStake: SOL / 100n, maxStake: SOL, timeoutSecs: 60, paused: false, ...over });

before(async () => {
  if (skip) return;
  rpc = createSolanaRpc(RPC);
  admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.PLUT00_TEST_ADMIN, 'utf8'))));
  [referee, treasury, player, stranger] = await Promise.all(Array.from({ length: 4 }, () => generateKeyPairSigner()));
  await Promise.all([admin, referee, player, stranger].map((k) => fund(k)));
  // the rules may already be set by the duel tests (with their own referee): this file brings its own
  if (await E.fetchConfig(rpc)) await run(await E.updateConfigIx({ admin, settings: settings() }), [admin]);
  else await run(await E.initializeIx({ admin, settings: settings() }), [admin]);
});

const nextNonce = async (who) => ((await E.fetchSeed(rpc, who.address))?.nonce ?? 0n) + 1n;

/** A server seed whose reels, with this player seed and spin, land on `kind`. Only a test can do this. */
async function seedFor(kind, playerSeed, spin) {
  const spinBytes = E.addressBytes(spin);
  for (let i = 0; i < 200_000; i++) {
    const seed = S.randomSeed();
    const out = S.readReels(await S.chanceOf(seed, playerSeed, spinBytes));
    if (out.kind === kind) return { seed, out };
  }
  throw new Error(`no seed found for ${kind}`);
}

/** Commit, spin and (unless told not to) reveal. Returns everything the test needs about the spin. */
async function play(kind, { reveal = true, stake = STAKE } = {}) {
  const spinId = E.newDuelId();
  const spin = await E.spinAddress(player.address, spinId);
  const playerSeed = S.randomSeed();
  const { seed, out } = await seedFor(kind, playerSeed, spin);
  const commitment = await S.commitmentOf(seed);
  await run(await E.commitSeedIx({ referee, player: player.address, commitment, nonce: await nextNonce(player) }), [referee]);
  const session = await generateKeyPairSigner();
  await run(await E.spinIx({ player, spinId, stake, playerSeed, commitment, session: session.address }), [player]);
  const ctx = { spin, spinId, seed, out, playerSeed, session, salt: E.newSalt(), stake };
  if (!reveal) return ctx;
  const chance = await S.chanceOf(seed, playerSeed, E.addressBytes(spin));
  if (out.kind === 'question') {
    ctx.q = S.questionOf(chance, out.theme);
    ctx.qbytes = E.questionBytes(ctx.q);
    const seal = await E.sealOf(spin, ctx.salt, ctx.q.answer, ctx.qbytes);
    await run(await E.revealIx({ referee, spin, serverSeed: seed, question: ctx.qbytes, seal }), [referee]);
  } else {
    await run(await E.revealIx({ referee, spin, serverSeed: seed }), [referee]);
  }
  return ctx;
}

let pendingRoll, pendingAnswer;      // spins left for the expiry test at the end

test('only the admin opens the house; anyone funds it; spins need the house to cover the jackpot', { skip }, async () => {
  await fails(run(await E.openHouseIx({ admin: stranger }), [stranger]), /not allowed/i);
  await run(await E.openHouseIx({ admin }), [admin]);
  await fails(run(await E.openHouseIx({ admin }), [admin]));                                        // only once
  // an empty house cannot take a spin
  const commitment = await S.commitmentOf(S.randomSeed());
  await run(await E.commitSeedIx({ referee, player: player.address, commitment, nonce: await nextNonce(player) }), [referee]);
  const session = await generateKeyPairSigner();
  await fails(run(await E.spinIx({ player, spinId: 1n, stake: STAKE, playerSeed: S.randomSeed(), commitment, session: session.address }), [player]), /house cannot cover/i);
  await run(await E.fundHouseIx({ from: stranger, amount: 3n * SOL }), [stranger]);
  const house = await E.fetchHouse(rpc);
  assert.equal(house.reserved, 0n);
  assert.ok(house.lamports >= 3n * SOL);
});

test('a spin plays only against the commitment the referee made, once, and never as the referee', { skip }, async () => {
  const session = await generateKeyPairSigner();
  const real = await S.commitmentOf(S.randomSeed());
  await fails(run(await E.commitSeedIx({ referee: stranger, player: player.address, commitment: real, nonce: await nextNonce(player) }), [stranger]), /referee/i);
  await fails(run(await E.commitSeedIx({ referee, player: player.address, commitment: real, nonce: (await nextNonce(player)) + 1n }), [referee]), /commitment/i);   // only the next number
  await run(await E.commitSeedIx({ referee, player: player.address, commitment: real, nonce: await nextNonce(player) }), [referee]);
  const other = await S.commitmentOf(S.randomSeed());
  await fails(run(await E.spinIx({ player, spinId: 2n, stake: STAKE, playerSeed: S.randomSeed(), commitment: other, session: session.address }), [player]), /commitment/i);
  await fails(run(await E.spinIx({ player, spinId: 2n, stake: SOL / 1000n, playerSeed: S.randomSeed(), commitment: real, session: session.address }), [player]), /outside the allowed range/i);
  await fails(run(await E.spinIx({ player, spinId: 2n, stake: SOL, playerSeed: S.randomSeed(), commitment: real, session: session.address }), [player]), /outside the allowed range/i);
  await run(await E.spinIx({ player, spinId: 2n, stake: STAKE, playerSeed: S.randomSeed(), commitment: real, session: session.address }), [player]);
  assert.equal(await balance(session), E.SESSION_LAMPORTS, 'the player funded the session key');
  const spin = await E.fetchSpin(rpc, await E.spinAddress(player.address, 2n));
  assert.equal(spin.state, 'rolling');
  assert.equal(spin.stake, STAKE);
  assert.equal(spin.seedNonce, (await E.fetchSeed(rpc, player.address)).nonce, 'the spin records which commitment it used');
  assert.equal((await E.fetchHouse(rpc)).reserved, STAKE * 49n, 'the house sets aside the jackpot');
  // the commitment is used up
  await fails(run(await E.spinIx({ player, spinId: 3n, stake: STAKE, playerSeed: S.randomSeed(), commitment: real, session: session.address }), [player]), /commitment/i);
  // the referee itself cannot play
  await run(await E.commitSeedIx({ referee, player: referee.address, commitment: real, nonce: await nextNonce(referee) }), [referee]);
  await fails(run(await E.spinIx({ player: referee, spinId: 4n, stake: STAKE, playerSeed: S.randomSeed(), commitment: real, session: session.address }), [referee]), /referee cannot play/i);
  pendingRoll = { spin: await E.spinAddress(player.address, 2n), stake: STAKE };        // never revealed: expired at the end
});

test('the reveal must open the commitment, and the program reads the same reels as the page', { skip }, async () => {
  const c = await play('question', { reveal: false });
  await fails(run(await E.revealIx({ referee, spin: c.spin, serverSeed: S.randomSeed(), question: new Uint8Array([1]), seal: new Uint8Array(32).fill(1) }), [referee]), /commitment/i);
  await fails(run(await E.revealIx({ referee: stranger, spin: c.spin, serverSeed: c.seed, question: new Uint8Array([1]), seal: new Uint8Array(32).fill(1) }), [stranger]), /referee/i);
  const chance = await S.chanceOf(c.seed, c.playerSeed, E.addressBytes(c.spin));
  const q = S.questionOf(chance, c.out.theme), qbytes = E.questionBytes(q);
  const seal = await E.sealOf(c.spin, c.salt, q.answer, qbytes);
  await run(await E.revealIx({ referee, spin: c.spin, serverSeed: c.seed, question: qbytes, seal }), [referee]);
  const spin = await E.fetchSpin(rpc, c.spin);
  assert.equal(spin.state, 'asking');
  assert.deepEqual(spin.reels, c.out.reels, 'the program and lib/slots.mjs read the same reels');
  assert.equal(spin.kind, 'question');
  assert.equal(Number(spin.prizeBps), c.out.prize.bps);
  assert.equal(Number(spin.answerSecs), c.out.clock.seconds);
  assert.deepEqual([...spin.serverSeed], [...c.seed], 'the seed stays on chain for anyone to check');
  await fails(run(await E.revealIx({ referee, spin: c.spin, serverSeed: c.seed, question: qbytes, seal }), [referee]), /right state/i);   // once
  // the session key answers, once; nobody else can
  await fails(run(E.pickIx({ session: stranger.address, spin: c.spin, index: q.answer }), [stranger]), /session/i);
  await run(E.pickIx({ session: c.session.address, spin: c.spin, index: q.answer }), [c.session]);
  await fails(run(E.pickIx({ session: c.session.address, spin: c.spin, index: (q.answer + 1) % 4 }), [c.session]), /not a valid answer/i);
  // a right answer pays stake × prize; the stake comes from the spin, the rest from the house
  const before = await balance(player);
  await fails(run(await E.settleSpinIx({ referee, spin: c.spin, player: player.address, salt: c.salt, right: (q.answer + 1) % 4 }), [referee]), /sealed/i);
  const sig = await run(await E.settleSpinIx({ referee, spin: c.spin, player: player.address, salt: c.salt, right: q.answer }), [referee]);
  const paid = BigInt(S.payoutOf(Number(STAKE), c.out, true));
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(E.SPIN_SIZE)).send();
  assert.equal(await balance(player) - before, paid + rent, 'paid stake × prize, and the spin account\'s rent back');
  assert.deepEqual(await E.spinClosedOf(rpc, sig), { kind: 'question', paid });
  assert.equal(await E.fetchSpin(rpc, c.spin), null, 'the spin is closed');
});

test('a wrong answer, or none in time, leaves the stake in the house', { skip }, async () => {
  const wrong = await play('question');
  await run(E.pickIx({ session: wrong.session.address, spin: wrong.spin, index: (wrong.q.answer + 1) % 4 }), [wrong.session]);
  const houseBefore = (await E.fetchHouse(rpc)).lamports;
  const sig = await run(await E.settleSpinIx({ referee, spin: wrong.spin, player: player.address, salt: wrong.salt, right: wrong.q.answer }), [referee]);
  assert.deepEqual(await E.spinClosedOf(rpc, sig), { kind: 'question', paid: 0n });
  assert.equal((await E.fetchHouse(rpc)).lamports - houseBefore, STAKE);

  const silent = await play('question');
  // no answer: the referee can only settle once the clock and the grace are over
  await fails(run(await E.settleSpinIx({ referee, spin: silent.spin, player: player.address, salt: silent.salt, right: silent.q.answer }), [referee]), /not up yet/i);
  const s = await E.fetchSpin(rpc, silent.spin);
  await untilChain(s.questionAt + s.answerSecs + BigInt(S.ANSWER_GRACE_SECS));
  await fails(run(E.pickIx({ session: silent.session.address, spin: silent.spin, index: silent.q.answer }), [silent.session]), /time to answer is over/i);
  const sig2 = await run(await E.settleSpinIx({ referee, spin: silent.spin, player: player.address, salt: silent.salt, right: silent.q.answer }), [referee]);
  assert.deepEqual(await E.spinClosedOf(rpc, sig2), { kind: 'question', paid: 0n });
});

test('three skulls pay × 50 at once; a skull on the prize reel takes the stake, with no question', { skip }, async () => {
  const jack = await play('jackpot');
  assert.equal((await E.fetchSpin(rpc, jack.spin)).state, 'decided');
  const before = await balance(player);
  const sig = await run(await E.settleSpinIx({ referee, spin: jack.spin, player: player.address }), [referee]);
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(E.SPIN_SIZE)).send();
  assert.equal(await balance(player) - before, STAKE * 50n + rent);
  assert.deepEqual(await E.spinClosedOf(rpc, sig), { kind: 'jackpot', paid: STAKE * 50n });

  const eaten = await play('eaten');
  await fails(run(E.pickIx({ session: eaten.session.address, spin: eaten.spin, index: 0 }), [eaten.session]), /right state/i);
  const sig2 = await run(await E.settleSpinIx({ referee, spin: eaten.spin, player: player.address }), [referee]);
  assert.deepEqual(await E.spinClosedOf(rpc, sig2), { kind: 'eaten', paid: 0n });

  // an answer left for the referee never to judge
  pendingAnswer = await play('question');
  await run(E.pickIx({ session: pendingAnswer.session.address, spin: pendingAnswer.spin, index: 0 }), [pendingAnswer.session]);
});

test('the admin cannot withdraw what pending spins may need', { skip }, async () => {
  const house = await E.fetchHouse(rpc);
  const rent = await rpc.getMinimumBalanceForRentExemption(8n + 9n).send();
  const free = house.lamports - rent - house.reserved;
  assert.equal(house.reserved, STAKE * 49n * 2n, 'two spins are still open');
  await fails(run(await E.withdrawHouseIx({ admin, amount: free + 1n }), [admin]), /house cannot cover/i);
  await fails(run(await E.withdrawHouseIx({ admin: stranger, amount: 1n }), [stranger]), /not allowed/i);
  await run(await E.withdrawHouseIx({ admin, amount: SOL / 10n }), [admin]);
});

test('a silent referee never gains: an unshown roll pays the jackpot, an unjudged answer pays as right', { skip }, async () => {
  const s = await E.fetchSpin(rpc, pendingAnswer.spin);
  await fails(run(await E.expireSpinIx({ caller: stranger, spin: pendingRoll.spin, player: player.address }), [stranger]), /not run out of time/i);
  await untilChain(s.createdAt + 60n);
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(E.SPIN_SIZE)).send();
  let before = await balance(player);
  let sig = await run(await E.expireSpinIx({ caller: stranger, spin: pendingRoll.spin, player: player.address }), [stranger]);
  assert.equal(await balance(player) - before, STAKE * 50n + rent);
  assert.deepEqual(await E.spinClosedOf(rpc, sig), { kind: 'jackpot', paid: STAKE * 50n });
  before = await balance(player);
  sig = await run(await E.expireSpinIx({ caller: stranger, spin: pendingAnswer.spin, player: player.address }), [stranger]);
  const paid = BigInt(S.payoutOf(Number(STAKE), pendingAnswer.out, true));
  assert.equal(await balance(player) - before, paid + rent);
  assert.equal((await E.fetchHouse(rpc)).reserved, 0n, 'nothing is left set aside');
});
