// A real duel on devnet against the deployed referee: two keypairs stand in for two players, one wins, and the
// payout is checked on chain. Used after a deploy to see the whole thing work end to end.
//
//   PLAYER_A=a.json PLAYER_B=b.json node scripts/devnet-smoke.mjs
//
// Optional: MATCH_SERVER (default https://plut00-referee.onrender.com), SOLANA_RPC (default devnet),
// ORIGIN (default https://plut00.aeisone.com, must be one the referee allows).

import { readFileSync } from 'node:fs';
import { createKeyPairSignerFromBytes, createSolanaRpc, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from '@solana/kit';
import { io } from 'socket.io-client';
import { createChainMatch, explorer } from '../lib/chain-match.mjs';
import { QUESTIONS } from '../lib/questions.mjs';
import * as E from '../lib/escrow.mjs';

const SERVER = process.env.MATCH_SERVER || 'https://plut00-referee.onrender.com';
const RPC = process.env.SOLANA_RPC || 'https://api.devnet.solana.com';
const ORIGIN = process.env.ORIGIN || 'https://plut00.aeisone.com';
const STAKE = 50;                                          // B's stake; A asks for 0.1 but also plays for less
const rpc = createSolanaRpc(RPC);
const load = async (p) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8'))));
const sol = (l) => (Number(l) / 1e9).toFixed(6);
const balance = async (k) => (await rpc.getBalance(k.address, { commitment: 'confirmed' }).send()).value;

async function player(kp, label) {
  const wallet = {
    address: kp.address,
    signTransaction: async (bytes) => getTransactionEncoder().encode(await partiallySignTransaction([kp.keyPair], getTransactionDecoder().decode(bytes))),
  };
  const match = await createChainMatch({ wallet, name: label, server: SERVER, rpcUrl: RPC, io: (u, o) => io(u, { ...o, extraHeaders: { origin: ORIGIN } }) });
  const seen = [];
  const waiters = [];
  for (const e of ['status', 'waiting', 'found', 'question', 'settling', 'win', 'lose', 'draw', 'refunded', 'failed']) {
    match.on(e, (p) => { seen.push([e, p]); if (e === 'failed') console.log(`  ${label}: failed: ${p.reason}`); waiters.forEach((w) => w()); });
  }
  match.on('offline', () => console.log(`  ${label}: cannot reach ${SERVER}`));
  const next = (event, ms = 120_000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const look = () => {
      const i = seen.findIndex(([e]) => e === event);
      if (i >= 0) return resolve(seen.splice(i, 1)[0][1]);
      if (seen.some(([e]) => e === 'failed')) return reject(new Error(`${label} failed`));
      if (Date.now() - t0 > ms) return reject(new Error(`${label}: no ${event} in ${ms / 1000}s`));
      setTimeout(look, 200);
    };
    look();
  });
  return { kp, match, next };
}

const a = await player(await load(process.env.PLAYER_A), 'A');
const b = await player(await load(process.env.PLAYER_B), 'B');
const before = { a: await balance(a.kp), b: await balance(b.kp) };
console.log(`A ${a.kp.address}  ${sol(before.a)} SOL`);
console.log(`B ${b.kp.address}  ${sol(before.b)} SOL`);

console.log('A puts up 0.1 SOL, and also plays for less…');
a.match.send('join', { stake: 100, floor: 50 });
await a.next('waiting', 180_000);
console.log('  A\'s stake is in the escrow');
console.log(`B joins with ${STAKE / 1000} SOL…`);
b.match.send('join', { stake: STAKE });
const found = await b.next('found', 180_000);
console.log(`  duel on: B faces ${found.opponent.name}, pot ${found.pot / 1000} SOL (A got the other 0.05 back)`);
const { question } = await b.next('question');
const q = QUESTIONS.find((x) => x.id === question.id);
console.log(`  question: ${question.question}`);
b.match.send('answer', question.options.indexOf(q.o[q.a]));
const win = await b.next('win', 120_000);
const lose = await a.next('lose', 120_000).catch(() => ({}));
console.log(`  B wins. Payout: ${explorer(win.signature)}`);
console.log(`  answer sealed on chain before the question: ${win.sealed === true && lose.sealed === true ? 'checked by both players' : 'NOT confirmed'}`);

a.match.close(); b.match.close();
await new Promise((r) => setTimeout(r, 6000));             // the session keys empty back into the players' wallets first
const after = { a: await balance(a.kp), b: await balance(b.kp) };
const { payout } = E.payoutOf(BigInt(STAKE) * 1_000_000n, 500);
console.log(`A ${sol(before.a)} -> ${sol(after.a)}  (${sol(after.a - before.a)})`);
console.log(`B ${sol(before.b)} -> ${sol(after.b)}  (+${sol(after.b - before.b)}; the pot less 5% is ${sol(payout)}, less B's stake and network fees)`);
const ok = after.b - before.b > payout - BigInt(STAKE) * 1_000_000n - 1_000_000n && win.sealed === true && found.pot === 2 * STAKE
  && before.a - after.a < BigInt(STAKE) * 1_000_000n + 1_000_000n;                 // A lost the 0.05 played, not the 0.1 asked
console.log(ok ? '✓ the duel ran end to end on devnet' : '✗ the winner was not paid as expected');
process.exit(ok ? 0 : 1);
