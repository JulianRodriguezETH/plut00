// Talks to the Plut00 escrow program on Solana (chain/programs/plut00_escrow). Used by the browser and by the
// match server alike, so it only depends on @solana/kit.
//
// Amounts are lamports (bigint). 1 SOL = 1_000_000_000 lamports.

import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
} from '@solana/kit';

export const PROGRAM_ID = address(process.env.NEXT_PUBLIC_ESCROW_PROGRAM || '6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX');
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const UPGRADEABLE_LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');

export const LAMPORTS_PER_SOL = 1_000_000_000n;

// The first 8 bytes of sha256("global:<name>") and sha256("account:<Name>"), as Anchor lays them out.
const IX = {
  initialize: [175, 175, 109, 31, 13, 152, 155, 237],
  update_config: [29, 158, 252, 191, 10, 83, 219, 99],
  create_duel: [49, 28, 93, 11, 75, 242, 69, 165],
  cancel: [232, 219, 223, 41, 219, 236, 220, 190],
  join_duel: [7, 247, 76, 103, 101, 139, 254, 61],
  settle: [175, 42, 185, 87, 144, 131, 102, 212],
  open_question: [189, 252, 255, 1, 110, 73, 135, 33],
  answer: [72, 214, 44, 32, 53, 222, 9, 244],
  expire: [243, 83, 205, 58, 57, 201, 247, 146],
  open_house: [238, 70, 168, 181, 5, 110, 62, 158],
  withdraw_house: [226, 236, 222, 156, 198, 230, 70, 147],
  commit_seed: [115, 4, 240, 226, 140, 33, 78, 75],
  spin: [87, 64, 120, 10, 25, 224, 122, 93],
  reveal: [9, 35, 59, 190, 167, 249, 76, 115],
  pick: [245, 194, 203, 3, 198, 81, 178, 103],
  settle_spin: [213, 20, 12, 140, 189, 105, 211, 121],
  expire_spin: [225, 250, 218, 150, 175, 108, 220, 169],
  buy_pack: [151, 46, 141, 93, 174, 5, 49, 173],
  spin_from_pack: [20, 227, 60, 226, 25, 195, 138, 54],
  close_pack: [228, 184, 178, 163, 87, 242, 15, 71],
};
const ACCOUNT = {
  Config: [155, 12, 170, 224, 30, 250, 204, 130], Duel: [126, 229, 210, 60, 177, 135, 124, 224],
  House: [21, 145, 94, 109, 254, 199, 210, 151], Seed: [227, 135, 95, 221, 241, 179, 237, 142], SpinAccount: [138, 198, 201, 245, 186, 94, 226, 151],
  Pack: [244, 192, 97, 212, 134, 91, 198, 200],
};
const EVENT = { DuelClosed: [171, 179, 76, 207, 174, 164, 108, 230], SpinClosed: [94, 178, 11, 24, 33, 204, 174, 125] };

/** Bytes of a Duel account (8 + Duel::INIT_SPACE). */
export const DUEL_SIZE = 564;
/** What the referee takes back from an open duel it closes for player A: one signature's network fee. */
export const CLEANUP_LAMPORTS = 5_000n;
/** What each player's page puts in its session key, to exist on chain and pay for its answers. */
export const SESSION_LAMPORTS = 1_000_000n;
/** The program takes answers for this long after the question opens. */
export const ANSWER_SECS = 15;
const NETWORK_FEE = 5_000n;

const addr = getAddressEncoder();
/** The 32 bytes of an address. */
export const addressBytes = (a) => addr.encode(toAddress(a));
const addrOut = getAddressDecoder();
const toAddress = (a) => (typeof a === 'string' ? address(a) : a.address ?? a);

// ---------- byte helpers ----------

