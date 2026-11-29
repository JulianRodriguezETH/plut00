// The escrow program on a real Solana validator. Runs only when PLUT00_TEST_RPC points at one that has the program
// loaded with keys/admin.json as its upgrade authority (see chain/README.md):
//   PLUT00_TEST_RPC=http://127.0.0.1:8899 PLUT00_TEST_ADMIN=../chain/keys/admin.json node --test test/chain/

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSolanaRpc, createKeyPairSignerFromBytes, generateKeyPairSigner, lamports, signTransaction, partiallySignTransaction } from '@solana/kit';
import * as E from '../../lib/escrow.mjs';

const RPC = process.env.PLUT00_TEST_RPC;
const skip = !RPC && 'set PLUT00_TEST_RPC to run against a validator';
const SOL = E.LAMPORTS_PER_SOL;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let rpc, admin, referee, treasury, a, b, stranger;
const balance = async (k) => (await rpc.getBalance(k.address ?? k, { commitment: 'confirmed' }).send()).value;

async function fund(signer, sol = 5n) {
  const sig = await rpc.requestAirdrop(signer.address, lamports(sol * SOL), { commitment: 'confirmed' }).send();
  for (let i = 0; i < 60; i++) {
    const { value: [s] } = await rpc.getSignatureStatuses([sig]).send();
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return;
    await wait(300);
  }
  throw new Error('airdrop not confirmed');
}

/** Builds, signs with every signer given (the first pays), sends and confirms. */
async function run(ixs, signers) {
  const tx = await E.buildTransaction(rpc, { feePayer: signers[0].address, instructions: [].concat(ixs) });
  const signed = await signTransaction(signers.map((s) => s.keyPair), tx);
  return E.sendAndConfirm(rpc, signed);
}
const fails = (promise, pattern) => assert.rejects(promise, (e) => {
  const text = `${e.message} ${JSON.stringify(e.context ?? {}, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`;
  return pattern ? pattern.test(text) : true;
});

const settings = (over = {}) => ({
  referee: referee.address, treasury: treasury.address, feeBps: 500,
  minStake: SOL / 100n, maxStake: SOL, timeoutSecs: 60, paused: false, ...over,
});

before(async () => {
  if (skip) return;
  rpc = createSolanaRpc(RPC);
  admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.PLUT00_TEST_ADMIN, 'utf8'))));
  [referee, treasury, a, b, stranger] = await Promise.all(Array.from({ length: 5 }, () => generateKeyPairSigner()));
  await Promise.all([admin, referee, a, b, stranger].map((k) => fund(k)));
});

let lockedForExpiry;          // a duel locked early in the run, expired at the end
let openForExpiry;            // a duel left open early in the run, expired at the end

const QUESTION = { id: 'q-test', question: 'Two plus two?', options: ['3', '4', '5', '22'], answer: 1 };
const reveals = new Map();    // duel -> the reveal sealed into it by join()

test('only the upgrade authority can set the rules, and the fee is capped at 10%', { skip }, async () => {
  await fails(run(await E.initializeIx({ admin: stranger, settings: settings() }), [stranger]));
  await fails(run(await E.initializeIx({ admin, settings: settings({ feeBps: 1001 }) }), [admin]));
  await run(await E.initializeIx({ admin, settings: settings() }), [admin]);
  const config = await E.fetchConfig(rpc);
  assert.equal(config.referee, referee.address);
  assert.equal(config.feeBps, 500);
  await fails(run(await E.initializeIx({ admin, settings: settings() }), [admin]));               // only once
  await fails(run(await E.updateConfigIx({ admin: stranger, settings: settings() }), [stranger]));
});

async function openDuel(player, stake = SOL / 10n) {
  const duelId = E.newDuelId();
  await run(await E.createDuelIx({ playerA: player, duelId, stake }), [player]);
  return E.duelAddress(player.address, duelId);
}
async function join(player, duel, signer = referee) {
  // the referee seals the question and signs first, as the match server does, then the player
  const reveal = E.makeReveal(QUESTION);
  const seal = await E.sealOf(duel, reveal);
  const tx = await E.buildTransaction(rpc, { feePayer: player.address, instructions: [await E.joinDuelIx({ playerB: player, referee: signer, duel, seal })] });
  const half = await partiallySignTransaction([signer.keyPair], tx);
  const signature = await E.sendAndConfirm(rpc, await signTransaction([player.keyPair], half));
  reveals.set(duel, reveal);                                // only a join that went through seals anything
  return signature;
}

