// Opens the house of the lucky question (slots) the first time, and puts SOL into it. Run after deploying the
// program and setting its rules (scripts/chain-setup.mjs), with the program's admin:
//
//   ADMIN_KEY=path/to/admin.json FUND_SOL=2 node scripts/house-setup.mjs
//
// FUND_SOL is how much to add (default 0: just open it). A spin needs the house to cover 49 × its stake beyond what
// pending spins already hold, so 2.5 SOL lets a 0.05 SOL spin start. Optional: SOLANA_RPC (default devnet),
// WITHDRAW_SOL to take SOL back out (never what pending spins may need). Prints only public addresses.

import { readFileSync } from 'node:fs';
import { createKeyPairSignerFromBytes, createSolanaRpc, signTransaction } from '@solana/kit';
import * as E from '../lib/escrow.mjs';

const need = (name) => process.env[name] || (console.error(`Set ${name}`), process.exit(1));
const rpc = createSolanaRpc(process.env.SOLANA_RPC || 'https://api.devnet.solana.com');
const admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(need('ADMIN_KEY'), 'utf8'))));
const lamportsOf = (sol) => BigInt(Math.round(Number(sol) * 1e9));

async function run(ix) {
  const tx = await E.buildTransaction(rpc, { feePayer: admin.address, instructions: [ix] });
  return E.sendAndConfirm(rpc, await signTransaction([admin.keyPair], tx));
}

if (!(await E.fetchHouse(rpc))) console.log(`Opened the house: ${await run(await E.openHouseIx({ admin }))}`);
if (Number(process.env.FUND_SOL || 0) > 0) console.log(`Funded it: ${await run(await E.fundHouseIx({ from: admin, amount: lamportsOf(process.env.FUND_SOL) }))}`);
if (Number(process.env.WITHDRAW_SOL || 0) > 0) console.log(`Withdrew: ${await run(await E.withdrawHouseIx({ admin, amount: lamportsOf(process.env.WITHDRAW_SOL) }))}`);
const house = await E.fetchHouse(rpc);
console.log(`  house     ${house.address}`);
console.log(`  holds     ${E.solString(house.lamports)} SOL, of which ${E.solString(house.reserved)} is set aside for spins in play`);
