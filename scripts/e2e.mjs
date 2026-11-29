// Plays the built game in a real browser against a local Solana validator: two wallets duel through the referee,
// the winner is paid on chain, a waiting stake is returned, and the page stays clean on a phone.
// Needs Playwright (`npm i -D playwright && npx playwright install chromium`) and a validator with the escrow program
// (see chain/README.md):
//   PLUT00_TEST_RPC=http://127.0.0.1:8899 PLUT00_TEST_ADMIN=chain/keys/admin.json node scripts/e2e.mjs

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createSolanaRpc, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, lamports, partiallySignTransaction, signTransaction } from '@solana/kit';
import { startServer } from '../server/index.mjs';
import { QUESTIONS } from '../lib/questions.mjs';
import * as E from '../lib/escrow.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = new URL('..', import.meta.url).pathname;
const SITE_PORT = 3410, MATCH_PORT = 4410;
const SITE = `http://localhost:${SITE_PORT}`;
const RPC = process.env.PLUT00_TEST_RPC;
if (!RPC || !process.env.PLUT00_TEST_ADMIN) { console.error('Set PLUT00_TEST_RPC and PLUT00_TEST_ADMIN (see chain/README.md)'); process.exit(1); }

const passed = [];
const ok = (name) => { passed.push(name); console.log(`  ok  ${name}`); };
const rightText = (id) => { const q = QUESTIONS.find((x) => x.id === id); return q.o[q.a]; };
const outcome = (page) => page.getByTestId('outcome').innerText();
const rpc = createSolanaRpc(RPC);
const balanceOf = async (k) => (await rpc.getBalance(k.address, { commitment: 'confirmed' }).send()).value;

async function fund(k) {
  const sig = await rpc.requestAirdrop(k.address, lamports(3n * E.LAMPORTS_PER_SOL), { commitment: 'confirmed' }).send();
  for (let i = 0; i < 60; i++) { const { value: [s] } = await rpc.getSignatureStatuses([sig]).send(); if (s?.confirmationStatus) return; await new Promise((r) => setTimeout(r, 300)); }
}

function watch(page, problems) {
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
}

/** A browser with a stand-in for Phantom: a Wallet Standard wallet whose signing happens here, with a test keypair. */
async function playerPage(browser, problems, viewport = { width: 1100, height: 800 }) {
  const kp = await generateKeyPairSigner();
  await fund(kp);
  const ctx = await browser.newContext({ viewport });
  await ctx.exposeBinding('__plut00TestSign', async (_, bytes) => [...getTransactionEncoder().encode(await partiallySignTransaction([kp.keyPair], getTransactionDecoder().decode(Uint8Array.from(bytes))))]);
  await ctx.addInitScript(({ address, publicKey }) => {
    const account = { address, publicKey: Uint8Array.from(publicKey), chains: ['solana:devnet'], features: ['solana:signTransaction'] };
    const wallet = {
      version: '1.0.0', name: 'Test Wallet', chains: ['solana:devnet'], accounts: [account],
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxIDEiLz4=',
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
        'standard:events': { version: '1.0.0', on: () => () => {} },
        'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0],
          signTransaction: async ({ transaction }) => [{ signedTransaction: Uint8Array.from(await window.__plut00TestSign([...transaction])) }] },
      },
    };
    const register = ({ register: r }) => r(wallet);
    window.addEventListener('wallet-standard:app-ready', ({ detail }) => register(detail));
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
  }, { address: kp.address, publicKey: [...E.addressBytes(kp.address)] });
  const page = await ctx.newPage();
  watch(page, problems);
  await page.goto(SITE, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
  await page.waitForSelector('[data-testid=balance]');
  await page.waitForFunction(() => Number(document.querySelector('[data-testid=balance]').innerText) > 0);
  return { page, kp };
}

async function answerRight(page) {
  await page.waitForSelector('.answer');
  const id = await page.locator('.question').getAttribute('data-question');
  await page.locator('.answer', { hasText: rightText(id) }).first().click();
}

// the escrow's rules, with a referee made for this run
const admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.PLUT00_TEST_ADMIN, 'utf8'))));
const seed = crypto.getRandomValues(new Uint8Array(32));
const referee = await createKeyPairSignerFromPrivateKeyBytes(seed);
const treasury = await generateKeyPairSigner();
await Promise.all([fund(admin), fund(referee)]);
const settings = { referee: referee.address, treasury: treasury.address, feeBps: 500, minStake: E.LAMPORTS_PER_SOL / 100n, maxStake: E.LAMPORTS_PER_SOL, timeoutSecs: 300, paused: false };
const cfgTx = await E.buildTransaction(rpc, { feePayer: admin.address, instructions: [await ((await E.fetchConfig(rpc)) ? E.updateConfigIx : E.initializeIx)({ admin, settings })] });
await E.sendAndConfirm(rpc, await signTransaction([admin.keyPair], cfgTx));

