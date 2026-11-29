// The escrow client without a validator: byte layouts, the join check, payouts and error wording.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generateKeyPairSigner, compileTransaction, createTransactionMessage, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, blockhash } from '@solana/kit';
import * as E from '../lib/escrow.mjs';
import { explain } from '../lib/chain-match.mjs';

const tx = (feePayer, instructions) => compileTransaction(pipe(
  createTransactionMessage({ version: 0 }),
  (m) => setTransactionMessageFeePayer(feePayer, m),
  (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash('11111111111111111111111111111111'), lastValidBlockHeight: 1n }, m),
  (m) => appendTransactionMessageInstructions(instructions, m),
));

test('instruction names match what Anchor derives', async () => {
  const wallet = (await generateKeyPairSigner()).address;
  const ix = await E.createDuelIx({ playerA: wallet, duelId: 7n, stake: 5n, session: wallet });
  const want = createHash('sha256').update('global:create_duel').digest().subarray(0, 8);
  assert.deepEqual([...ix.data.subarray(0, 8)], [...want]);
  assert.equal(ix.data.length, 32);
  assert.equal(new DataView(ix.data.buffer).getBigUint64(24, true), 5n, 'the floor defaults to the stake');
  assert.equal(new DataView(ix.data.buffer).getBigUint64(8, true), 7n);
  assert.equal(new DataView(ix.data.buffer).getBigUint64(16, true), 5n);
});

test('a duel account decodes, and anything else is refused', () => {
  const bytes = new Uint8Array(E.DUEL_SIZE);
  bytes.set([126, 229, 210, 60, 177, 135, 124, 224]);
  const v = new DataView(bytes.buffer);
  v.setBigUint64(72, 100_000_000n, true);
  v.setBigUint64(80, 42n, true);
  bytes[88] = 1;
  v.setBigInt64(89, 1700000000n, true);
  v.setBigInt64(97, 1700000100n, true);
  v.setUint16(106, 500, true);
  bytes.fill(9, 108, 140);
  v.setBigInt64(204, 1700000200n, true);                       // question_at, after the two session keys
  v.setBigUint64(212, 50_000_000n, true);                      // floor
  const q = new TextEncoder().encode('{"id":"x"}');
  v.setUint32(220, q.length, true);
  bytes.set(q, 224);
  v.setUint32(224 + q.length, 2, true);                        // two answers
  bytes.set([1, 3], 228 + q.length); v.setBigInt64(230 + q.length, 1700000203n, true);
  bytes.set([0, 1], 238 + q.length); v.setBigInt64(240 + q.length, 1700000208n, true);
  const d = E.decodeDuel(bytes);
  assert.equal(d.feeBps, 500);
  assert.deepEqual([...d.answerSeal], Array(32).fill(9));
  assert.equal(d.questionAt, 1700000200n);
  assert.equal(d.floor, 50_000_000n);
  assert.equal(new TextDecoder().decode(d.question), '{"id":"x"}');
  assert.deepEqual(d.answers, [{ by: 1, index: 3, at: 1700000203n }, { by: 0, index: 1, at: 1700000208n }]);
  assert.equal(E.firstRight(d.answers, 1), 'A');
  assert.equal(E.firstRight(d.answers, 3), 'B');
  assert.equal(E.firstRight(d.answers, 2), null);
  assert.equal(d.stake, 100_000_000n);
  assert.equal(d.duelId, 42n);
  assert.equal(d.state, 'locked');
  assert.equal(d.lockedAt, 1700000100n);
  bytes[0] = 0;
  assert.throws(() => E.decodeDuel(bytes));
  assert.throws(() => E.decodeConfig(new Uint8Array(4)));
});

