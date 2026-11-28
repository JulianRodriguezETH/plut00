import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fresh, repair, applyResult, hold, refund, refill, cleanName } from '../lib/purse.mjs';
import { START_BALANCE } from '../lib/rules.mjs';

test('a duel moves the money it should and nothing else', () => {
  let purse = hold(fresh(), 100);
  assert.equal(purse.balance, START_BALANCE - 100);
  assert.equal(purse.held, 100);

  const won = applyResult(purse, { outcome: 'win', stake: 100, opponent: 'Nyx', questionId: 'q1' });
  assert.equal(won.balance, START_BALANCE + 90);
  assert.equal(won.held, 0);
  assert.equal(won.wins, 1);
  assert.deepEqual(won.seen, ['q1']);

  const lost = applyResult(purse, { outcome: 'lose', stake: 100, opponent: 'Nyx', questionId: 'q1' });
  assert.equal(lost.balance, START_BALANCE - 100);
  assert.equal(lost.duels[0].change, -100);

  const tied = applyResult(purse, { outcome: 'draw', stake: 100, opponent: 'Nyx', questionId: null });
  assert.equal(tied.balance, START_BALANCE);
  assert.deepEqual(tied.seen, []);
});

test('a stake cannot be put up twice, nor from an empty purse', () => {
  const once = hold(fresh(), 250);
  assert.equal(hold(once, 250), once);
  const poor = { ...fresh(), balance: 40 };
  assert.equal(hold(poor, 50), poor);
  assert.equal(refund(once).balance, START_BALANCE);
  assert.equal(refund(refund(once)).balance, START_BALANCE);          // refunding twice gives nothing extra
  assert.equal(refill({ ...fresh(), balance: 0, held: 50 }).balance, START_BALANCE);
});

test('the record keeps the last six duels and the last thirty questions', () => {
  let purse = fresh();
  for (let i = 0; i < 40; i++) purse = applyResult(hold(purse, 50), { outcome: i % 2 ? 'win' : 'lose', stake: 50, opponent: 'Lethe', questionId: `q${i}` });
  assert.equal(purse.duels.length, 6);
  assert.equal(purse.seen.length, 30);
  assert.equal(purse.seen[0], 'q39');
});

test('whatever is found in storage is repaired into a purse the game can use', () => {
  for (const junk of [null, undefined, 7, 'x', [], {}, { balance: 'lots' }, { balance: NaN }, { balance: Infinity }]) {
    assert.deepEqual(repair(junk), fresh());
  }
  const mended = repair({
    balance: -500.4, wins: 'many', losses: 2.6, draws: -1, name: '<img src=x onerror=alert(1)>',
    duels: [{ outcome: 'win', change: 90, opponent: '<b>x</b>', at: 1 }, { outcome: 'cheat', change: 1e9, at: 2 }, null, 'x'],
    seen: ['a', 5, { id: 'b' }, 'x'.repeat(99)],
    extra: 'ignored',
  });
  assert.equal(mended.balance, 0);
  assert.equal(mended.wins, 0);
  assert.equal(mended.losses, 3);
  assert.equal(mended.draws, 0);
  assert.ok(!/[<>=()]/.test(mended.name));
  assert.equal(mended.duels.length, 1);
  assert.equal(mended.duels[0].opponent, 'bxb');
  assert.deepEqual(mended.seen, ['a']);
  assert.ok(!('extra' in mended));
  assert.ok(repair({ balance: 1e30 }).balance <= 1_000_000_000);
});

test('a stake left on the table by a closed tab comes back, unless another tab is still duelling', () => {
  assert.equal(repair({ balance: 900, held: 100 }).balance, 1000);
  assert.equal(repair({ balance: 900, held: 100 }).held, 0);
  assert.equal(repair({ balance: 900, held: 100 }, { settleHeld: false }).balance, 900);
  assert.equal(repair({ balance: 900, held: 12345 }).balance, 900);          // a stake that is not on the list is not honoured
});

test('names are cut to sixteen plain characters', () => {
  assert.equal(cleanName('  Julián <script>  '), '  Julin script  '.slice(0, 16));
  assert.equal(cleanName(42), '');
  assert.equal(cleanName('a'.repeat(50)).length, 16);
});
