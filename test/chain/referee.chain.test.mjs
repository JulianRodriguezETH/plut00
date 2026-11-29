// The referee and two players, on a real Solana validator. Runs only when PLUT00_TEST_RPC is set (see chain/README.md).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createSolanaRpc, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, lamports, partiallySignTransaction, signTransaction } from '@solana/kit';
import { io as connect } from 'socket.io-client';
import { startServer } from '../../server/index.mjs';
import { createChainMatch } from '../../lib/chain-match.mjs';
import { QUESTIONS } from '../../lib/questions.mjs';
import * as E from '../../lib/escrow.mjs';

const RPC = process.env.PLUT00_TEST_RPC;
const skip = !RPC && 'set PLUT00_TEST_RPC to run against a validator';
const SOL = E.LAMPORTS_PER_SOL;
const SITE = 'http://localhost:3000';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rightIndex = (q) => { const x = QUESTIONS.find((y) => y.id === q.id); return q.options.indexOf(x.o[x.a]); };

let rpc, admin, referee, treasury, server, url;
const balance = async (k) => (await rpc.getBalance(k.address ?? k, { commitment: 'confirmed' }).send()).value;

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

/** A wallet backed by a plain keypair, standing in for Phantom. */
const asWallet = (kp) => ({
  address: kp.address,
  signTransaction: async (bytes) => getTransactionEncoder().encode(await partiallySignTransaction([kp.keyPair], getTransactionDecoder().decode(bytes))),
});

async function player(name) {
  const kp = await generateKeyPairSigner();
  await fund(kp);
  const match = await createChainMatch({ wallet: asWallet(kp), name, server: url, rpcUrl: RPC, io: (u, o) => connect(u, { ...o, extraHeaders: { origin: SITE }, forceNew: true }) });
  const log = [];
  for (const e of ['status', 'waiting', 'found', 'question', 'countdown', 'wrong', 'rival-wrong', 'settling', 'win', 'lose', 'draw', 'refunded', 'failed']) match.on(e, (p) => log.push([e, p]));
  const next = (event, ms = 60_000) => new Promise((resolve, reject) => {
    const started = Date.now();
    const look = () => { const hit = log.find(([e]) => e === event); if (hit) { log.splice(log.indexOf(hit), 1); return resolve(hit[1]); } if (Date.now() - started > ms) return reject(new Error(`${name}: no ${event}; saw ${log.map(([e]) => e)}`)); setTimeout(look, 100); };
    look();
  });
  return { kp, match, log, next };
}

before(async () => {
  if (skip) return;
  rpc = createSolanaRpc(RPC);
  admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.PLUT00_TEST_ADMIN, 'utf8'))));
  const seed = crypto.getRandomValues(new Uint8Array(32));
  referee = await createKeyPairSignerFromPrivateKeyBytes(seed);
  treasury = await generateKeyPairSigner();
  await Promise.all([fund(admin), fund(referee)]);
  const settings = { referee: referee.address, treasury: treasury.address, feeBps: 500, minStake: SOL / 100n, maxStake: SOL, timeoutSecs: 60, paused: false };
  const exists = await E.fetchConfig(rpc);
  await run(await (exists ? E.updateConfigIx : E.initializeIx)({ admin, settings }), [admin]);
  const secret = JSON.stringify([...seed, ...E.addressBytes(referee.address)]);     // the solana-keygen layout
  server = await startServer({ port: 0, origins: [SITE], rpcUrl: RPC, refereeSecret: secret, introMs: 300, roundSeconds: 4, lockMs: 400, verifyForMs: 8000, sweepEveryMs: 3_600_000, abandonedAfterSecs: 0 });
  url = `http://localhost:${server.port}`;
});
after(() => server?.close());

