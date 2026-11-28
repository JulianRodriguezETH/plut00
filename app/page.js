'use client';
// Plut00: the whole game is one page. Four screens take turns (home, queue, duel, result), each drawing the same
// frame in the same place, so the frame seems never to move. This file holds the flow; the screens are in /components and the rules in /lib.

import { useCallback, useEffect, useRef, useState } from 'react';
import Home from '@/components/Home';
import Queue from '@/components/Queue';
import Duel from '@/components/Duel';
import Result from '@/components/Result';
import HowTo from '@/components/HowTo';
import Rolling from '@/components/Rolling';
import { createPracticeMatch } from '@/lib/practice.mjs';
import { createLiveMatch, MATCH_SERVER } from '@/lib/live.mjs';
import { fresh, loadPurse, savePurse, watchPurse, takeDuelLock, cleanName, applyResult, hold, refund, refill } from '@/lib/purse.mjs';
import { formatSol, settle, STAKES, LOCK_MS, INTRO_MS, ROUND_SECONDS } from '@/lib/rules.mjs';
import { asset } from '@/lib/base.mjs';

const SOUNDS = { found: asset('/media/match.mp3'), win: asset('/media/win.mp3'), lose: asset('/media/lose.mp3') };
const LATER = [...['loading', 'win', 'lose'].map((clip) => asset(`/media/skull-${clip}.mp4`)), ...Object.values(SOUNDS)];
const REVEAL_MS = 1500;          // the right answer stays lit this long before the result
const SILENCE_MS = INTRO_MS + ROUND_SECONDS * 1000 + 8000;     // a live duel that says nothing for this long is over
const WORD = { win: 'Won', lose: 'Lost', draw: 'Tied' };