class Writer {
  constructor() { this.parts = []; }
  bytes(b) { this.parts.push(Uint8Array.from(b)); return this; }
  u8(n) { return this.bytes([n]); }
  u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return this.bytes(b); }
  vec(b) { return this.u32(b.length).bytes(b); }
  bool(b) { return this.u8(b ? 1 : 0); }
  u16(n) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return this.bytes(b); }
  u64(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return this.bytes(b); }
  i64(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(n), true); return this.bytes(b); }
  key(a) { return this.bytes(addr.encode(toAddress(a))); }
  done() {
    const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of this.parts) { out.set(p, at); at += p.length; }
    return out;
  }
}

class Reader {
  constructor(bytes, discriminator) {
    this.b = bytes; this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.at = 8;
    if (bytes.length < 8 || discriminator.some((x, i) => bytes[i] !== x)) throw new Error('Not a Plut00 escrow account of the expected kind');
  }
  key() { const k = addrOut.decode(this.b.subarray(this.at, this.at + 32)); this.at += 32; return k; }
  take(n) { const out = this.b.slice(this.at, this.at + n); this.at += n; return out; }
  u8() { return this.b[this.at++]; }
  u16() { const n = this.v.getUint16(this.at, true); this.at += 2; return n; }
  u32() { const n = this.v.getUint32(this.at, true); this.at += 4; return n; }
  u64() { const n = this.v.getBigUint64(this.at, true); this.at += 8; return n; }
  i64() { const n = this.v.getBigInt64(this.at, true); this.at += 8; return n; }
}

// ---------- addresses ----------

export async function configAddress(programId = PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: ['config'] });
  return pda;
}

export async function duelAddress(playerA, duelId, programId = PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: ['duel', addr.encode(toAddress(playerA)), new Writer().u64(duelId).done()],
  });
  return pda;
}

async function programDataAddress(programId = PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress: UPGRADEABLE_LOADER, seeds: [addr.encode(programId)] });
  return pda;
}

/** A duel id nobody else is likely to pick: random 64 bits. */
export function newDuelId() {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  return new DataView(b.buffer).getBigUint64(0, true);
}

// ---------- instructions ----------

const meta = (a, role) => ({ address: toAddress(a), role });
const W = AccountRole.WRITABLE, R = AccountRole.READONLY, WS = AccountRole.WRITABLE_SIGNER, RS = AccountRole.READONLY_SIGNER;

function writeSettings(w, s) {
  return w.key(s.referee).key(s.treasury).u16(s.feeBps).u64(s.minStake).u64(s.maxStake).i64(s.timeoutSecs).bool(s.paused);
}

export async function initializeIx({ admin, settings, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(admin, WS), meta(await configAddress(programId), W), meta(programId, R), meta(await programDataAddress(programId), R), meta(SYSTEM_PROGRAM, R)],
    data: writeSettings(new Writer().bytes(IX.initialize), settings).done(),
  };
}

export async function updateConfigIx({ admin, settings, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(admin, RS), meta(await configAddress(programId), W)],
    data: writeSettings(new Writer().bytes(IX.update_config), settings).done(),
  };
}

/**
 * `session` is the address of a key the player's page made for this duel; the program funds it from player A.
 * `floor` is the least player A also plays for, if a rival comes with less (default: the stake itself).
 */
export async function createDuelIx({ playerA, duelId, stake, floor = stake, session, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(playerA, WS), meta(await configAddress(programId), R), meta(await duelAddress(playerA, duelId, programId), W), meta(session, W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.create_duel).u64(duelId).u64(stake).u64(floor).done(),
  };
}

export async function cancelIx({ signer, playerA, duel, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(signer, WS), meta(playerA, W), meta(await configAddress(programId), R), meta(duel, W)],
    data: new Writer().bytes(IX.cancel).done(),
  };
}

/**
 * `seal` is the 32-byte sealOf(...): the question and its right answer, fixed before anyone sees them.
 * `stake` is what player B puts up: A's stake, or less down to A's floor (A gets the difference back).
 */
