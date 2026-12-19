// The lucky question's tables and rules, without a chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../lib/slots.mjs';
import { QUESTIONS } from '../lib/questions.mjs';

const bytes = (a, b, c, rest = 0) => Uint8Array.from([a, b, c, ...new Array(29).fill(rest)]);

test('every reel covers the 256 values of its byte, and ends with the skull', () => {
  for (const reel of S.REELS) {
    assert.equal(reel.reduce((n, s) => n + s.weight, 0), 256);
    assert.equal(reel.at(-1).key, S.SKULL);
  }
});

test('the reels land where the program lands them (the same cases as the Rust tests)', () => {
  const cases = [
    [[0, 0, 0], [0, 0, 0], 'question'], [[255, 255, 255], [7, 4, 6], 'jackpot'], [[237, 235, 215], [6, 3, 5], 'question'],
    [[238, 236, 216], [7, 4, 6], 'jackpot'], [[100, 140, 170], [2, 2, 3], 'question'], [[33, 69, 63], [0, 0, 0], 'question'],
    [[34, 70, 64], [1, 1, 1], 'question'], [[200, 150, 250], [5, 2, 6], 'eaten'],
  ];
  for (const [b, reels, kind] of cases) {
    const out = S.readReels(bytes(...b));
    assert.deepEqual(out.reels, reels, `bytes ${b}`);
    assert.equal(out.kind, kind);
  }
});

test('the question comes from the theme the reels show, with its right answer where the options put it', () => {
  for (let t = 0; t < S.THEMES.length; t++) {
    for (let k = 0; k < 40; k++) {
      const chance = crypto.getRandomValues(new Uint8Array(32));
      const theme = S.THEMES[t];
      const q = S.questionOf(chance, theme);
      const source = QUESTIONS.find((x) => x.id === q.id);
      if (theme.key !== S.SKULL) assert.equal(q.id.replace(/\d+$/, ''), theme.prefix);
      assert.equal(q.options[q.answer], source.o[source.a]);
      assert.deepEqual([...q.options].sort(), [...source.o].sort());
      assert.deepEqual(S.questionOf(chance, theme), q, 'the same chance always picks the same question');
    }
  }
});

test('the house keeps a small edge over a typical player, and the jackpot is rare', () => {
  const typical = (sec) => ({ 10: 0.75, 8: 0.7, 6: 0.6, 4: 0.45, 3: 0.35 })[sec];
  const back = S.expectedReturn(typical);
  assert.ok(back > 0.9 && back < 1, `a typical player gets back ${back.toFixed(3)} of what they stake`);
  assert.ok(S.expectedReturn(() => 0.25) < 0.5, 'guessing loses');
  assert.ok(S.odds.jackpot < 0.001);
  assert.equal(S.payoutOf(10, S.readReels(bytes(255, 255, 255)), false), 500);
  assert.equal(S.payoutOf(10, S.readReels(bytes(100, 140, 170)), true), 25);
  assert.equal(S.payoutOf(10, S.readReels(bytes(100, 140, 170)), false), 0);
});