execFileSync('npm', ['run', 'build'], { cwd: ROOT, env: { ...process.env, NEXT_PUBLIC_MATCH_SERVER: `http://localhost:${MATCH_PORT}`, NEXT_PUBLIC_SOLANA_RPC: RPC }, stdio: 'pipe' });
const preview = spawn('node', ['scripts/preview.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(SITE_PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
await once(preview.stdout, 'data');
const server = await startServer({ port: MATCH_PORT, origins: [SITE], rpcUrl: RPC, refereeSecret: JSON.stringify([...seed, ...E.addressBytes(referee.address)]), sweepEveryMs: 3_600_000 });
const browser = await chromium.launch();

try {
  const problems = [];

  // a first visit, with no wallet in the browser
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    watch(page, problems);
    await page.goto(SITE, { waitUntil: 'networkidle' });
    assert.match(await page.locator('.home').innerText(), /Open in Phantom/);
    const link = await page.getByRole('link', { name: 'Open in Phantom' }).getAttribute('href');
    assert.ok(link.startsWith('https://phantom.com/ul/browse/' + encodeURIComponent(SITE)), 'the button opens this page inside Phantom');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no sideways scroll');
    const outside = await page.evaluate((allowed) => performance.getEntriesByType('resource').map((r) => new URL(r.name).origin).filter((o) => !allowed.includes(o)), [SITE, new URL(RPC).origin, `http://localhost:${MATCH_PORT}`]);
    assert.deepEqual(outside, [], 'nothing is fetched from anywhere else');
    await ctx.close();
    ok('a phone with no wallet can open the page in its wallet app; nothing loads from outside');
  }

  const ana = await playerPage(browser, problems);
  const beto = await playerPage(browser, problems);
  const before = await balanceOf(beto.kp);
  await ana.page.getByRole('button', { name: 'Find a duel' }).click();
  await ana.page.waitForFunction(() => /escrow/.test(document.querySelector('.queue .line')?.innerText || ''), null, { timeout: 30000 });
  await beto.page.keyboard.press('Enter');                       // Enter finds a duel too
  await Promise.all([ana, beto].map((p) => p.page.waitForSelector('.versus', { timeout: 40000 })));
  assert.match(await ana.page.locator('.vs-rival').innerText(), /…/, 'rivals are named by their wallet');
  await Promise.all([ana, beto].map((p) => p.page.waitForSelector('.answer')));
  assert.equal(await ana.page.locator('.question').innerText(), await beto.page.locator('.question').innerText());
  await answerRight(beto.page);
  await Promise.all([ana, beto].map((p) => p.page.waitForSelector('.result', { timeout: 40000 })));
  assert.equal(await outcome(beto.page), 'You win');
  assert.equal(await outcome(ana.page), 'You lose');
  for (const p of [ana.page, beto.page]) assert.match(await p.getByTestId('sealed').innerText(), /sealed on chain before the question/);
  assert.ok(await beto.page.locator('.chainlink').count(), 'the winner sees the payout transaction');
  const gained = (await balanceOf(beto.kp)) - before;
  assert.ok(gained > E.LAMPORTS_PER_SOL * 8n / 100n, `the winner gained about 0.09 SOL net (got ${gained})`);
  ok('two wallets duel through the referee: the winner is paid on chain');

  await ana.page.getByRole('button', { name: 'Home', exact: true }).click();
  await new Promise((r) => setTimeout(r, 4000));                // the last duel's session key empties back first
  const start = await balanceOf(ana.kp);
  await ana.page.getByRole('button', { name: 'Find a duel' }).click();
  await ana.page.waitForFunction(() => /escrow/.test(document.querySelector('.queue .line')?.innerText || ''), null, { timeout: 30000 });
  assert.ok(start - (await balanceOf(ana.kp)) >= E.LAMPORTS_PER_SOL / 10n, 'the stake left the wallet');
  await ana.page.keyboard.press('Escape');                       // Esc cancels
  await ana.page.waitForSelector('.home .notice');
  assert.match(await ana.page.locator('.home .notice').innerText(), /back in your wallet/);
  for (let i = 0; i < 30 && start - (await balanceOf(ana.kp)) >= 100_000n; i++) await new Promise((r) => setTimeout(r, 500));   // the session key empties back
  assert.ok(start - (await balanceOf(ana.kp)) < 100_000n, 'only network fees were spent');
  ok('a waiting stake is returned when the player cancels');

  assert.deepEqual(problems, []);
  ok('no console error and no blocked request in any page');
} finally {
  await browser.close();
  preview.kill();
  await server.close();
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'pipe' });
}

console.log(`\n${passed.length} checks passed`);