export async function joinDuelIx({ playerB, playerA, referee, duel, seal, stake, session, programId = PROGRAM_ID }) {
  if (!(seal instanceof Uint8Array) || seal.length !== 32) throw new Error('A join needs the 32-byte answer seal');
  return {
    programAddress: programId,
    accounts: [meta(playerB, WS), meta(referee, RS), meta(await configAddress(programId), R), meta(duel, W), meta(playerA, W), meta(session, W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.join_duel).bytes(seal).u64(stake).done(),
  };
}

/** The referee posts the question, as questionBytes() writes it. */
export async function openQuestionIx({ referee, duel, question, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(referee, RS), meta(await configAddress(programId), R), meta(duel, W)],
    data: new Writer().bytes(IX.open_question).vec(question).done(),
  };
}

/** A player's session key answers option `index` (0 to 3); it also pays the fee. */
export function answerIx({ session, duel, index, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(session, WS), meta(duel, W)],
    data: new Writer().bytes(IX.answer).u8(index).done(),
  };
}

/**
 * The referee reveals the sealed answer; the program finds the winner. For a duel whose question never opened,
 * leave out `salt` and `right`: it can only end as a tie.
 */
export async function settleIx({ referee, duel, playerA, playerB, treasury, salt = new Uint8Array(32), right = 0, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(referee, RS), meta(await configAddress(programId), R), meta(duel, W), meta(playerA, W), meta(playerB, W), meta(treasury, W)],
    data: new Writer().bytes(IX.settle).bytes(salt).u8(right).done(),
  };
}

export async function expireIx({ caller, duel, playerA, playerB = null, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(caller, WS), meta(await configAddress(programId), R), meta(duel, W), meta(playerA, W),
      playerB ? meta(playerB, W) : meta(programId, R)],                     // Anchor reads the program id as "no account"
    data: new Writer().bytes(IX.expire).done(),
  };
}

// ---------- accounts ----------

export function decodeConfig(bytes) {
  const r = new Reader(bytes, ACCOUNT.Config);
  return {
    admin: r.key(), referee: r.key(), treasury: r.key(), feeBps: r.u16(),
    minStake: r.u64(), maxStake: r.u64(), timeoutSecs: r.i64(), paused: r.u8() === 1,
  };
}

const STATES = ['open', 'locked', 'asking'];

export function decodeDuel(bytes) {
  const r = new Reader(bytes, ACCOUNT.Duel);
  const d = { playerA: r.key(), playerB: r.key(), stake: r.u64(), duelId: r.u64() };
  d.state = STATES[r.u8()];
  if (!d.state) throw new Error('Unknown duel state');
  d.openedAt = r.i64();
  d.lockedAt = r.i64();
  r.u8();                                                     // bump
  d.feeBps = r.u16();
  d.answerSeal = r.take(32);
  d.sessionA = r.key();
  d.sessionB = r.key();
  d.questionAt = r.i64();
  d.floor = r.u64();
  d.question = r.take(Math.min(r.u32(), 256));
  const n = Math.min(r.u32(), 8);
  d.answers = Array.from({ length: n }, () => ({ by: r.u8(), index: r.u8(), at: r.i64() }));
  return d;
}

// ---------- the question and its sealed answer ----------
//
// When player B joins, the referee writes into the duel sha256(duel address, salt, right answer, question), where
// salt is 32 random bytes and the question is the JSON {id, question, options} exactly as it will be posted. It then
// posts the question with open_question, the players' session keys answer on chain, and at the end the referee shows
// salt and right answer: the program checks them against the seal and pays the first right answer itself. So
// neither the question, nor the order of its options, nor the right answer can change once the duel is joined, and
// the winner is whoever the chain saw answer right first.

/** The question as the program stores it: {id, question, options} as JSON. */
export function questionBytes({ id, question, options }) {
  return new TextEncoder().encode(JSON.stringify({ id, question, options }));
}

