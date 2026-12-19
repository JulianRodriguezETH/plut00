// The referee and the page playing the lucky question, on a real Solana validator (see chain/README.md; run the chain
// test files one after the other: --test-concurrency=1).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSolanaRpc, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, lamports, partiallySignTransaction, signTransaction } from '@solana/kit';
import { io as connect } from 'socket.io-client';
import { startServer } from '../../server/index.mjs';
import { openSlots } from '../../lib/chain-slots.mjs';
import { QUESTIONS } from '../../lib/questions.mjs';
import * as E from '../../lib/escrow.mjs';
import * as S from '../../lib/slots.mjs';

const RPC = process.env.PLUT00_TEST_RPC;
const skip = !RPC && 'set PLUT00_TEST_RPC to run against a validator';
const SOL = E.LAMPORTS_PER_SOL;
const SITE = 'http://localhost:3000';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rightIndex = (q) => { const x = QUESTIONS.find((y) => y.id === q.id); return q.options.indexOf(x.o[x.a]); };

let rpc, admin, referee, server, url;

async function fund(signer, sol = 3n) {
  const sig = await rpc.requestAirdrop(signer.address, lamports(sol * SOL), { commitment: 'confirmed' }).send();
  for (let i = 0; i < 60; i++) {
    const { value: [s] } = await rpc.getSignatureStatuses([sig]).send();
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return;
    await wait(300);
  }
}
async function run(ixs, signers) {
  const tx = await E.buildTransaction(rpc, { feePayer: signers[0].address, instructions: [].concat(ixs) });
  return E.sendAndConfirm(rpc, await signTransaction(signers.map((s) => s.keyPair), tx));
}
const asWallet = (kp) => ({
  address: kp.address,
  signTransaction: async (bytes) => getTransactionEncoder().encode(await partiallySignTransaction([kp.keyPair], getTransactionDecoder().decode(bytes))),
});
const machineFor = (kp) => openSlots({ wallet: asWallet(kp), server: url, rpcUrl: RPC, io: (u, o) => connect(u, { ...o, extraHeaders: { origin: SITE }, forceNew: true }) });

before(async () => {
  if (skip) return;
  rpc = createSolanaRpc(RPC);
  admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.PLUT00_TEST_ADMIN, 'utf8'))));
  const seed = crypto.getRandomValues(new Uint8Array(32));
  referee = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const treasury = await generateKeyPairSigner();
  await Promise.all([fund(admin, 10n), fund(referee)]);
  const settings = { referee: referee.address, treasury: treasury.address, feeBps: 500, minStake: SOL / 100n, maxStake: SOL, timeoutSecs: 60, paused: false };
  const exists = await E.fetchConfig(rpc);
  await run(await (exists ? E.updateConfigIx : E.initializeIx)({ admin, settings }), [admin]);
  if (!(await E.fetchHouse(rpc))) await run(await E.openHouseIx({ admin }), [admin]);
  await run(await E.fundHouseIx({ from: admin, amount: 5n * SOL }), [admin]);
  const secret = JSON.stringify([...seed, ...E.addressBytes(referee.address)]);     // the solana-keygen layout
  server = await startServer({ port: 0, origins: [SITE], rpcUrl: RPC, refereeSecret: secret, sweepEveryMs: 3_600_000 });
  url = `http://localhost:${server.port}`;
});
after(async () => { await server?.close(); });

test('a page plays the lucky question end to end: the chain reads the reels, the right answer is paid', { skip }, async () => {
  const kp = await generateKeyPairSigner();
  await fund(kp);
  const machine = await machineFor(kp);
  let asked = false, kinds = [];
  for (let i = 0; i < 14 && !asked; i++) {
    let question = null;
    const r = await machine.spin(10, { onQuestion: ({ question: q }) => { question = q; machine.pick(rightIndex(q)); } });
    assert.equal(r.error, null);
    assert.equal(r.fair, true, 'the page checked the reels against the commitment, and the question against the reels');
    kinds.push(r.out.kind);
    if (r.out.kind === 'question') {
      asked = true;
      assert.ok(question);
      assert.equal(r.answer, rightIndex(question));
      assert.equal(r.paid, S.payoutOf(10, r.out, true), 'paid stake × prize');
      assert.ok(r.signature);
    } else if (r.out.kind === 'eaten') {
      assert.equal(r.paid, 0);
    } else {
      assert.equal(r.paid, 500);
    }
  }
  assert.ok(asked, `a question came up (saw ${kinds})`);
  machine.close();
});

