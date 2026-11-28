import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUESTIONS } from '../lib/questions.mjs';
import { STAKES, FEE_PERCENT, settle, formatSol, drawQuestion, publicQuestion } from '../lib/rules.mjs';

test('every question has an id of its own, four different options and one right answer', () => {
  const ids = new Set();
  for (const q of QUESTIONS) {
    assert.equal(typeof q.id, 'string');
    assert.ok(!ids.has(q.id), `repeated id ${q.id}`);
    ids.add(q.id);
    assert.ok(q.q.length > 5 && q.q.length <= 240, q.id);
    assert.equal(q.o.length, 4, q.id);
    assert.equal(new Set(q.o).size, 4, `${q.id} repeats an option`);
    assert.ok(q.o.every((o) => typeof o === 'string' && o.length > 0 && o.length <= 80), q.id);
    assert.ok(Number.isInteger(q.a) && q.a >= 0 && q.a < 4, q.id);
  }
  assert.ok(QUESTIONS.length >= 50);
});

test('the pot is settled in whole thousandths: winner takes it minus the house cut', () => {
  for (const stake of STAKES) {
    const { pot, fee, payout, net } = settle(stake);
    assert.equal(pot, stake * 2);
    assert.equal(fee, (pot * FEE_PERCENT) / 100);
    assert.ok(Number.isInteger(fee));
    assert.equal(payout + fee, pot);
    assert.equal(net, payout - stake);
    assert.ok(net > 0);
  }
  assert.deepEqual(settle(100), { pot: 200, fee: 10, payout: 190, net: 90 });
});

test('amounts are written with three decimals and an optional sign', () => {
  assert.equal(formatSol(1000), '1.000');
  assert.equal(formatSol(50), '0.050');
  assert.equal(formatSol(90, { sign: true }), '+0.090');
  assert.equal(formatSol(-100, { sign: true }), '-0.100');
});

test('a drawn question keeps its right answer after the shuffle, and the public copy hides it', () => {
  let seed = 7;
  const rng = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = 0; i < 300; i++) {
    const drawn = drawQuestion(rng);
    const original = QUESTIONS.find((q) => q.id === drawn.id);
    assert.equal(drawn.options[drawn.answer], original.o[original.a]);
    assert.deepEqual([...drawn.options].sort(), [...original.o].sort());
    const shown = publicQuestion(drawn);
    assert.deepEqual(Object.keys(shown).sort(), ['id', 'options', 'question']);
  }
});

test('recent questions are avoided until the pool runs out', () => {
  const avoid = QUESTIONS.slice(1).map((q) => q.id);
  for (let i = 0; i < 20; i++) assert.equal(drawQuestion(Math.random, avoid).id, QUESTIONS[0].id);
  assert.ok(drawQuestion(Math.random, QUESTIONS.map((q) => q.id)).id);
});
