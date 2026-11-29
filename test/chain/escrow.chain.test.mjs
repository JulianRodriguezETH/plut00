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
/** The chain's clock: the block time of the latest slot. */
const chainNow = async () => BigInt(await rpc.getBlockTime(await rpc.getSlot({ commitment: 'confirmed' }).send()).send());
async function untilChain(t) {
  while (await chainNow() <= t) await wait(500);
}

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

const QUESTION = { id: 'q-test', question: 'Two plus two?', options: ['3', '4', '5', '22'] };
const RIGHT = 1;
const QBYTES = E.questionBytes(QUESTION);
const secrets = new Map();    // duel -> { salt, sessionA, sessionB }

async function openDuel(player, stake = SOL / 10n, floor = stake) {
  const duelId = E.newDuelId();
  const session = await generateKeyPairSigner();
  await run(await E.createDuelIx({ playerA: player, duelId, stake, floor, session: session.address }), [player]);
  const duel = await E.duelAddress(player.address, duelId);
  secrets.set(duel, { sessionA: session });
  return duel;
}
async function join(player, duel, { signer = referee, session, stake, playerA } = {}) {
  // the referee seals the question and signs first, as the match server does, then the player
  session ||= await generateKeyPairSigner();
  const open = await E.fetchDuel(rpc, duel);
  const salt = E.newSalt();
  const seal = await E.sealOf(duel, salt, RIGHT, QBYTES);
  const ix = await E.joinDuelIx({ playerB: player, playerA: playerA ?? open?.playerA ?? a.address, referee: signer, duel, seal, stake: stake ?? open?.stake ?? 0n, session: session.address });
  const tx = await E.buildTransaction(rpc, { feePayer: player.address, instructions: [ix] });
  const half = await partiallySignTransaction([signer.keyPair], tx);
  const signature = await E.sendAndConfirm(rpc, await signTransaction([player.keyPair], half));
  Object.assign(secrets.get(duel) ?? secrets.set(duel, {}).get(duel), { salt, sessionB: session });    // only a join that went through seals anything
  return signature;
}
const openQ = async (duel, signer = referee, question = QBYTES) => run(await E.openQuestionIx({ referee: signer, duel, question }), [signer]);
const answer = (duel, session, index) => run(E.answerIx({ session: session.address, duel, index }), [session]);
const settleIx = (duel, over = {}) => E.settleIx({ referee, duel, playerA: a.address, playerB: b.address, treasury: treasury.address, salt: secrets.get(duel).salt, right: RIGHT, ...over });

/** A duel between a and b, locked and with its question open. */
async function asking() {
  const duel = await openDuel(a);
  await join(b, duel);
  await openQ(duel);
  return duel;
}

let lockedForExpiry;          // a duel locked early in the run, expired at the end
let askingForExpiry;          // a duel asked early in the run and never settled, expired at the end
let openForExpiry;            // a duel left open early in the run, expired at the end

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

test('a duel holds both stakes, funds both session keys, and can only be joined with the referee', { skip }, async () => {
  await fails(openDuel(a, SOL / 1000n), /outside the allowed range/i);
  await fails(openDuel(a, 2n * SOL), /outside the allowed range/i);
  const duel = await openDuel(a);
  let d = await E.fetchDuel(rpc, duel);
  assert.equal(d.state, 'open');
  assert.equal(d.playerA, a.address);
  assert.equal(d.sessionA, secrets.get(duel).sessionA.address);
  assert.equal(await balance(d.sessionA), E.SESSION_LAMPORTS, 'player A funded the session key');
  await fails(join(b, duel, { signer: stranger }), /referee/i);
  await fails(join(a, duel), /themselves/i);
  await fails(join(b, duel, { session: secrets.get(duel).sessionA }), /session/i);
  await fails(join(b, duel, { session: b }), /session/i);
  await join(b, duel);
  d = await E.fetchDuel(rpc, duel);
  assert.equal(d.state, 'locked');
  assert.equal(d.playerB, b.address);
  assert.equal(await balance(d.sessionB), E.SESSION_LAMPORTS);
  assert.equal(d.lamports - 2n * d.stake, await rpc.getMinimumBalanceForRentExemption(BigInt(E.DUEL_SIZE)).send(), 'the account holds the two stakes and its rent');
  await fails(join(stranger, duel), /right state/i);
  lockedForExpiry = duel;
  openForExpiry = await openDuel(a);
});

