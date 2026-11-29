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
  expire: [243, 83, 205, 58, 57, 201, 247, 146],
};
const ACCOUNT = { Config: [155, 12, 170, 224, 30, 250, 204, 130], Duel: [126, 229, 210, 60, 177, 135, 124, 224] };

export const WINNER = { A: 0, B: 1, NONE: 2 };
/** Bytes of a Duel account (8 + Duel::INIT_SPACE). */
export const DUEL_SIZE = 140;
/** What the referee takes back from an open duel it closes for player A: one signature's network fee. */
export const CLEANUP_LAMPORTS = 5_000n;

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

export async function createDuelIx({ playerA, duelId, stake, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(playerA, WS), meta(await configAddress(programId), R), meta(await duelAddress(playerA, duelId, programId), W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.create_duel).u64(duelId).u64(stake).done(),
  };
}

export async function cancelIx({ signer, playerA, duel, programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(signer, WS), meta(playerA, W), meta(await configAddress(programId), R), meta(duel, W)],
    data: new Writer().bytes(IX.cancel).done(),
  };
}

/** `seal` is the 32-byte sealOf(duel, reveal): the question and its answer, fixed before anyone sees them. */
export async function joinDuelIx({ playerB, referee, duel, seal, programId = PROGRAM_ID }) {
  if (!(seal instanceof Uint8Array) || seal.length !== 32) throw new Error('A join needs the 32-byte answer seal');
  return {
    programAddress: programId,
    accounts: [meta(playerB, WS), meta(referee, RS), meta(await configAddress(programId), R), meta(duel, W), meta(SYSTEM_PROGRAM, R)],
    data: new Writer().bytes(IX.join_duel).bytes(seal).done(),
  };
}

/** Naming a winner needs the `reveal` that was sealed at join time; a tie needs none. */
export async function settleIx({ referee, duel, playerA, playerB, treasury, winner, reveal = new Uint8Array(), programId = PROGRAM_ID }) {
  return {
    programAddress: programId,
    accounts: [meta(referee, RS), meta(await configAddress(programId), R), meta(duel, W), meta(playerA, W), meta(playerB, W), meta(treasury, W)],
    data: new Writer().bytes(IX.settle).u8(winner).vec(winner === WINNER.NONE ? new Uint8Array() : reveal).done(),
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

export function decodeDuel(bytes) {
  const r = new Reader(bytes, ACCOUNT.Duel);
  const d = { playerA: r.key(), playerB: r.key(), stake: r.u64(), duelId: r.u64() };
  d.state = r.u8() === 0 ? 'open' : 'locked';
  d.openedAt = r.i64();
  d.lockedAt = r.i64();
  r.u8();                                                     // bump
  d.feeBps = r.u16();
  d.answerSeal = r.take(32);
  return d;
}

// ---------- the sealed answer ----------
//
// When player B joins, the referee writes into the duel sha256(duel address, reveal), where reveal is
// 32 random bytes, the index of the right answer, and the question as the players will see it (JSON). To pay a
// winner it must show the reveal, and the program checks it against the seal. So the right answer, and the order
// of the options, cannot be changed once the duel is joined; and each player can check the reveal themselves.

/** The bytes the referee seals: salt, the right answer's index, then {id, question, options} as JSON. */
export function makeReveal({ id, question, options, answer }, salt = globalThis.crypto.getRandomValues(new Uint8Array(32))) {
  const body = new TextEncoder().encode(JSON.stringify({ id, question, options }));
  return new Writer().bytes(salt).u8(answer).bytes(body).done();
}

/** Undoes makeReveal, or null when the bytes are not one. */
export function readReveal(reveal) {
  try {
    if (!(reveal instanceof Uint8Array) || reveal.length < 34 || reveal.length > 512) return null;
    const { id, question, options } = JSON.parse(new TextDecoder().decode(reveal.subarray(33)));
    if (!Array.isArray(options)) return null;
    return { answer: reveal[32], id, question, options };
  } catch {
    return null;
  }
}

/** sha256(duel address, reveal), as the program computes it. */
export async function sealOf(duel, reveal) {
  const bytes = new Uint8Array(32 + reveal.length);
  bytes.set(addressBytes(duel));
  bytes.set(reveal, 32);
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
}

/**
 * True when `reveal` opens the seal of `duel` and names `answer` as the right answer of the question the player
 * was shown. The check a player makes once the duel is over.
 */
export async function revealMatches({ duel, seal, reveal, question, answer }) {
  const opened = readReveal(reveal);
  if (!opened || !(seal instanceof Uint8Array) || seal.length !== 32) return false;
  const mine = await sealOf(duel, reveal);
  return mine.every((x, i) => x === seal[i])
    && opened.answer === answer
    && (!question || (opened.id === question.id && opened.question === question.question
      && opened.options.length === question.options.length && opened.options.every((o, i) => o === question.options[i])));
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
 * True only when `transaction` does exactly one thing: `wallet` joins `duel` in this program, paying the fee itself,
 * with the referee as the only other signer. Checked before a wallet is asked to sign what the server sent.
 */
export function isJoinOf(transaction, { wallet, duel, referee, programId = PROGRAM_ID }) {
  try {
    const m = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    const keys = m.staticAccounts;
    if (m.instructions.length !== 1 || keys[0] !== toAddress(wallet)) return false;
    if (m.addressTableLookups?.length) return false;
    const [ix] = m.instructions;
    const accounts = (ix.accountIndices || []).map((i) => keys[i]);
    const data = ix.data || new Uint8Array();
    return keys[ix.programAddressIndex] === programId
      && data.length === 40 && IX.join_duel.every((x, i) => data[i] === x)
      && accounts.length === 5 && accounts[0] === toAddress(wallet) && accounts[3] === toAddress(duel)
      && accounts[4] === SYSTEM_PROGRAM && (!referee || accounts[1] === toAddress(referee))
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
