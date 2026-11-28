import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { io as connect } from 'socket.io-client';
import { startServer, cleanName } from '../server/index.mjs';
import { QUESTIONS } from '../lib/questions.mjs';

const SITE = 'http://localhost:3000';
const rightIndex = (shown) => { const q = QUESTIONS.find((x) => x.id === shown.id); return shown.options.indexOf(q.o[q.a]); };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function withServer(options, run) {
  const server = await startServer({ port: 0, introMs: 40, roundSeconds: 2, lockMs: 200, ...options });
  const sockets = [];
  const player = (origin = SITE) => {
    const socket = connect(`http://localhost:${server.port}`, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: origin ? { origin } : {} });
    socket.log = [];
    socket.onAny((event, payload) => socket.log.push([event, payload]));
    sockets.push(socket);
    return socket;
  };
  try { await run({ server, player }); } finally { sockets.forEach((s) => s.close()); await server.close(); }
}

async function paired(player, stake = 100) {
  const a = player(), b = player();
  a.emit('join', { stake, name: 'Ana' });
  await once(a, 'waiting');
  b.emit('join', { stake, name: 'Beto' });
  const [[foundA], [foundB]] = await Promise.all([once(a, 'found'), once(b, 'found')]);
  return { a, b, foundA, foundB };
}

test('two players with the same stake are paired and asked the same question at once, without its answer', async () => {
  await withServer({}, async ({ player }) => {
    const { a, b, foundA, foundB } = await paired(player);
    assert.deepEqual(foundA.opponent, { name: 'Beto', bot: false });
    assert.deepEqual(foundB.opponent, { name: 'Ana', bot: false });
    assert.equal(foundA.pot, 200);
    assert.ok(!('question' in foundA), 'nobody reads the question before the other');
    const [[qa], [qb]] = await Promise.all([once(a, 'question'), once(b, 'question')]);
    assert.deepEqual(qa, qb);
    assert.deepEqual(Object.keys(qa.question).sort(), ['id', 'options', 'question']);
    assert.ok(!JSON.stringify([a.log, b.log]).includes('"answer"'), 'the answer has not left the server');
  });
});

test('the first right answer wins the pot minus the cut; the other loses', async () => {
  await withServer({}, async ({ player }) => {
    const { a, b } = await paired(player, 250);
    const [q] = await once(a, 'question');
    const right = rightIndex(q.question);
    b.emit('answer', right);
    const [[win], [lose]] = await Promise.all([once(b, 'win'), once(a, 'lose')]);
    assert.deepEqual(win, { payout: 475, answer: right });
    assert.deepEqual(lose, { answer: right });
  });
});

test('a wrong answer locks that player, tells the rival, and cannot be undone by answering faster', async () => {
  await withServer({ lockMs: 300, roundSeconds: 5 }, async ({ player }) => {
    const { a, b } = await paired(player);
    const [q] = await once(a, 'question');
    const right = rightIndex(q.question), wrong = (right + 1) % 4;
    a.emit('answer', wrong);
    await Promise.all([once(a, 'wrong'), once(b, 'rival-wrong')]);
    a.emit('answer', right);                                 // still locked: must be ignored
    await wait(120);
    assert.ok(!a.log.some(([e]) => e === 'win'));
    await wait(260);
    a.emit('answer', right);
    await once(a, 'win');
  });
});

test('if nobody answers, the clock ends it in a draw', async () => {
  await withServer({ roundSeconds: 1 }, async ({ player }) => {
    const { a, b } = await paired(player);
    const [[da], [db]] = await Promise.all([once(a, 'draw'), once(b, 'draw')]);
    assert.deepEqual(da, db);
    assert.ok(Number.isInteger(da.answer));
  });
});

test('leaving a duel forfeits it; leaving the queue just leaves', async () => {
  await withServer({ introMs: 300 }, async ({ player }) => {
    const { a, b } = await paired(player);
    b.close();                                               // during the introduction, before any question
    const [win] = await once(a, 'win');
    assert.equal(win.payout, 190);

    const c = player();
    c.emit('join', { stake: 50 });
    await once(c, 'waiting');
    c.emit('cancel');
    await once(c, 'refunded');
    const d = player();
    d.emit('join', { stake: 50 });
    await once(d, 'waiting');                                // c is gone from the queue, so d waits
  });
});

test('malformed messages are ignored and never take the server down', async () => {
  await withServer({ budget: { messages: 1000, perMs: 1000 } }, async ({ player }) => {
    const a = player();
    await once(a, 'connect');
    for (const junk of [null, undefined, 7, 'x', [], {}, { stake: '100' }, { stake: 1e9 }, { stake: -50 }, { stake: 100.5 }, { stake: NaN }]) a.emit('join', junk);
    for (const junk of [null, -1, 4, 1.5, '2', {}, [], NaN]) a.emit('answer', junk);
    a.emit('cancel', { toString: null });
    a.emit('no-such-event', 'x'.repeat(100));
    await wait(120);
    assert.ok(a.connected);
    assert.deepEqual(a.log.map(([e]) => e), ['refunded'], 'only the cancel was answered');

    // and the server still works
    const { a: p, b: q } = await paired(player);
    const [shown] = await once(p, 'question');
    for (const junk of [null, -1, 4, 1.5, '2', {}, [], 99]) q.emit('answer', junk);
    await wait(80);
    assert.ok(!q.log.some(([e]) => e === 'wrong' || e === 'win'), 'junk answers do nothing, not even a lock');
    q.emit('answer', rightIndex(shown.question));
    await once(q, 'win');
  });
});

test('a player cannot be paired with themself or join twice', async () => {
  await withServer({}, async ({ player }) => {
    const a = player();
    a.emit('join', { stake: 100 });
    await once(a, 'waiting');
    a.emit('join', { stake: 100 });
    await once(a, 'waiting');
    await wait(80);
    assert.ok(!a.log.some(([e]) => e === 'found'));
  });
});

test('only the allowed sites may connect', async () => {
  await withServer({ origins: ['https://plut00.example.com'] }, async ({ player }) => {
    const stranger = player('https://evil.example');
    const [error] = await once(stranger, 'connect_error');
    assert.ok(error);
    const nobody = player(null);
    await once(nobody, 'connect_error');
    const friend = player('https://plut00.example.com');
    await once(friend, 'connect');
  });
});

test('a connection that floods is dropped, and one address cannot hold many connections', async () => {
  await withServer({ budget: { messages: 10, perMs: 5000 }, maxPerAddress: 3 }, async ({ player }) => {
    const noisy = player();
    await once(noisy, 'connect');
    for (let i = 0; i < 40; i++) noisy.emit('answer', 0);
    await once(noisy, 'disconnect');

    const more = [player(), player(), player(), player()];
    await wait(250);
    assert.equal(more.filter((s) => s.connected).length, 3);
  });
});

test('an oversized message is refused', async () => {
  await withServer({}, async ({ player }) => {
    const a = player();
    await once(a, 'connect');
    a.emit('join', { stake: 100, name: 'x'.repeat(5000) });
    await once(a, 'disconnect');
  });
});

test('names are reduced to plain characters', () => {
  assert.equal(cleanName('<script>alert(1)</script>'), 'scriptalert1scri');
  assert.equal(cleanName(''), 'Shade');
  assert.equal(cleanName({ evil: true }), 'Shade');
  assert.equal(cleanName('José María'), 'Jos Mara');
});
