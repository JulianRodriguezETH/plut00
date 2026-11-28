import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createPracticeMatch, RIVALS } from '../lib/practice.mjs';
import { INTRO_MS, LOCK_MS, ROUND_SECONDS } from '../lib/rules.mjs';
import { QUESTIONS } from '../lib/questions.mjs';

const seeded = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
// timers set while the clock moves must fire too, so the clock moves in small steps
const advance = (ms) => { for (let t = 0; t < ms; t += 50) mock.timers.tick(Math.min(50, ms - t)); };
const rightIndex = (shown) => { const q = QUESTIONS.find((x) => x.id === shown.id); return shown.options.indexOf(q.o[q.a]); };

function play(seed) {
  const events = [];
  const match = createPracticeMatch({ rng: seeded(seed) });
  for (const name of ['waiting', 'found', 'question', 'countdown', 'wrong', 'rival-wrong', 'win', 'lose', 'draw', 'refunded']) {
    match.on(name, (payload) => events.push([name, payload]));
  }
  const last = (name) => events.findLast(([n]) => n === name)?.[1];
  const names = () => events.map(([n]) => n);
  return { match, events, last, names };
}

test('a duel is announced first and asked later, and the question never carries its answer', (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.after(() => mock.timers.reset());
  const { match, last, names } = play(3);
  match.send('join', { stake: 100 });
  assert.deepEqual(names(), ['waiting']);
  while (!names().includes('found')) advance(50);
  assert.deepEqual(names(), ['waiting', 'found']);
  assert.equal(last('found').pot, 200);
  assert.ok(RIVALS.some((r) => r.name === last('found').opponent.name));
  match.send('answer', 0);                                  // too early: nothing has been asked
  assert.deepEqual(names(), ['waiting', 'found']);
  advance(INTRO_MS - 100);
  assert.deepEqual(names(), ['waiting', 'found'], 'the introduction is not cut short');
  advance(100);
  assert.equal(names().at(-1), 'question');
  assert.deepEqual(Object.keys(last('question').question).sort(), ['id', 'options', 'question']);
  assert.equal(last('question').seconds, ROUND_SECONDS);
  match.close();
});

test('the right answer wins at once and ends the duel', (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.after(() => mock.timers.reset());
  const { match, last, names } = play(11);
  match.send('join', { stake: 250 });
  advance(3700 + INTRO_MS);
  const right = rightIndex(last('question').question);
  match.send('answer', right);
  assert.equal(names().at(-1), 'win');
  assert.deepEqual(last('win'), { payout: 475, answer: right });
  const count = names().length;
  match.send('answer', right);
  advance(ROUND_SECONDS * 1000);
  assert.equal(names().length, count, 'nothing happens after the end');
});

test('a wrong answer locks the player for the lock time', (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.after(() => mock.timers.reset());
  // look for a seed whose bot stays quiet long enough to test the lock
  for (let seed = 1; seed < 200; seed++) {
    const { match, last, names } = play(seed);
    match.send('join', { stake: 50 });
    advance(3700 + INTRO_MS);
    const right = rightIndex(last('question').question);
    const wrong = (right + 1) % 4;
    match.send('answer', wrong);
    assert.equal(last('wrong').lockMs, LOCK_MS);
    match.send('answer', right);                            // locked: ignored
    assert.ok(!names().includes('win'));
    advance(LOCK_MS + 10);
    if (names().includes('lose')) { match.close(); continue; }
    match.send('answer', right);
    assert.equal(names().at(-1), 'win');
    return;
  }
  assert.fail('no seed left the bot quiet');
});

test('every duel ends exactly once: win, lose or draw, never after the clock', (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.after(() => mock.timers.reset());
  const seen = new Set();
  for (let seed = 1; seed <= 120; seed++) {
    const { match, names, last } = play(seed);
    match.send('join', { stake: 100 });
    advance(3700 + INTRO_MS + ROUND_SECONDS * 1000 + 5000);
    const ends = names().filter((n) => ['win', 'lose', 'draw'].includes(n));
    assert.equal(ends.length, 1, `seed ${seed}: ${ends}`);
    assert.ok(Number.isInteger(last(ends[0]).answer));
    seen.add(ends[0]);
    match.close();
  }
  assert.ok(seen.has('lose') && seen.has('draw'), 'bots both win and run out of time');
});

test('cancelling while searching gives the stake back; once found it is too late', (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.after(() => mock.timers.reset());
  const a = play(5);
  a.match.send('join', { stake: 100 });
  a.match.send('cancel');
  advance(20000);
  assert.deepEqual(a.names(), ['waiting', 'refunded']);

  const b = play(5);
  b.match.send('join', { stake: 100 });
  advance(3700);
  b.match.send('cancel');
  assert.ok(!b.names().includes('refunded'));
  b.match.close();
});