/** The question stored in a duel, or null when it is not a well-formed one. */
export function readQuestion(bytes) {
  try {
    const { id, question, options } = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof id !== 'string' || typeof question !== 'string' || !Array.isArray(options) || options.length !== 4
        || !options.every((o) => typeof o === 'string')) return null;
    return { id: id.slice(0, 40), question: question.slice(0, 240), options: options.map((o) => o.slice(0, 80)) };
  } catch {
    return null;
  }
}

/** sha256(duel address, salt, right answer, question), as the program computes it. */
export async function sealOf(duel, salt, right, question) {
  const bytes = new Uint8Array(32 + 32 + 1 + question.length);
  bytes.set(addressBytes(duel));
  bytes.set(salt, 32);
  bytes[64] = right;
  bytes.set(question, 65);
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
}

/** 32 random bytes. */
export const newSalt = () => globalThis.crypto.getRandomValues(new Uint8Array(32));

/** True when salt and right answer open the seal of this duel and its question. */
export async function revealMatches({ duel, seal, question, salt, right }) {
  if (!(seal instanceof Uint8Array) || seal.length !== 32 || !(salt instanceof Uint8Array) || salt.length !== 32) return false;
  if (!Number.isInteger(right) || right < 0 || right > 3) return false;
  const mine = await sealOf(duel, salt, right, question);
  return mine.every((x, i) => x === seal[i]);
}

/** Who the program will pay, from a duel's recorded answers: 'A', 'B', or null for nobody (yet). */
export function firstRight(answers, right) {
  const hit = answers.find((e) => e.index === right);
  return hit ? (hit.by === 0 ? 'A' : 'B') : null;
}