test('two wallets duel: both stakes go in, the winner is paid on chain, the fee goes to the treasury', { skip, timeout: 120_000 }, async () => {
  const a = await player('Ana'), b = await player('Beto');
  const treasuryBefore = await balance(treasury);
  a.match.send('join', { stake: 100 });
  await a.next('waiting');                                  // the deposit was seen on chain
  b.match.send('join', { stake: 100 });
  const [foundA] = await Promise.all([a.next('found'), b.next('found')]);
  assert.match(foundA.opponent.name, /^\w{4}…\w{4}$/, 'rivals are known by their wallet');
  assert.equal(foundA.pot, 200);
  const [qa] = await Promise.all([a.next('question'), b.next('question')]);
  const bBefore = await balance(b.kp);
  b.match.send('answer', rightIndex(qa.question));
  const [win, lose] = await Promise.all([b.next('win'), a.next('lose')]);
  assert.ok(win.signature, 'the payout has a transaction');
  assert.equal(lose.signature, win.signature);
  assert.equal(win.sealed, true, 'the winner checked the answer against the seal on chain');
  assert.equal(lose.sealed, true, 'and so did the loser');
  const { fee, payout } = E.payoutOf(SOL / 10n, 500);
  assert.equal(await balance(b.kp), bBefore + payout, 'the winner receives the pot minus 5%');
  assert.equal(await balance(treasury), treasuryBefore + fee);
  a.match.close(); b.match.close();
});

test('a player who waits and then cancels gets the stake back from chain', { skip, timeout: 90_000 }, async () => {
  const a = await player('Cira');
  const start = await balance(a.kp);
  a.match.send('join', { stake: 50 });
  await a.next('waiting');
  assert.ok(await balance(a.kp) <= start - SOL / 20n, 'the stake left the wallet');
  a.match.send('cancel');
  const r = await a.next('refunded');
  assert.ok(r.signature);
  assert.ok(start - (await balance(a.kp)) < 100_000n, 'only the network fees are gone');
  a.match.close();
});

test('closing the tab while waiting returns the stake too', { skip, timeout: 90_000 }, async () => {
  const a = await player('Dani');
  const start = await balance(a.kp);
  a.match.send('join', { stake: 50 });
  await a.next('waiting');
  a.match.close();
  for (let i = 0; i < 40 && start - (await balance(a.kp)) > 100_000n; i++) await wait(500);
  assert.ok(start - (await balance(a.kp)) < 100_000n);
});

test('leaving in the middle of a duel hands the pot to the rival', { skip, timeout: 120_000 }, async () => {
  const a = await player('Eva'), b = await player('Fito');
  a.match.send('join', { stake: 250 });
  await a.next('waiting');
  b.match.send('join', { stake: 250 });
  await Promise.all([a.next('found'), b.next('found')]);
  const aBefore = await balance(a.kp);
  b.match.close();
  const win = await a.next('win');
  assert.ok(win.signature);
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(E.DUEL_SIZE)).send();
  assert.equal(await balance(a.kp), aBefore + E.payoutOf(SOL / 4n, 500).payout + rent, 'player A also gets the duel account rent back');
  a.match.close();
});

test('a player who claims a deposit that never happened gets nothing', { skip, timeout: 60_000 }, async () => {
  const kp = await generateKeyPairSigner();
  const s = connect(url, { transports: ['websocket'], extraHeaders: { origin: SITE }, forceNew: true, reconnection: false });
  const seen = [];
  s.onAny((e, p) => seen.push([e, p]));
  s.emit('join', { stake: 100, wallet: kp.address, name: 'Liar' });
  await once(s, 'create');
  s.emit('created');                                         // no transaction was ever sent
  await once(s, 'failed');
  assert.ok(!seen.some(([e]) => e === 'waiting'));
  s.emit('join', { stake: 100, wallet: 'not-a-wallet' });
  s.emit('join', { stake: 7, wallet: kp.address });
  await wait(300);
  s.close();
});

test('the sweep returns duels left on chain with nobody waiting', { skip, timeout: 90_000 }, async () => {
  const kp = await generateKeyPairSigner();
  await fund(kp);
  const duelId = E.newDuelId();
  await run(await E.createDuelIx({ playerA: kp, duelId, stake: SOL / 20n }), [kp]);
  const duel = await E.duelAddress(kp.address, duelId);
  assert.ok(await E.fetchDuel(rpc, duel));
  await server.sweep();
  assert.equal(await E.fetchDuel(rpc, duel), null);
});
