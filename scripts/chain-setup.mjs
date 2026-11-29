// Sets the escrow program's rules on chain (first time: initialize; afterwards: update), with the program's upgrade
// authority. Run after deploying the program:
//
//   ADMIN_KEY=path/to/admin.json REFEREE_KEY=path/to/referee.json node scripts/chain-setup.mjs
//
// Optional: SOLANA_RPC (default devnet), TREASURY (default: the admin's address), FEE_BPS (500 = 5%),
// MIN_STAKE / MAX_STAKE in lamports, TIMEOUT_SECS, PAUSED=1.
// Prints only public addresses; the key files are read, never shown.

import { readFileSync } from 'node:fs';
import { createKeyPairSignerFromBytes, createSolanaRpc, signTransaction } from '@solana/kit';
import * as E from '../lib/escrow.mjs';

const keyFrom = async (path) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
const need = (name) => process.env[name] || (console.error(`Set ${name}`), process.exit(1));

const rpc = createSolanaRpc(process.env.SOLANA_RPC || 'https://api.devnet.solana.com');
const admin = await keyFrom(need('ADMIN_KEY'));
const referee = await keyFrom(need('REFEREE_KEY'));
const settings = {
  referee: referee.address,
  treasury: process.env.TREASURY || admin.address,
  feeBps: Number(process.env.FEE_BPS ?? 500),
  minStake: BigInt(process.env.MIN_STAKE ?? 10_000_000n),         // 0.01 SOL
  maxStake: BigInt(process.env.MAX_STAKE ?? 1_000_000_000n),      // 1 SOL
  timeoutSecs: Number(process.env.TIMEOUT_SECS ?? 600),
  paused: process.env.PAUSED === '1',
};

const existing = await E.fetchConfig(rpc);
const ix = await (existing ? E.updateConfigIx : E.initializeIx)({ admin, settings });
const tx = await E.buildTransaction(rpc, { feePayer: admin.address, instructions: [ix] });
const signature = await E.sendAndConfirm(rpc, await signTransaction([admin.keyPair], tx));
const config = await E.fetchConfig(rpc);

console.log(`${existing ? 'Updated' : 'Initialized'} the escrow rules: ${signature}`);
console.log(`  program   ${E.PROGRAM_ID}`);
console.log(`  admin     ${config.admin}`);
console.log(`  referee   ${config.referee}`);
console.log(`  treasury  ${config.treasury}`);
console.log(`  fee       ${config.feeBps / 100}%   stakes ${E.solString(config.minStake)}-${E.solString(config.maxStake)} SOL   time limit ${config.timeoutSecs}s   paused ${config.paused}`);