/** How a settle transaction ended the duel, read from the program's DuelClosed event in its logs. */
export async function outcomeOf(rpc, signature) {
  for (let i = 0; i < 10; i++) {
    const tx = await rpc.getTransaction(signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }).send().catch(() => null);
    const logs = tx?.meta?.logMessages;
    if (logs) {
      for (const line of logs) {
        if (!line.startsWith('Program data: ')) continue;
        const b = base64ToBytes(line.slice(14));
        if (b.length >= 41 && EVENT.DuelClosed.every((x, j) => b[j] === x)) return ['A', 'B', 'tie', 'cancelled', 'expired'][b[40]] ?? null;
      }
      return null;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

/** Sends what is left in a session key back to `to`, keeping nothing. Returns the signature, or null if empty. */
export async function emptySession(rpc, session, to) {
  const { value } = await rpc.getBalance(session.address, { commitment: 'confirmed' }).send();
  if (value <= NETWORK_FEE) return null;
  const ix = {
    programAddress: SYSTEM_PROGRAM,
    accounts: [meta(session.address, WS), meta(to, W)],
    data: new Writer().u32(2).u64(value - NETWORK_FEE).done(),            // SystemProgram::Transfer
  };
  const tx = await buildTransaction(rpc, { feePayer: session.address, instructions: [ix] });
  return sendAndConfirm(rpc, await signTransaction([session.keyPair], tx));
}

const base64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function fetchAccount(rpc, account) {
  const { value } = await rpc.getAccountInfo(toAddress(account), { encoding: 'base64', commitment: 'confirmed' }).send();
  if (!value) return null;
  return { owner: value.owner, lamports: value.lamports, data: base64ToBytes(value.data[0]) };
}

export async function fetchConfig(rpc, programId = PROGRAM_ID) {
  const acc = await fetchAccount(rpc, await configAddress(programId));
  if (!acc || acc.owner !== programId) return null;
  return decodeConfig(acc.data);
}

/** The duel, or null when it does not exist (never created, or already paid out and closed). */
export async function fetchDuel(rpc, duel, programId = PROGRAM_ID) {
  const acc = await fetchAccount(rpc, duel);
  if (!acc || acc.owner !== programId) return null;
  return { ...decodeDuel(acc.data), address: toAddress(duel), lamports: BigInt(acc.lamports) };
}

// ---------- transactions ----------

/** Builds an unsigned transaction. `feePayer` is an address; signatures are added later. */
export async function buildTransaction(rpc, { feePayer, instructions }) {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(toAddress(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return compileTransaction(message);
}

/** Sends a fully signed transaction and waits until it is confirmed. Returns its signature. */
export async function sendAndConfirm(rpc, transaction, { timeoutMs = 60_000 } = {}) {
  const signature = getSignatureFromTransaction(transaction);
  await rpc.sendTransaction(getBase64EncodedWireTransaction(transaction), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { value: [status] } = await rpc.getSignatureStatuses([signature]).send();
    if (status?.err) throw Object.assign(new Error(`Transaction failed: ${JSON.stringify(status.err, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`), { signature });
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) return signature;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw Object.assign(new Error('Transaction was not confirmed in time'), { signature });
}

/**
 * True only when `transaction` does exactly one thing: `wallet` joins `duel` (whose player A is `playerA`) in this
 * program for `stake` lamports with its own `session` key, paying the fee itself, with the referee as the only other
 * signer. Checked before a wallet is asked to sign what the server sent.
 */
export function isJoinOf(transaction, { wallet, duel, playerA, stake, referee, session, programId = PROGRAM_ID }) {
  try {
    const m = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    const keys = m.staticAccounts;
    if (m.instructions.length !== 1 || keys[0] !== toAddress(wallet)) return false;
    if (m.addressTableLookups?.length) return false;
    const [ix] = m.instructions;
    const accounts = (ix.accountIndices || []).map((i) => keys[i]);
    const data = ix.data || new Uint8Array();
    return keys[ix.programAddressIndex] === programId
      && data.length === 48 && IX.join_duel.every((x, i) => data[i] === x)
      && new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(40, true) === BigInt(stake)
      && accounts.length === 7 && accounts[0] === toAddress(wallet) && accounts[3] === toAddress(duel)
      && accounts[4] === toAddress(playerA) && accounts[5] === toAddress(session) && accounts[6] === SYSTEM_PROGRAM
      && (!referee || accounts[1] === toAddress(referee))
      && m.header.numSignerAccounts === 2;
  } catch {
    return false;
  }
}

/** What each side gets, in lamports, with the program's own rounding. */
export function payoutOf(stake, feeBps) {
  const pot = BigInt(stake) * 2n;
  const fee = (pot * BigInt(feeBps)) / 10_000n;
  return { pot, fee, payout: pot - fee };
}

export const solString = (lamports, digits = 3) => (Number(lamports) / 1e9).toFixed(digits);

// ---------- the lucky question (slots) ----------
//
// One player against the house. The referee commits sha256(server seed) into the player's Seed account; the player
// spins against that commitment with a seed of their own; the referee reveals its seed and the program reads the
// reels from sha256(server seed, player seed, spin address) (lib/slots.mjs reads them the same way). If they ask
// a question, the referee posts it with sealOf(spin, salt, right, question), the session key picks once, and
// settle_spin pays from the house. The program never lets the referee gain by staying silent (see expire_spin).

/** Bytes of a Spin account (8 + SpinAccount::INIT_SPACE). */
export const SPIN_SIZE = 8 + 32 + 32 + 8 + 8 + 1 + 32 + 8 + 32 + 32 + 8 + 3 + 1 + 8 + 8 + 4 + 256 + 32 + 8 + 1 + 8 + 1;
export const NO_PICK = 255;
const SPIN_STATES = ['rolling', 'asking', 'decided'];
export const SPIN_KINDS = ['question', 'eaten', 'jackpot'];

export async function houseAddress(programId = PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: ['house'] });
  return pda;
}
export async function seedAddress(player, programId = PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: ['seed', addr.encode(toAddress(player))] });
  return pda;
}
export async function packAddress(player, programId = PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: ['pack', addr.encode(toAddress(player))] });
  return pda;
}
export async function spinAddress(player, spinId, programId = PROGRAM_ID) {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: ['spin', addr.encode(toAddress(player)), new Writer().u64(spinId).done()] });
  return pda;
}