test('a rival with less plays for less, down to the floor player A chose, and A gets the difference back at once', { skip }, async () => {
  await fails(openDuel(a, SOL / 10n, SOL / 5n), /outside the allowed range/i);                   // a floor above the stake
  await fails(openDuel(a, SOL / 10n, SOL / 1000n), /outside the allowed range/i);                // a floor below the minimum
  const duel = await openDuel(a, SOL / 4n, SOL / 20n);                                           // 0.25, or down to 0.05
  assert.equal((await E.fetchDuel(rpc, duel)).floor, SOL / 20n);
  await fails(join(b, duel, { stake: SOL / 100n }), /outside the allowed range/i);              // under the floor
  await fails(join(b, duel, { stake: SOL / 2n }), /outside the allowed range/i);                // over the stake
  await fails(join(b, duel, { stake: SOL / 10n, playerA: stranger.address }), /player/i);       // the difference goes to A only
  const before = await balance(a);
  await join(b, duel, { stake: SOL / 10n });
  const d = await E.fetchDuel(rpc, duel);
  assert.equal(d.stake, SOL / 10n, 'the duel is now for 0.1 each');
  assert.equal(await balance(a), before + (SOL / 4n - SOL / 10n), 'A got 0.15 back as B joined');
  assert.equal(d.lamports - 2n * d.stake, await rpc.getMinimumBalanceForRentExemption(BigInt(E.DUEL_SIZE)).send());
  await run(await E.settleIx({ referee, duel, playerA: a.address, playerB: b.address, treasury: treasury.address }), [referee]);   // never asked: a tie
});

test('the referee can never be one of the players', { skip }, async () => {
  await fails(openDuel(referee), /referee cannot play/i);
  const duel = await openDuel(a);
  await fails(join(referee, duel), /referee cannot play/i);
  await run(await E.cancelIx({ signer: a, playerA: a.address, duel }), [a]);
});

test('only the referee opens the question, once, and only session keys of the duel answer', { skip }, async () => {
  const duel = await openDuel(a);
  const { sessionA } = secrets.get(duel);
  await fails(answer(duel, sessionA, 0), /right state/i);                                        // not joined yet
  await join(b, duel);
  await fails(answer(duel, sessionA, 0), /right state/i);                                        // no question yet
  await fails(openQ(duel, stranger), /referee/i);
  await fails(openQ(duel, referee, new Uint8Array(300)), /between 1 and 256/i);
  await openQ(duel);
  await fails(openQ(duel), /right state/i);
  const d = await E.fetchDuel(rpc, duel);
  assert.equal(d.state, 'asking');
  assert.deepEqual(E.readQuestion(d.question), QUESTION);
  const fake = await generateKeyPairSigner();
  await fund(fake, 1n);
  await fails(answer(duel, fake, 1), /not a session key/i);
  await fails(answer(duel, a, 1), /not a session key/i);                                          // not even the player's wallet
  await fails(answer(duel, sessionA, 4), /options are 0 to 3/i);
  askingForExpiry = duel;
});

test('the program pays the first right answer the chain recorded, whatever the referee would rather', { skip, timeout: 60_000 }, async () => {
  const duel = await asking();
  const { sessionA, sessionB } = secrets.get(duel);
  await answer(duel, sessionB, 0);                                                                // B is wrong
  await fails(answer(duel, sessionB, 0), /each tried once/i);
  await fails(answer(duel, sessionB, RIGHT), /too soon/i);                                        // B is locked out for a moment
  await answer(duel, sessionA, RIGHT);                                                            // A is right
  await answer(duel, sessionB, 3).catch(() => {});                                                // too soon or wrong: either way B does not win
  const d = await E.fetchDuel(rpc, duel);
  assert.equal(E.firstRight(d.answers, RIGHT), 'A');

  // the referee cannot change the answer, the question or who gets paid
  await fails(run(await settleIx(duel, { right: 0 }), [referee]), /does not match/i);
  await fails(run(await settleIx(duel, { salt: E.newSalt() }), [referee]), /does not match/i);
  await fails(run(await settleIx(duel, { playerB: stranger.address }), [referee]), /player/i);
  await fails(run(await settleIx(duel, { treasury: stranger.address }), [referee]), /treasury/i);
  await fails(run(await E.settleIx({ referee: stranger, duel, playerA: a.address, playerB: b.address, treasury: treasury.address, salt: secrets.get(duel).salt, right: RIGHT }), [stranger]), /referee/i);

  const before = { a: await balance(a), b: await balance(b), t: await balance(treasury) };
  const signature = await run(await settleIx(duel), [referee]);
  const { fee, payout } = E.payoutOf(d.stake, 500);
  assert.equal(await balance(a), before.a + payout + (d.lamports - 2n * d.stake), 'A gets the pot less 5%, and the account rent');
  assert.equal(await balance(b), before.b);
  assert.equal(await balance(treasury), before.t + fee);
  assert.equal(await E.fetchDuel(rpc, duel), null);
  assert.equal(await E.outcomeOf(rpc, signature), 'A');
  await fails(run(await settleIx(duel), [referee]));                                              // a duel pays once
});