test('a duel holds both stakes and can only be joined with the referee', { skip }, async () => {
  await fails(openDuel(a, SOL / 1000n), /outside the allowed range/i);
  await fails(openDuel(a, 2n * SOL), /outside the allowed range/i);
  const duel = await openDuel(a);
  let d = await E.fetchDuel(rpc, duel);
  assert.equal(d.state, 'open');
  assert.equal(d.playerA, a.address);
  await fails(join(b, duel, stranger), /referee/i);
  await fails(join(a, duel), /themselves/i);
  await join(b, duel);
  d = await E.fetchDuel(rpc, duel);
  assert.equal(d.state, 'locked');
  assert.equal(d.playerB, b.address);
  await fails(join(stranger, duel), /right state/i);
  assert.equal(await E.revealMatches({ duel, seal: d.answerSeal, reveal: reveals.get(duel), question: QUESTION, answer: 1 }), true);
  lockedForExpiry = duel;
  openForExpiry = await openDuel(a);
});

test('the referee can never be one of the players', { skip }, async () => {
  await fails(openDuel(referee), /referee cannot play/i);
  const duel = await openDuel(a);
  await fails(join(referee, duel), /referee cannot play/i);
  await run(await E.cancelIx({ signer: a, playerA: a.address, duel }), [a]);
});

test('the referee pays the winner the pot minus 5%, the fee goes to the treasury, and the duel closes', { skip }, async () => {
  const duel = await openDuel(a);
  await join(b, duel);
  const d = await E.fetchDuel(rpc, duel);
  const settle = (signer, over = {}) => E.settleIx({ referee: signer, duel, playerA: a.address, playerB: b.address, treasury: treasury.address, winner: E.WINNER.B, reveal: reveals.get(duel), ...over });

  // a winner cannot be named without the very answer sealed at join time
  await fails(run(await settle(referee, { reveal: new Uint8Array() }), [referee]), /does not match/i);
  await fails(run(await settle(referee, { reveal: E.makeReveal({ ...QUESTION, answer: 2 }) }), [referee]), /does not match/i);
  const tampered = reveals.get(duel).slice(); tampered[32] = 3;
  await fails(run(await settle(referee, { reveal: tampered }), [referee]), /does not match/i);
  await fails(run(await settle(stranger), [stranger]), /referee/i);
  await fails(run(await settle(referee, { treasury: stranger.address }), [referee]), /treasury/i);
  await fails(run(await settle(referee, { playerB: stranger.address }), [referee]), /player/i);
  await fails(run(await settle(referee, { winner: 7 }), [referee]), /0, 1 or 2/);

  const before = { a: await balance(a), b: await balance(b), t: await balance(treasury) };
  await run(await settle(referee), [referee]);
  const { fee, payout } = E.payoutOf(d.stake, 500);
  assert.equal(await balance(b), before.b + payout);
  assert.equal(await balance(treasury), before.t + fee);
  assert.equal(await balance(a), before.a + (d.lamports - 2n * d.stake), 'player A gets the rent back');
  assert.equal(await E.fetchDuel(rpc, duel), null);
  await fails(run(await settle(referee), [referee]));                                             // a duel pays once
});