test('a wrong answer pays nothing, and the page still checks the seal', { skip }, async () => {
  const kp = await generateKeyPairSigner();
  await fund(kp);
  const machine = await machineFor(kp);
  for (let i = 0; i < 14; i++) {
    const r = await machine.spin(10, { onQuestion: ({ question: q }) => machine.pick((rightIndex(q) + 1) % 4) });
    if (r.out.kind !== 'question') continue;
    assert.equal(r.paid, 0);
    assert.equal(r.fair, true);
    break;
  }
  machine.close();
});

test('spins a page never reported are revealed and settled by the sweep, so nothing is left to expire', { skip }, async () => {
  const kp = await generateKeyPairSigner();
  await fund(kp);
  // the page gets a commitment, spins on chain, and then is closed before it tells the referee
  const socket = connect(url, { transports: ['websocket'], extraHeaders: { origin: SITE }, forceNew: true });
  socket.emit('slots:ready', { wallet: kp.address });
  await new Promise((r) => socket.once('slots:committed', r));
  socket.close();
  const seed = await E.fetchSeed(rpc, kp.address);
  const spinId = E.newDuelId();
  const session = await generateKeyPairSigner();
  await run(await E.spinIx({ player: kp, spinId, stake: SOL / 100n, playerSeed: S.randomSeed(), commitment: seed.commitment, session: session.address }), [kp]);
  const spin = await E.spinAddress(kp.address, spinId);
  assert.equal((await E.fetchSpin(rpc, spin)).state, 'rolling');
  await server.sweep();
  for (let i = 0; i < 60 && (await E.fetchSpin(rpc, spin)); i++) await wait(500);
  assert.equal(await E.fetchSpin(rpc, spin), null, 'the sweep closed it');
  assert.equal((await E.fetchHouse(rpc)).reserved, 0n);
});

test('a page buys a pack with one wallet signature and plays its spins without the wallet', { skip }, async () => {
  const kp = await generateKeyPairSigner();
  await fund(kp);
  let signatures = 0;
  const wallet = asWallet(kp);
  const counted = { address: wallet.address, signTransaction: (bytes) => { signatures += 1; return wallet.signTransaction(bytes); } };
  const machine = await openSlots({ wallet: counted, server: url, rpcUrl: RPC, io: (u, o) => connect(u, { ...o, extraHeaders: { origin: SITE }, forceNew: true }) });
  assert.equal(await machine.pack(), null);
  const pack = await machine.buyPack(10, 3);
  assert.deepEqual(pack, { left: 3, stake: 10, playable: true });
  assert.equal(signatures, 1, 'the wallet signed the pack, once');
  for (let i = 3; i > 0; i--) {
    const r = await machine.spin(10, { fromPack: true, onQuestion: ({ question }) => machine.pick(rightIndex(question)) });
    assert.equal(r.error, null);
    assert.equal(r.fair, true);
    if (r.out.kind === 'question') assert.equal(r.paid, S.payoutOf(10, r.out, true));
    const left = await machine.pack();
    assert.equal(left?.left ?? 0, i - 1);
  }
  assert.equal(signatures, 1, 'no spin of the pack asked the wallet');
  // the pack is used up: what its key held went back to the wallet
  const p = await E.fetchPack(rpc, kp.address);
  assert.equal(p.left, 0);
  machine.close();

  // a second pack, cashed out after one spin
  const again = await machineFor(kp);
  await again.buyPack(10, 4);
  await again.spin(10, { fromPack: true, onQuestion: ({ question }) => again.pick(rightIndex(question)) });
  const before = (await rpc.getBalance(kp.address, { commitment: 'confirmed' }).send()).value;
  await again.closePack();
  const after = (await rpc.getBalance(kp.address, { commitment: 'confirmed' }).send()).value;
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(E.SPIN_SIZE)).send();
  assert.ok(after - before >= 3n * (10_000_000n + rent), 'the three spins not played came back');
  assert.equal(await E.fetchPack(rpc, kp.address), null);
  again.close();
});
