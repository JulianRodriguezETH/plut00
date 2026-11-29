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
  const ix = await E.createDuelIx({ playerA: wallet, duelId: 7n, stake: 5n });
  const want = createHash('sha256').update('global:create_duel').digest().subarray(0, 8);
  assert.deepEqual([...ix.data.subarray(0, 8)], [...want]);
  assert.equal(ix.data.length, 24);
  assert.equal(new DataView(ix.data.buffer).getBigUint64(8, true), 7n);
  assert.equal(new DataView(ix.data.buffer).getBigUint64(16, true), 5n);
});

test('a duel account decodes, and anything else is refused', () => {
  const bytes = new Uint8Array(106);
  bytes.set([126, 229, 210, 60, 177, 135, 124, 224]);
  const v = new DataView(bytes.buffer);
  v.setBigUint64(72, 100_000_000n, true);
  v.setBigUint64(80, 42n, true);
  bytes[88] = 1;
  v.setBigInt64(89, 1700000000n, true);
  v.setBigInt64(97, 1700000100n, true);
  const d = E.decodeDuel(bytes);
  assert.equal(d.stake, 100_000_000n);
  assert.equal(d.duelId, 42n);
  assert.equal(d.state, 'locked');
  assert.equal(d.lockedAt, 1700000100n);
  bytes[0] = 0;
  assert.throws(() => E.decodeDuel(bytes));
  assert.throws(() => E.decodeConfig(new Uint8Array(4)));
});

test('a join sent by the server is signed only if it is exactly a join of this duel by this wallet', async () => {
  const [me, referee, other] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
  const duel = await E.duelAddress(other.address, 1n);
  const join = await E.joinDuelIx({ playerB: me.address, referee: referee.address, duel });
  const ctx = { wallet: me.address, duel, referee: referee.address };
  assert.equal(E.isJoinOf(tx(me.address, [join]), ctx), true);
  assert.equal(E.isJoinOf(tx(me.address, [join, await E.createDuelIx({ playerA: me.address, duelId: 2n, stake: 1n })]), ctx), false, 'an extra instruction');
  assert.equal(E.isJoinOf(tx(other.address, [await E.joinDuelIx({ playerB: me.address, referee: referee.address, duel })]), ctx), false, 'someone else pays');
  assert.equal(E.isJoinOf(tx(me.address, [join]), { ...ctx, duel: other.address }), false, 'another duel');
  assert.equal(E.isJoinOf(tx(me.address, [join]), { ...ctx, referee: other.address }), false, 'another referee');
  const forged = { ...join, programAddress: other.address };
  assert.equal(E.isJoinOf(tx(me.address, [forged]), ctx), false, 'another program');
  assert.equal(E.isJoinOf({ messageBytes: new Uint8Array([1, 2, 3]) }, ctx), false, 'garbage');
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