test('when both are right, the one the chain saw first wins', { skip }, async () => {
  const duel = await asking();
  const { sessionA, sessionB } = secrets.get(duel);
  await answer(duel, sessionB, RIGHT);
  await answer(duel, sessionA, RIGHT);
  const before = await balance(b);
  const signature = await run(await settleIx(duel), [referee]);
  assert.equal(await E.outcomeOf(rpc, signature), 'B');
  assert.equal(await balance(b), before + E.payoutOf(SOL / 10n, 500).payout);
});

test('with no right answer it is a tie, but only once the time to answer is over; answers after it are refused', { skip, timeout: 60_000 }, async () => {
  const duel = await asking();
  const { sessionA } = secrets.get(duel);
  await answer(duel, sessionA, 0);
  await fails(run(await settleIx(duel), [referee]), /time is not up/i);
  const d = await E.fetchDuel(rpc, duel);
  await untilChain(d.questionAt + BigInt(E.ANSWER_SECS) + 1n);
  await fails(answer(duel, secrets.get(duel).sessionB, RIGHT), /time to answer is over/i);
  const before = { a: await balance(a), b: await balance(b), t: await balance(treasury) };
  const signature = await run(await settleIx(duel), [referee]);
  assert.equal(await E.outcomeOf(rpc, signature), 'tie');
  assert.equal(await balance(b), before.b + d.stake);
  assert.equal(await balance(a), before.a + d.lamports - d.stake);
  assert.equal(await balance(treasury), before.t);
});

test('a duel whose question never opened can only end as a tie', { skip }, async () => {
  const duel = await openDuel(a);
  await join(b, duel);
  const d = await E.fetchDuel(rpc, duel);
  const before = { a: await balance(a), b: await balance(b) };
  const signature = await run(await E.settleIx({ referee, duel, playerA: a.address, playerB: b.address, treasury: treasury.address }), [referee]);
  assert.equal(await E.outcomeOf(rpc, signature), 'tie');
  assert.equal(await balance(b), before.b + d.stake);
  assert.equal(await balance(a), before.a + d.lamports - d.stake);
});

test('a duel is charged the fee in force when it was opened, whatever changes after', { skip }, async () => {
  const duel = await openDuel(a);
  await run(await E.updateConfigIx({ admin, settings: settings({ feeBps: 1000 }) }), [admin]);
  try {
    await join(b, duel);
    await openQ(duel);
    await answer(duel, secrets.get(duel).sessionA, RIGHT);
    const d = await E.fetchDuel(rpc, duel);
    assert.equal(d.feeBps, 500);
    const before = await balance(treasury);
    await run(await settleIx(duel), [referee]);
    assert.equal(await balance(treasury), before + E.payoutOf(d.stake, 500).fee);
    const fresh = await openDuel(a);
    assert.equal((await E.fetchDuel(rpc, fresh)).feeBps, 1000, 'new duels take the new fee');
    await run(await E.cancelIx({ signer: a, playerA: a.address, duel: fresh }), [a]);
  } finally {
    await run(await E.updateConfigIx({ admin, settings: settings() }), [admin]);
  }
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

test('past the time limit anyone returns both stakes, asked or not; not before', { skip, timeout: 120_000 }, async () => {
  const expire = (duel, who, withB = true) => E.expireIx({ caller: who, duel, playerA: a.address, ...(withB ? { playerB: b.address } : {}) });
  await fails(run(await expire(lockedForExpiry, stranger), [stranger]), /not run out of time/i);
  const last = await E.fetchDuel(rpc, askingForExpiry);
  await untilChain(last.lockedAt + 61n);
  for (const duel of [lockedForExpiry, askingForExpiry]) {
    const d = await E.fetchDuel(rpc, duel);
    const before = { a: await balance(a), b: await balance(b) };
    await run(await expire(duel, stranger), [stranger]);
    assert.equal(await balance(b), before.b + d.stake);
    assert.equal(await balance(a), before.a + d.lamports - d.stake);
    assert.equal(await E.fetchDuel(rpc, duel), null);
  }

  // an open duel left behind: whoever closes it gets the network fee back from it, A the rest
  const open = await E.fetchDuel(rpc, openForExpiry);
  const was = { a: await balance(a), stranger: await balance(stranger) };
  await run(await expire(openForExpiry, stranger, false), [stranger]);
  assert.equal(await balance(stranger), was.stranger, 'the caller is out nothing');
  assert.equal(await balance(a), was.a + open.lamports - E.CLEANUP_LAMPORTS);
});