test('a duel is charged the fee in force when it was opened, whatever changes after', { skip }, async () => {
  const duel = await openDuel(a);
  await run(await E.updateConfigIx({ admin, settings: settings({ feeBps: 1000 }) }), [admin]);
  try {
    await join(b, duel);
    const d = await E.fetchDuel(rpc, duel);
    assert.equal(d.feeBps, 500);
    const before = await balance(treasury);
    await run(await E.settleIx({ referee, duel, playerA: a.address, playerB: b.address, treasury: treasury.address, winner: E.WINNER.A, reveal: reveals.get(duel) }), [referee]);
    assert.equal(await balance(treasury), before + E.payoutOf(d.stake, 500).fee);
    const fresh = await openDuel(a);
    assert.equal((await E.fetchDuel(rpc, fresh)).feeBps, 1000, 'new duels take the new fee');
    await run(await E.cancelIx({ signer: a, playerA: a.address, duel: fresh }), [a]);
  } finally {
    await run(await E.updateConfigIx({ admin, settings: settings() }), [admin]);
  }
});

test('a tie gives each player their own stake back', { skip }, async () => {
  const duel = await openDuel(a);
  await join(b, duel);
  const d = await E.fetchDuel(rpc, duel);
  const before = { a: await balance(a), b: await balance(b), t: await balance(treasury) };
  await run(await E.settleIx({ referee, duel, playerA: a.address, playerB: b.address, treasury: treasury.address, winner: E.WINNER.NONE }), [referee]);
  assert.equal(await balance(b), before.b + d.stake);
  assert.equal(await balance(a), before.a + d.lamports - d.stake);
  assert.equal(await balance(treasury), before.t);
});

test('an open duel can be cancelled by its player or the referee, nobody else, and never once locked', { skip }, async () => {
  const mine = await openDuel(a);
  const lamportsIn = (await E.fetchDuel(rpc, mine)).lamports;
  await fails(run(await E.cancelIx({ signer: stranger, playerA: a.address, duel: mine }), [stranger]), /not allowed/i);
  await fails(run(await E.cancelIx({ signer: a, playerA: stranger.address, duel: mine }), [a]), /player/i);
  const before = { a: await balance(a), referee: await balance(referee) };
  await run(await E.cancelIx({ signer: referee, playerA: a.address, duel: mine }), [referee]);
  assert.equal(await balance(a), before.a + lamportsIn - E.CLEANUP_LAMPORTS, 'A pays the network fee of the cleanup');
  assert.equal(await balance(referee), before.referee, 'so the referee is out nothing');

  const other = await openDuel(a);
  await run(await E.cancelIx({ signer: a, playerA: a.address, duel: other }), [a]);
  assert.equal(await E.fetchDuel(rpc, other), null);

  await fails(run(await E.cancelIx({ signer: a, playerA: a.address, duel: lockedForExpiry }), [a]), /right state/i);
});

test('pausing stops new duels', { skip }, async () => {
  await run(await E.updateConfigIx({ admin, settings: settings({ paused: true }) }), [admin]);
  await fails(openDuel(a), /paused/i);
  await run(await E.updateConfigIx({ admin, settings: settings() }), [admin]);
});

test('past the time limit anyone returns both stakes; not before', { skip, timeout: 120_000 }, async () => {
  const duel = lockedForExpiry;
  const d = await E.fetchDuel(rpc, duel);
  const expire = (who) => E.expireIx({ caller: who, duel, playerA: a.address, playerB: b.address });
  await fails(run(await expire(stranger), [stranger]), /not run out of time/i);
  const now = () => rpc.getBlockTime(0n).send().catch(() => null);      // touch the RPC so the clock moves
  while (BigInt(Math.floor(Date.now() / 1000)) <= d.lockedAt + 66n) { await now(); await wait(2000); }
  const before = { a: await balance(a), b: await balance(b) };
  await run(await expire(stranger), [stranger]);
  assert.equal(await balance(b), before.b + d.stake);
  assert.equal(await balance(a), before.a + d.lamports - d.stake);
  assert.equal(await E.fetchDuel(rpc, duel), null);

  // an open duel left behind: whoever closes it gets the network fee back from it, A the rest
  const open = await E.fetchDuel(rpc, openForExpiry);
  const was = { a: await balance(a), stranger: await balance(stranger) };
  await run(await E.expireIx({ caller: stranger, duel: openForExpiry, playerA: a.address }), [stranger]);
  assert.equal(await balance(stranger), was.stranger, 'the caller is out nothing');
  assert.equal(await balance(a), was.a + open.lamports - E.CLEANUP_LAMPORTS);
});