test('a join sent by the server is signed only if it is exactly a join of this duel by this wallet', async () => {
  const [me, referee, other, session] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
  const duel = await E.duelAddress(other.address, 1n);
  const seal = new Uint8Array(32).fill(1);
  const join = await E.joinDuelIx({ playerB: me.address, playerA: other.address, referee: referee.address, duel, seal, stake: 100n, session: session.address });
  const ctx = { wallet: me.address, duel, playerA: other.address, stake: 100n, referee: referee.address, session: session.address };
  assert.equal(E.isJoinOf(tx(me.address, [join]), ctx), true);
  assert.equal(E.isJoinOf(tx(me.address, [join, await E.createDuelIx({ playerA: me.address, duelId: 2n, stake: 1n, session: session.address })]), ctx), false, 'an extra instruction');
  const variant = async (over) => E.joinDuelIx({ playerB: me.address, playerA: other.address, referee: referee.address, duel, seal, stake: 100n, session: session.address, ...over });
  assert.equal(E.isJoinOf(tx(other.address, [await variant({})]), ctx), false, 'someone else pays');
  assert.equal(E.isJoinOf(tx(me.address, [await variant({ session: other.address })]), ctx), false, 'another session key');
  assert.equal(E.isJoinOf(tx(me.address, [await variant({ stake: 101n })]), ctx), false, 'another stake');
  assert.equal(E.isJoinOf(tx(me.address, [await variant({ playerA: referee.address })]), ctx), false, 'refunds someone else');
  await assert.rejects(E.joinDuelIx({ playerB: me.address, referee: referee.address, duel }), /seal/);
  assert.equal(E.isJoinOf(tx(me.address, [join]), { ...ctx, duel: other.address }), false, 'another duel');
  assert.equal(E.isJoinOf(tx(me.address, [join]), { ...ctx, referee: other.address }), false, 'another referee');
  const forged = { ...join, programAddress: (await generateKeyPairSigner()).address };
  assert.equal(E.isJoinOf(tx(me.address, [forged]), ctx), false, 'another program');
  assert.equal(E.isJoinOf({ messageBytes: new Uint8Array([1, 2, 3]) }, ctx), false, 'garbage');
});

test('the seal opens only with the same salt, answer and question, for the same duel', async () => {
  const duel = await E.duelAddress((await generateKeyPairSigner()).address, 3n);
  const q = { id: 'q1', question: 'Capital of Peru?', options: ['Quito', 'Lima', 'La Paz', 'Bogotá'] };
  const question = E.questionBytes(q);
  assert.deepEqual(E.readQuestion(question), q);
  assert.equal(E.readQuestion(new TextEncoder().encode('{"id":"x","question":"?","options":["a"]}')), null, 'not four options');
  assert.equal(E.readQuestion(new Uint8Array([1, 2])), null);
  const salt = E.newSalt();
  const seal = await E.sealOf(duel, salt, 1, question);
  const want = createHash('sha256').update(Buffer.concat([Buffer.from(E.addressBytes(duel)), Buffer.from(salt), Buffer.from([1]), Buffer.from(question)])).digest();
  assert.deepEqual([...seal], [...want], 'sha256(duel address, salt, answer, question), as the program computes it');
  assert.equal(await E.revealMatches({ duel, seal, question, salt, right: 1 }), true);
  assert.equal(await E.revealMatches({ duel, seal, question, salt, right: 2 }), false, 'another answer');
  assert.equal(await E.revealMatches({ duel, seal, question: E.questionBytes({ ...q, options: ['Lima', 'Quito', 'La Paz', 'Bogotá'] }), salt, right: 1 }), false, 'options in another order');
  assert.equal(await E.revealMatches({ duel: await E.duelAddress(duel, 1n), seal, question, salt, right: 1 }), false, 'another duel');
  assert.equal(await E.revealMatches({ duel, seal, question, salt: E.newSalt(), right: 1 }), false, 'another salt');
});

test('payouts match the program: 5% of the pot, rounded down', () => {
  assert.deepEqual(E.payoutOf(100_000_000n, 500), { pot: 200_000_000n, fee: 10_000_000n, payout: 190_000_000n });
  assert.deepEqual(E.payoutOf(3n, 500), { pot: 6n, fee: 0n, payout: 6n });
  assert.equal(E.newDuelId() !== E.newDuelId(), true);
});

test('wallet errors read as plain sentences', () => {
  assert.match(explain(new Error('User rejected the request.')), /declined/);
  assert.match(explain(new Error('Attempt to debit an account but found no record of a prior credit. insufficient lamports')), /Not enough devnet SOL/);
  assert.match(explain(new Error('Blockhash not found')), /expired/);
  assert.match(explain('???'), /did not go through/);
});
