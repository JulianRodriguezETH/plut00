import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEvent } from '../lib/live.mjs';
import { INTRO_MS, LOCK_MS, ROUND_SECONDS } from '../lib/rules.mjs';

test('what arrives from the match server is checked before the screens see it', () => {
  const found = checkEvent('found', { opponent: { name: '<img onerror=x>'.repeat(9), bot: true }, pot: 999999, introMs: -5 }, 100);
  assert.ok(found.opponent.name.length <= 16 && !/[<>=]/.test(found.opponent.name));
  assert.equal(found.opponent.bot, false);
  assert.equal(found.pot, 200, 'the pot follows from the stake, not from the message');
  assert.equal(found.introMs, INTRO_MS);
  assert.equal(checkEvent('found', null, 50).opponent.name, 'Rival');

  const good = { question: { id: 'q1', question: 'Why?', options: ['a', 'b', 'c', 'd'], answer: 2 }, seconds: 12 };
  assert.deepEqual(checkEvent('question', good, 100), { question: { id: 'q1', question: 'Why?', options: ['a', 'b', 'c', 'd'] }, seconds: 12 });
  for (const bad of [null, {}, { question: {} }, { question: { id: 'q', question: 'x', options: ['a', 'b', 'c'] } },
    { question: { id: 'q', question: 'x', options: ['a', 'b', 'c', 4] } }, { question: { id: 'q', question: 'x', options: 'abcd' } }]) {
    assert.equal(checkEvent('question', bad, 100), undefined);
  }
  assert.equal(checkEvent('question', { ...good, seconds: 1e9 }, 100).seconds, ROUND_SECONDS);

  assert.equal(checkEvent('countdown', 7.4, 100), 7);
  assert.equal(checkEvent('countdown', -3, 100), 0);
  assert.equal(checkEvent('countdown', 'soon', 100), undefined);
  assert.deepEqual(checkEvent('wrong', { lockMs: 1e12 }, 100), { lockMs: LOCK_MS });
  assert.deepEqual(checkEvent('win', { answer: 9, payout: 1e9 }, 100), { answer: null });
  assert.deepEqual(checkEvent('lose', { answer: 3 }, 100), { answer: 3 });
  assert.equal(checkEvent('made-up', {}, 100), undefined);
});