export async function openHouseIx({ admin, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(admin, WS), meta(await configAddress(programId), R), meta(await houseAddress(programId), W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.open_house).done(),
  };
}

export async function withdrawHouseIx({ admin, amount, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(admin, WS), meta(await configAddress(programId), R), meta(await houseAddress(programId), W)],
    data: new Writer().bytes(IX.withdraw_house).u64(amount).done(),
  };
}

/** A plain SOL transfer into the house (anyone can fund it). */
export async function fundHouseIx({ from, amount, programId = PROGRAM_ID }) {
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [meta(from, WS), meta(await houseAddress(programId), W)],
    data: new Writer().u32(2).u64(amount).done(),
  };
}

/** The referee commits sha256(server seed) for `player`'s next spin; `nonce` is the player's next commitment number. */
export async function commitSeedIx({ referee, player, commitment, nonce, programId = PROGRAM_ID }) {
  if (!(commitment instanceof Uint8Array) || commitment.length !== 32) throw new Error('A commitment is 32 bytes');
  return {
    programAddress: programId,
    accounts: [meta(referee, WS), meta(await configAddress(programId), R), meta(player, R), meta(await seedAddress(player, programId), W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.commit_seed).bytes(commitment).u64(nonce).done(),
  };
}

/** The player spins for `stake` lamports against `commitment`, adding `playerSeed`; `session` answers later. */
export async function spinIx({ player, spinId, stake, playerSeed, commitment, session, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(player, WS), meta(await configAddress(programId), R), meta(await seedAddress(player, programId), W), meta(await houseAddress(programId), W),
      meta(await spinAddress(player, spinId, programId), W), meta(session, W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.spin).u64(spinId).u64(stake).bytes(playerSeed).bytes(commitment).done(),
  };
}

/** Spins bought ahead: `count` spins at `stake` lamports, paid by the wallet once; `session` will play them. */
export async function buyPackIx({ player, stake, count, session, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(player, WS), meta(await configAddress(programId), R), meta(await packAddress(player, programId), W), meta(session, W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.buy_pack).u64(stake).u16(count).done(),
  };
}

/** One of the pack's spins, signed by its session key (no wallet). */
export async function spinFromPackIx({ player, session, spinId, playerSeed, commitment, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(session, WS), meta(await configAddress(programId), R), meta(await packAddress(player, programId), W), meta(await seedAddress(player, programId), W),
      meta(await houseAddress(programId), W), meta(await spinAddress(player, spinId, programId), W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.spin_from_pack).u64(spinId).bytes(playerSeed).bytes(commitment).done(),
  };
}

/** The player takes back the spins left in their pack. */
export async function closePackIx({ player, programId = PROGRAM_ID }) {
  return { programAddress: programId, accounts: [meta(player, WS), meta(await packAddress(player, programId), W)], data: new Writer().bytes(IX.close_pack).done() };
}

/** The referee shows its seed; with a question, it posts it (questionBytes) and its seal. */
export async function revealIx({ referee, spin, serverSeed, question = new Uint8Array(), seal = new Uint8Array(32), programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(referee, RS), meta(await configAddress(programId), R), meta(spin, W)],
    data: new Writer().bytes(IX.reveal).bytes(serverSeed).vec(question).bytes(seal).done(),
  };
}

export function pickIx({ session, spin, index, programId = PROGRAM_ID }) {
  return { programAddress: programId, accounts: [meta(session, WS), meta(spin, W)], data: new Writer().bytes(IX.pick).u8(index).done() };
}

export async function settleSpinIx({ referee, spin, player, salt = new Uint8Array(32), right = 0, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(referee, RS), meta(await configAddress(programId), R), meta(spin, W), meta(await houseAddress(programId), W), meta(player, W)],
    data: new Writer().bytes(IX.settle_spin).bytes(salt).u8(right).done(),
  };
}

