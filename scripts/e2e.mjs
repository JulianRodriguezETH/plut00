// Plays the built game in a real browser: against the bot, with a broken purse, in two tabs, and two players
// against each other through the match server. Needs Playwright (`npm i -D playwright && npx playwright install chromium`).
//   node scripts/e2e.mjs

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer } from '../server/index.mjs';
import { QUESTIONS } from '../lib/questions.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');       // found whether it is installed here or globally
const ROOT = new URL('..', import.meta.url).pathname;
const SITE_PORT = 3410, MATCH_PORT = 4410;
const SITE = `http://localhost:${SITE_PORT}`;
const passed = [];
const ok = (name) => { passed.push(name); console.log(`  ok  ${name}`); };

function build(env = {}) {
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'pipe' });
}

async function preview() {
  const child = spawn('node', ['scripts/preview.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(SITE_PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await once(child.stdout, 'data');
  return () => child.kill();
}

function watch(page, problems) {
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
}

const rightText = (id) => { const q = QUESTIONS.find((x) => x.id === id); return q.o[q.a]; };
const balance = (page) => page.getByTestId('balance').getAttribute('data-value').then(Number);
const outcome = (page) => page.getByTestId('outcome').innerText();

async function answerRight(page) {
  await page.waitForSelector('.answer');
  const id = await page.locator('.question').getAttribute('data-question');
  await page.locator('.answer', { hasText: rightText(id) }).first().click();
}

const browser = await chromium.launch();
try {
  // ---------- against the bot ----------
  build();
  let stop = await preview();
  try {
    const problems = [];
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    watch(page, problems);
    await page.goto(SITE, { waitUntil: 'networkidle' });
    assert.equal(await balance(page), 1000);

    // with the keyboard only: Enter finds a duel, a number answers, Enter plays again
    await page.keyboard.press('Enter');
    await page.waitForSelector('.queue');
    assert.equal(await balance(page), 900, 'the stake is on the table');
    await page.waitForSelector('.versus');
    await page.keyboard.press('1');                              // before the question: must do nothing
    await page.waitForSelector('.answer');
    assert.equal(await page.locator('.answer.missed').count(), 0);
    await answerRight(page);
    await page.waitForSelector('.is-over .answer.right');
    await page.waitForSelector('.result');
    const first = await outcome(page);
    assert.ok(['You win', 'You lose'].includes(first));
    assert.equal(await balance(page), first === 'You win' ? 1090 : 900);
    ok(`a duel against the bot, by keyboard (${first.toLowerCase()})`);

    // several more, answering wrong first: the lock holds and the money always adds up
    let expected = await balance(page);
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Enter');
      await page.waitForSelector('.answer');
      const id = await page.locator('.question').getAttribute('data-question');
      await page.locator('.answer', { hasNotText: rightText(id) }).first().click();
      await page.waitForSelector('.answers.locked');
      assert.equal(await page.locator('.answer:not(:disabled)').count(), 0, 'locked answers cannot be clicked');
      await page.waitForSelector('.result', { timeout: 25000 });
      const o = await outcome(page);
      expected += o === 'You win' ? 90 : o === 'You lose' ? -100 : 0;
      assert.equal(await balance(page), expected, `after "${o}"`);
    }
    ok('four more duels with a wrong answer first: locked each time, balance exact');

    // the purse survives a reload
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await balance(page), expected);
    ok('the purse survives a reload');

    // a reload in the middle of a duel returns the stake
    await page.keyboard.press('Enter');
    await page.waitForSelector('.versus');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction((n) => Number(document.querySelector('[data-testid=balance]').dataset.value) === n, expected);
    ok('a reload mid-duel returns the stake');

    // one duel per browser
    await page.keyboard.press('Enter');
    await page.waitForSelector('.queue');
    const second = await ctx.newPage();
    watch(second, problems);
    await second.goto(SITE, { waitUntil: 'networkidle' });
    assert.equal(await balance(second), expected - 100, 'the second tab sees the stake that is out');
    await second.getByRole('button', { name: 'Find a duel' }).click();
    await second.waitForSelector('.notice');
    assert.match(await second.locator('.notice').innerText(), /another tab/);
    await page.waitForSelector('.result', { timeout: 30000 });
    const o = await outcome(page);
    expected += o === 'You win' ? 90 : o === 'You lose' ? -100 : 0;
    await second.waitForFunction((n) => Number(document.querySelector('[data-testid=balance]').dataset.value) === n, expected);
    await second.close();
    ok('a second tab cannot open a duel, and follows the balance of the first');

    // a purse edited by hand, or plain garbage, does not break the page
    for (const junk of ['{"balance":"<img src=x onerror=alert(1)>"}', 'not json', '{"balance":1e99,"duels":"x","seen":{},"name":["<script>"]}', '[]']) {
      await page.evaluate((v) => localStorage.setItem('plut00.purse.v1', v), junk);
      await page.reload({ waitUntil: 'networkidle' });
      assert.ok(await page.getByRole('button', { name: /Find a duel|Refill/ }).isVisible());
      assert.ok(Number.isFinite(await balance(page)));
    }
    ok('a broken or hand-edited purse is repaired');

    // out of money: stakes are disabled and the purse can be refilled
    await page.evaluate(() => localStorage.setItem('plut00.purse.v1', '{"balance":20}'));
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Refill to 1.000' }).click();
    assert.equal(await balance(page), 1000);
    ok('an empty purse can be refilled');

    // how to play opens and closes; nothing was fetched from another host; the policy blocked nothing
    await page.getByRole('button', { name: 'How to play' }).click();
    await page.getByRole('button', { name: 'Got it' }).click();
    const outside = await page.evaluate(() => performance.getEntriesByType('resource').map((r) => new URL(r.name).origin).filter((o) => o !== location.origin));
    assert.deepEqual(outside, []);
    assert.deepEqual(problems, []);
    ok('no request left the site, no console error, no policy violation');

    // a phone
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const small = await phone.newPage();
    watch(small, problems);
    await small.goto(SITE, { waitUntil: 'networkidle' });
    assert.equal(await small.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no sideways scroll');
    await small.getByRole('button', { name: 'Find a duel' }).tap();
    await answerRight(small);
    await small.waitForSelector('.result');
    assert.equal(await small.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(problems, []);
    await phone.close();
    ok('a duel on a phone-sized screen, by touch');
    await ctx.close();
  } finally { stop(); }

  // ---------- two people ----------
  build({ NEXT_PUBLIC_MATCH_SERVER: `http://localhost:${MATCH_PORT}` });
  stop = await preview();
  const server = await startServer({ port: MATCH_PORT, origins: [SITE] });
  try {
    const problems = [];
    const players = [];
    for (const name of ['Ana', 'Beto']) {
      const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 } });
      const page = await ctx.newPage();
      watch(page, problems);
      await page.goto(SITE, { waitUntil: 'networkidle' });
      await page.getByRole('radio', { name: 'Another player' }).click();
      await page.getByLabel('Your name').fill(name);
      players.push(page);
    }
    const [ana, beto] = players;
    await ana.getByRole('button', { name: 'Find a duel' }).click();
    await ana.waitForSelector('.queue');
    await beto.getByRole('button', { name: 'Find a duel' }).click();
    await Promise.all(players.map((p) => p.waitForSelector('.versus')));
    assert.equal(await ana.locator('.vs-rival').innerText(), 'Beto');
    assert.equal(await beto.locator('.vs-rival').innerText(), 'Ana');
    await Promise.all(players.map((p) => p.waitForSelector('.answer')));
    assert.equal(await ana.locator('.question').innerText(), await beto.locator('.question').innerText());
    await answerRight(beto);
    await Promise.all(players.map((p) => p.waitForSelector('.result')));
    assert.equal(await outcome(beto), 'You win');
    assert.equal(await outcome(ana), 'You lose');
    assert.equal(await balance(beto), 1090);
    assert.equal(await balance(ana), 900);
    assert.deepEqual(problems, []);
    ok('two players through the match server: one wins, one loses, both balances exact');

    // the server goes away while one is waiting: the stake comes back and the bot takes over
    await ana.getByRole('button', { name: 'Home', exact: true }).click();
    await ana.getByRole('radio', { name: 'Another player' }).click();
    await ana.getByRole('button', { name: 'Find a duel' }).click();
    await ana.waitForSelector('.queue');
    await server.close();
    await ana.waitForSelector('.home .notice');
    assert.equal(await balance(ana), 900);
    ok('the match server dies mid-search: stake returned, game falls back to the bot');
    await Promise.all(players.map((p) => p.context().close()));
  } finally { stop(); await server.close().catch(() => {}); }
} finally {
  await browser.close();
  build();                                                    // leave out/ as the deployable, bot-only build
}

console.log(`\n${passed.length} checks passed`);