export default function Page() {
  const [screen, setScreen] = useState('home');
  const [purse, setPurse] = useState(fresh);
  const [stake, setStake] = useState(STAKES[1]);
  const [mode, setMode] = useState('practice');           // 'practice' (a bot) or 'live' (another person)
  const [duel, setDuel] = useState(null);
  const [result, setResult] = useState(null);
  const [notice, setNotice] = useState('');
  const [sound, setSound] = useState(true);
  const [howTo, setHowTo] = useState(false);
  const match = useRef(null);
  const audio = useRef({});
  const soundOn = useRef(true);
  const reveal = useRef(0);
  const silence = useRef(0);
  const lock = useRef(null);                               // releases this tab's hold on "one duel per browser"
  const searching = useRef(false);
  const duelNow = useRef(null);                            // the duel as of the last render, for the answer handler
  useEffect(() => { duelNow.current = duel; }, [duel]);

  // what this browser remembers
  useEffect(() => {
    let gone = false;
    // a stake left on the table by a tab that closed goes back, unless another tab is duelling right now
    takeDuelLock().then((release) => {
      if (!gone) setPurse(release ? savePurse(loadPurse()) : loadPurse({ settleHeld: false }));
      release?.();
    });
    try { if (localStorage.getItem('plut00.sound') === 'off') { setSound(false); soundOn.current = false; } } catch {}
    const stop = watchPurse((other) => { if (!match.current && !searching.current) setPurse(other); });     // another tab played
    return () => { gone = true; stop(); };
  }, []);

  // fetch the skull clips and the sounds while the player reads the home screen, so nothing pops in mid-duel
  useEffect(() => {
    const warm = () => LATER.forEach((url) => fetch(url).catch(() => {}));
    const id = window.requestIdleCallback ? window.requestIdleCallback(warm, { timeout: 2500 }) : setTimeout(warm, 1200);
    return () => (window.cancelIdleCallback ? window.cancelIdleCallback(id) : clearTimeout(id));
  }, []);

  const update = useCallback((change) => setPurse((p) => savePurse(change(p))), []);

  const play = useCallback((name) => {
    if (!soundOn.current) return;
    try {
      const a = (audio.current[name] ||= new Audio(SOUNDS[name]));
      a.currentTime = 0; a.volume = 0.6;
      a.play()?.catch(() => {});
    } catch {}
  }, []);

  const toggleSound = () => {
    const on = !sound;
    setSound(on); soundOn.current = on;
    if (!on) Object.values(audio.current).forEach((a) => a.pause());
    try { localStorage.setItem('plut00.sound', on ? 'on' : 'off'); } catch {}
  };

  const leave = useCallback(() => {
    clearTimeout(silence.current);
    try { match.current?.close(); } catch {}
    match.current = null;
    lock.current?.(); lock.current = null;
    searching.current = false;
  }, []);

  const findDuel = useCallback(async () => {
    if (match.current || searching.current || purse.balance < stake) return;
    searching.current = true;                              // a second click or Enter while this one is starting does nothing
    const bet = stake;
    setNotice('');

    const release = await takeDuelLock();
    if (!release) {
      searching.current = false;
      setNotice('A duel is already open in another tab of this browser. Finish it there first.');
      return;
    }
    lock.current = release;
    update((p) => hold(refund(p), bet));                   // with the lock in hand, any stake still out is stale: it comes back first
    setScreen('queue');

    let m;
    try {
      m = mode === 'live' ? await createLiveMatch({ name: cleanName(purse.name) || 'Shade' }) : createPracticeMatch({ recent: purse.seen });
    } catch {
      update(refund);
      setNotice('The live match could not start. Your stake is back; the practice bot is always up.');
      setMode('practice'); setScreen('home'); leave();
      return;
    }
    match.current = m;
    let rival = null, questionId = null, settled = false;

    const finish = (outcome) => ({ answer } = {}) => {
      if (settled) return;                                 // a result is applied once, whatever arrives after it
      settled = true;
      const asked = questionId != null;
      clearTimeout(silence.current);
      update((p) => applyResult(p, { outcome, stake: bet, opponent: rival?.name || 'Rival', questionId }));
      setDuel((d) => d && { ...d, phase: 'over', outcome, answer });
      if (outcome !== 'draw') play(outcome);
      leave();
      // the right answer lights up on the question, then the result takes its place
      reveal.current = setTimeout(() => { setResult({ outcome, stake: bet, answer }); setScreen('result'); }, asked ? REVEAL_MS : 0);
    };

    m.on('found', ({ opponent, pot, introMs }) => {
      rival = opponent;
      setDuel({ opponent, pot, payout: settle(bet).payout, introMs, phase: 'versus', question: null, left: 0, total: 0,
                missed: [], lockedUntil: 0, lockMs: 0, rivalLockedUntil: 0, note: '' });
      setScreen('duel');
      play('found');
      if (mode === 'live') silence.current = setTimeout(() => lost(), SILENCE_MS);
    });
    m.on('question', ({ question, seconds }) => {
      questionId = question.id;
      setDuel((d) => d && { ...d, phase: 'question', question, left: seconds, total: seconds });
    });
    m.on('countdown', (left) => setDuel((d) => d && { ...d, left }));
    m.on('wrong', ({ lockMs }) => setDuel((d) => d && { ...d, lockedUntil: Date.now() + lockMs, lockMs, note: 'Wrong. Your answers are locked for a moment.' }));
    m.on('rival-wrong', () => setDuel((d) => d && { ...d, rivalLockedUntil: Date.now() + LOCK_MS, note: `${d.opponent.name} missed and is locked. Your move.` }));
    m.on('win', finish('win'));
    m.on('lose', finish('lose'));
    m.on('draw', finish('draw'));
    m.on('refunded', () => { update(refund); setScreen('home'); leave(); });
    function lost() {
      if (match.current !== m) return;
      update(refund);
      setNotice('The match server is not answering. Your stake is back; the practice bot is always up.');
      setMode('practice'); setScreen('home'); setDuel(null); leave();
    }
    m.on('offline', lost);
    m.onDrop?.(lost);
    m.send('join', { stake: bet });
  }, [purse.balance, purse.name, purse.seen, stake, mode, update, play, leave]);

  const cancel = useCallback(() => match.current?.send('cancel'), []);

  const answer = useCallback((index) => {
    const d = duelNow.current;
    if (!d || d.phase !== 'question' || Date.now() < d.lockedUntil || d.missed.includes(index)) return;
    duelNow.current = { ...d, missed: [...d.missed, index] };
    setDuel((now) => now && { ...now, missed: [...now.missed, index] });     // if it was right, the reveal takes over
    match.current?.send('answer', index);
  }, []);

  const goHome = useCallback(() => { setScreen('home'); setDuel(null); setResult(null); }, []);

  useEffect(() => () => { clearTimeout(reveal.current); leave(); }, [leave]);

  const played = purse.wins + purse.losses + purse.draws;

  return (
    <div className="shell">
      <header className="top">
        <button className="wordmark" onClick={screen === 'duel' ? undefined : screen === 'queue' ? cancel : goHome} aria-label="Plut00, home">PLUT00</button>
        <span className="balance" title="Play money: it lives in this browser and is worth nothing">
          <Rolling value={purse.balance} format={formatSol} data-testid="balance" data-value={purse.balance} /> play SOL
        </span>
      </header>

      <main className="stage">
        {screen === 'home' && (
          <Home purse={purse} stake={stake} onStake={setStake} mode={mode} onMode={setMode} live={Boolean(MATCH_SERVER)}
                notice={notice} sound={sound} onSound={toggleSound} onHowTo={() => setHowTo(true)}
                onFind={findDuel} onRefill={() => update(refill)} onName={(name) => update((p) => ({ ...p, name: cleanName(name) }))} />
        )}
        {screen === 'queue' && <Queue stake={stake} mode={mode} onCancel={cancel} />}
        {screen === 'duel' && duel && <Duel duel={duel} onAnswer={answer} />}
        {screen === 'result' && result && (
          <Result result={result} duel={duel} canReplay={purse.balance >= stake}
                  onReplay={() => { setDuel(null); setResult(null); findDuel(); }} onHome={goHome} />
        )}
      </main>

      <footer className="foot">
        <p>A demo with play money: no wallet, no real SOL. Made by Juan Sebastián Pineda and Julián Rodríguez.</p>
        {played > 0 && (
          <p className="record">
            <span>{purse.wins} won, {purse.losses} lost{purse.draws ? `, ${purse.draws} tied` : ''}</span>
            <span className="streak" role="list" aria-label="Last duels, newest first">
              {purse.duels.map((d) => (
                <i key={d.at} role="listitem" className={d.outcome}
                   title={`${WORD[d.outcome]} against ${d.opponent}${d.outcome === 'draw' ? '' : `: ${formatSol(d.change, { sign: true })}`}`} />
              ))}
            </span>
          </p>
        )}
      </footer>

      <HowTo open={howTo} onClose={() => setHowTo(false)} />
    </div>
  );
}