export async function expireSpinIx({ caller, spin, player, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(caller, WS), meta(await configAddress(programId), R), meta(spin, W), meta(await houseAddress(programId), W), meta(player, W)],
    data: new Writer().bytes(IX.expire_spin).done(),
  };
}

export function decodeHouse(bytes) {
  const r = new Reader(bytes, ACCOUNT.House);
  return { reserved: r.u64() };
}

export function decodeSeed(bytes) {
  const r = new Reader(bytes, ACCOUNT.Seed);
  return { player: r.key(), commitment: r.take(32), nonce: r.u64() };
}

export function decodePack(bytes) {
  const r = new Reader(bytes, ACCOUNT.Pack);
  return { player: r.key(), session: r.key(), stake: r.u64(), left: r.u16() };
}

export function decodeSpin(bytes) {
  const r = new Reader(bytes, ACCOUNT.SpinAccount);
  const s = { player: r.key(), session: r.key(), stake: r.u64(), spinId: r.u64() };
  s.state = SPIN_STATES[r.u8()];
  if (!s.state) throw new Error('Unknown spin state');
  s.commitment = r.take(32);
  s.seedNonce = r.u64();
  s.playerSeed = r.take(32);
  s.serverSeed = r.take(32);
  s.createdAt = r.i64();
  s.reels = [...r.take(3)];
  s.kind = SPIN_KINDS[r.u8()] ?? 'question';
  s.prizeBps = r.u64();
  s.answerSecs = r.i64();
  s.question = r.take(Math.min(r.u32(), 256));
  s.answerSeal = r.take(32);
  s.questionAt = r.i64();
  s.choice = r.u8();
  s.chosenAt = r.i64();
  return s;
}

export async function fetchHouse(rpc, programId = PROGRAM_ID) {
  const where = await houseAddress(programId);
  const acc = await fetchAccount(rpc, where);
  if (!acc || acc.owner !== programId) return null;
  return { ...decodeHouse(acc.data), address: where, lamports: BigInt(acc.lamports) };
}

export async function fetchSeed(rpc, player, programId = PROGRAM_ID) {
  const acc = await fetchAccount(rpc, await seedAddress(player, programId));
  if (!acc || acc.owner !== programId) return null;
  return decodeSeed(acc.data);
}

/** The wallet's pack, or null when it has none. */
export async function fetchPack(rpc, player, programId = PROGRAM_ID) {
  const acc = await fetchAccount(rpc, await packAddress(player, programId));
  if (!acc || acc.owner !== programId) return null;
  return { ...decodePack(acc.data), lamports: BigInt(acc.lamports) };
}

/** The spin, or null when it does not exist (never made, or already paid and closed). */
export async function fetchSpin(rpc, spin, programId = PROGRAM_ID) {
  const acc = await fetchAccount(rpc, spin);
  if (!acc || acc.owner !== programId) return null;
  return { ...decodeSpin(acc.data), address: toAddress(spin), lamports: BigInt(acc.lamports) };
}

/** How a settle_spin or expire_spin ended, from the program's SpinClosed event: { kind, paid } or null. */
export async function spinClosedOf(rpc, signature) {
  for (let i = 0; i < 10; i++) {
    const tx = await rpc.getTransaction(signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }).send().catch(() => null);
    const logs = tx?.meta?.logMessages;
    if (logs) {
      for (const line of logs) {
        if (!line.startsWith('Program data: ')) continue;
        const b = base64ToBytes(line.slice(14));
        if (b.length >= 49 && EVENT.SpinClosed.every((x, j) => b[j] === x)) {
          return { kind: SPIN_KINDS[b[40]] ?? null, paid: new DataView(b.buffer, b.byteOffset).getBigUint64(41, true) };
        }
      }
      return null;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}
