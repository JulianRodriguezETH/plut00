'use client';
// Plut00: the whole game is one page. Five screens take turns (home, queue, duel, result, slots), each drawing the same
// frame in the same place, so the frame seems never to move. This file holds the flow; the screens are in /components
// and the rules in /lib.
//
// Duels are played with SOL on Solana devnet: both stakes sit in an escrow program on chain, and the referee
// (server/index.mjs) has the program pay the winner.

import { useCallback, useEffect, useRef, useState } from 'react';
import { createSolanaRpc } from '@solana/kit';
import Home from '@/components/Home';
import Queue from '@/components/Queue';
import Duel from '@/components/Duel';
import Result from '@/components/Result';
import HowTo from '@/components/HowTo';
import Rolling from '@/components/Rolling';
import Slots from '@/components/Slots';
import { openSlots } from '@/lib/chain-slots.mjs';
import * as slotSound from '@/lib/slot-sound.mjs';
import { SLOT_STAKES } from '@/lib/slots.mjs';
import { createChainMatch, wakeReferee, watchLobby, SOLANA_RPC, CLUSTER } from '@/lib/chain-match.mjs';
import { watchWallets, connect, short } from '@/lib/wallet.mjs';
import { takeDuelLock } from '@/lib/lock.mjs';
import { formatSol, settle, STAKES, LOCK_MS, INTRO_MS, ROUND_SECONDS } from '@/lib/rules.mjs';
import { asset } from '@/lib/base.mjs';

const SOUNDS = { found: asset('/media/match.mp3'), win: asset('/media/win.mp3'), lose: asset('/media/lose.mp3') };
const LATER = [...['loading', 'win', 'lose'].map((clip) => asset(`/media/skull-${clip}.mp4`)), ...Object.values(SOUNDS)];
const SILENCE_MS = INTRO_MS + ROUND_SECONDS * 1000 + 45_000;      // a duel that says nothing for this long is over
const FEE_MARGIN = 10_000_000n;                                  // lamports kept back for network fees and the duel account's rent

export default function Page() {
  const [screen, setScreen] = useState('home');
  const [stake, setStake] = useState(STAKES[1]);
  const [duel, setDuel] = useState(null);
  const [result, setResult] = useState(null);
  const [notice, setNotice] = useState('');
  const [sound, setSound] = useState(true);
  const [howTo, setHowTo] = useState(false);
  const [wallets, setWallets] = useState([]);
  const [account, setAccount] = useState(null);                 // the connected wallet
  const [lamports, setLamports] = useState(null);               // its devnet balance
  const [status, setStatus] = useState(null);                   // what the wallet is being asked to do
  const [waiting, setWaiting] = useState({});                   // rivals waiting at each stake
  const [lower, setLower] = useState(true);                     // also play for less than the stake chosen
  const [framed, setFramed] = useState(false);                  // shown inside another site's frame: refuse to play
  const [slotStake, setSlotStake] = useState(SLOT_STAKES[1]);
  const [spin, setSpin] = useState(null);
  const [pack, setPack] = useState(null);                       // the wallet's pack of spins: { left, stake, playable }
  const [packBusy, setPackBusy] = useState(false);                       // the lucky question: what the machine shows
  const machine = useRef(null);                                  // the connection to the referee for the slots
  const spinning = useRef(false);
  const tick = useRef(0);
  const spinNow = useRef(null);                                  // the machine as of the last render, for the answer handler
  const match = useRef(null);
  const audio = useRef({});
  const soundOn = useRef(true);
  const reveal = useRef(0);
  const silence = useRef(0);
  const lock = useRef(null);                                     // releases this tab's hold on "one duel per browser"
  const searching = useRef(false);
  const duelNow = useRef(null);                                  // the duel as of the last render, for the answer handler
  const rpc = useRef(null);
  useEffect(() => { duelNow.current = duel; }, [duel]);
  useEffect(() => { spinNow.current = spin; }, [spin]);
  // GitHub Pages cannot send frame-ancestors or X-Frame-Options, so another site could load Plut00 in a hidden frame
  // and trick a click on it (clickjacking). Inside any frame the game does not draw: it only offers its own tab.
  useEffect(() => { try { if (window.top !== window.self) setFramed(true); } catch { setFramed(true); } }, []);

  useEffect(() => {
    try { if (localStorage.getItem('plut00.sound') === 'off') { setSound(false); soundOn.current = false; slotSound.setSound(false); } } catch {}
    try { if (localStorage.getItem('plut00.lower') === 'off') setLower(false); } catch {}
    wakeReferee();                                               // free hosting sleeps when idle
    let stopLobby = () => {}, gone = false;
    watchLobby(({ waiting: w }) => setWaiting(w)).then((stop) => { if (gone) stop(); else stopLobby = stop; }).catch(() => {});
    const stopWallets = watchWallets(setWallets);
    return () => { gone = true; stopLobby(); stopWallets?.(); };
  }, []);

  // the skull clips and the sounds load while the player reads the home screen
  useEffect(() => {
    const warm = () => LATER.forEach((url) => fetch(url).catch(() => {}));
    const id = window.requestIdleCallback ? window.requestIdleCallback(warm, { timeout: 2500 }) : setTimeout(warm, 1200);
    return () => (window.cancelIdleCallback ? window.cancelIdleCallback(id) : clearTimeout(id));
  }, []);

  const refreshBalance = useCallback(async (who = account) => {
    if (!who) return;
    rpc.current ||= createSolanaRpc(SOLANA_RPC);
    try { setLamports((await rpc.current.getBalance(who.address, { commitment: 'confirmed' }).send()).value); } catch { /* keep the last one */ }
  }, [account]);

  useEffect(() => {
    if (!account) return;
    refreshBalance();
    const id = setInterval(refreshBalance, 15_000);
    return () => clearInterval(id);
  }, [account, refreshBalance]);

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
    setSound(on); soundOn.current = on; slotSound.setSound(on);
    if (!on) Object.values(audio.current).forEach((a) => a.pause());
    try { localStorage.setItem('plut00.sound', on ? 'on' : 'off'); } catch {}
  };

  const connectWallet = async (choice) => {
    setNotice('');
    try {
      const w = await connect(choice, { onAccountChange: () => { setAccount(null); setLamports(null); setNotice('The wallet switched accounts. Connect again.'); } });
      setAccount(w);
      refreshBalance(w);
    } catch (error) {
      setNotice(/reject|denied|cancel/i.test(String(error?.message)) ? 'You declined in your wallet.' : String(error?.message || 'The wallet did not connect.'));
    }
  };
  const toggleLower = (on) => {
    setLower(on);
    try { localStorage.setItem('plut00.lower', on ? 'on' : 'off'); } catch {}
  };
  const disconnectWallet = async () => { await account?.disconnect(); setAccount(null); setLamports(null); };

  // what can be staked, in thousandths of a SOL: the balance less what the network fees need
  const funds = account && lamports != null && lamports > FEE_MARGIN ? Number((lamports - FEE_MARGIN) / 1_000_000n) : 0;

  const leave = useCallback(() => {
    clearTimeout(silence.current);
    try { match.current?.close(); } catch {}
    match.current = null;
    lock.current?.(); lock.current = null;
    searching.current = false;
  }, []);

  const findDuel = useCallback(async () => {
    if (match.current || searching.current || !account || funds < stake) return;
    searching.current = true;                                    // a second click or Enter while this one starts does nothing
    const bet = stake;
    let played = bet;                                            // what the duel is played for: less, if the rival had less
    setNotice('');
    setStatus(null);

    const release = await takeDuelLock();
    if (!release) {
      searching.current = false;
      setNotice('A duel is already open in another tab of this browser. Finish it there first.');
      return;
    }
    lock.current = release;
    setScreen('queue');

    let m;
    try {
      m = await createChainMatch({ wallet: account, name: short(account.address) });
    } catch {
      setNotice('The referee could not be reached. It may be waking up: try again in a minute.');
      setScreen('home'); leave();
      return;
    }
    match.current = m;
    let settled = false;
    const back = (message) => { setNotice(message); setScreen('home'); setDuel(null); leave(); refreshBalance(); };

    const finish = (outcome) => ({ answer, signature, sealed } = {}) => {
      if (settled) return;                                       // a result is applied once, whatever arrives after it
      settled = true;
      clearTimeout(silence.current);
      setDuel((d) => d && { ...d, phase: 'over', outcome, answer: answer ?? d.answer, settling: false });
      if (outcome !== 'draw' && !duelNow.current?.settling) play(outcome);
      leave();
      refreshBalance();
      reveal.current = setTimeout(() => { setResult({ outcome, stake: played, answer, signature, sealed }); setScreen('result'); }, 600);
    };

    m.on('status', (s) => { setStatus(s); if (s.step === 'deposited') refreshBalance(); });
    m.on('found', ({ opponent, pot, introMs }) => {
      played = Math.min(bet, Math.round(pot / 2));
      if (played < bet) refreshBalance();                        // the difference came back (or never left)
      setDuel({ opponent, pot, payout: settle(played).payout, introMs, phase: 'versus', question: null, left: 0, total: 0,
                missed: [], sent: [], lockedUntil: 0, lockMs: 0, rivalLockedUntil: 0,
                note: played < bet ? `Played for ${formatSol(played)}, your rival's stake. The rest stays in your wallet.` : '' });
      setScreen('duel');
      play('found');
      silence.current = setTimeout(lost, SILENCE_MS);
    });
    m.on('question', ({ question, seconds }) => setDuel((d) => d && { ...d, phase: 'question', question, left: seconds, total: seconds, note: '' }));
    m.on('countdown', (left) => setDuel((d) => d && { ...d, left }));
    m.on('wrong', ({ index }) => setDuel((d) => d && { ...d, missed: [...d.missed, index], sent: d.sent.filter((i) => i !== index), note: 'Wrong. Your answers are locked for a moment.' }));
    m.on('unsent', ({ index, reason }) => setDuel((d) => d && { ...d, sent: d.sent.filter((i) => i !== index), note: reason }));
    m.on('rival-wrong', () => setDuel((d) => d && { ...d, rivalLockedUntil: Date.now() + LOCK_MS, note: `${d.opponent.name} missed and is locked. Your move.` }));
    m.on('settling', ({ outcome, answer }) => {                  // the answer is known, the payout is on its way
      setDuel((d) => d && { ...d, phase: 'over', outcome, answer, settling: true });
      if (outcome !== 'draw') play(outcome);
    });
    m.on('win', finish('win'));
    m.on('lose', finish('lose'));
    m.on('draw', finish('draw'));
    m.on('refunded', () => back('Your stake is back in your wallet.'));
    m.on('failed', ({ reason }) => back(reason));
    m.on('offline', () => back('The referee could not be reached. It may be waking up: try again in a minute. Nothing was sent from your wallet.'));
    function lost() {
      if (match.current !== m) return;
      back('Lost the connection to the referee. Your stake is safe in the escrow and comes back to your wallet within a few minutes.');
    }
    m.onDrop?.(lost);
    m.send('join', { stake: bet, floor: lower ? STAKES[0] : bet });
  }, [funds, stake, lower, account, play, leave, refreshBalance]);

  const cancel = useCallback(() => match.current?.send('cancel'), []);

  const answer = useCallback((index) => {
    const d = duelNow.current;
    if (!d || d.phase !== 'question' || Date.now() < d.lockedUntil || d.missed.includes(index) || d.sent.includes(index)) return;
    // every answer locks the buttons for a moment (the program refuses a second one too soon); the chain decides
    const lockedUntil = Date.now() + LOCK_MS;
    duelNow.current = { ...d, sent: [...d.sent, index], lockedUntil };
    setDuel((now) => now && { ...now, sent: [...now.sent, index], lockedUntil, lockMs: LOCK_MS, note: 'Sent to the chain…' });
    match.current?.send('answer', index);
  }, []);

  // ---------- the lucky question ----------

  const closeMachine = useCallback(() => { clearInterval(tick.current); try { machine.current?.close(); } catch {} machine.current = null; }, []);
  const openMachine = useCallback(() => { setNotice(''); setSpin({ phase: 'ready' }); setScreen('slots'); }, []);

  const refreshPack = useCallback(async () => {
    if (!account) { setPack(null); return; }
    try { machine.current ||= await openSlots({ wallet: account }); setPack(await machine.current.pack()); } catch {}
  }, [account]);
  useEffect(() => { if (screen === 'slots') refreshPack(); }, [screen, refreshPack]);

  const buyPack = useCallback(async (count) => {
    if (spinning.current || packBusy || !account) return;
    setPackBusy(true); setNotice('');
    try {
      machine.current ||= await openSlots({ wallet: account });
      setPack(await machine.current.buyPack(slotStake, count, { onSign: () => setNotice('Approve the pack in your wallet.') }));
      setNotice('');
    } catch (error) {
      setNotice(String(error?.message || 'The pack was not bought.'));
    } finally { setPackBusy(false); refreshBalance(); }
  }, [account, packBusy, slotStake, refreshBalance]);

  const cashOut = useCallback(async () => {
    if (spinning.current || packBusy || !account) return;
    setPackBusy(true); setNotice('');
    try {
      machine.current ||= await openSlots({ wallet: account });
      await machine.current.closePack({ onSign: () => setNotice('Approve taking the spins back in your wallet.') });
      setPack(null); setNotice('');
    } catch (error) {
      setNotice(String(error?.message || 'The spins were not taken back.'));
    } finally { setPackBusy(false); refreshBalance(); }
  }, [account, packBusy, refreshBalance]);

  const doSpin = useCallback(async () => {
    const fromPack = Boolean(pack?.playable && pack.left > 0);
    if (spinning.current || packBusy || !account || (!fromPack && funds < slotStake)) return;
    spinning.current = true;
    slotSound.wake();                                   // from the click, so the browser lets the machine make sound
    setNotice('');
    clearInterval(tick.current);
    const stake = fromPack ? pack.stake : slotStake;
    let landed = false, final = null, asked = null;
    const showOver = (r) => {
      clearInterval(tick.current);
      setSpin({ phase: 'over', stake, stops: r.out.reels, outcome: r.out, question: r.question, chosen: r.chosen, answer: r.answer, paid: r.paid, fair: r.fair, signature: r.signature });
      // a win on the machine has its own short dark sound (three skulls play theirs from the machine); a loss is silent
      if (r.paid > 0 && r.out.kind !== 'jackpot') slotSound.win();
      refreshBalance();
      if (fromPack) refreshPack();
    };
    const onStopped = () => {
      landed = true;
      if (asked) {
        let left = asked.seconds;
        setSpin((x) => ({ ...x, phase: 'question', question: asked.question, left, total: left, chosen: null }));
        play('found');
        tick.current = setInterval(() => { left -= 1; setSpin((x) => (x?.phase === 'question' ? { ...x, left: Math.max(left, 0) } : x)); if (left <= 0) clearInterval(tick.current); }, 1000);
        if (final) showOver(final);
      } else if (final) showOver(final);
    };
    setSpin({ phase: 'spinning', stake, stops: null, note: 'Getting the machine ready…' });
    try {
      machine.current ||= await openSlots({ wallet: account });
      const r = await machine.current.spin(stake, {
        onSign: () => setSpin((x) => ({ ...x, note: 'Approve the spin in your wallet.' })),
        onRolling: () => { refreshBalance(); if (fromPack) setPack((p) => p && { ...p, left: p.left - 1 }); setSpin((x) => ({ ...x, note: 'The chain is reading the reels…' })); },
        onQuestion: ({ out, question, seconds }) => { asked = { question, seconds }; setSpin((x) => ({ ...x, stops: out.reels, outcome: out, onStopped, note: '' })); },
        fromPack,
      });
      if (!r.out) throw new Error(r.error || 'The spin could not be read back from the chain.');
      final = r;
      if (!asked) setSpin((x) => ({ ...x, stops: r.out.reels, outcome: r.out, onStopped, note: '' }));     // no question: the reels stop, then the verdict
      else if (landed) showOver(r);
    } catch (error) {
      clearInterval(tick.current);
      setSpin({ phase: 'ready' });
      setNotice(String(error?.message || 'The spin did not go through.'));
      closeMachine();
      refreshBalance();
      if (fromPack) refreshPack();
    } finally {
      spinning.current = false;
    }
  }, [account, funds, slotStake, pack, packBusy, play, refreshBalance, refreshPack, closeMachine]);

  const pickAnswer = useCallback((index) => {
    const x = spinNow.current;
    if (x?.phase !== 'question' || x.chosen != null || x.left <= 0) return;
    spinNow.current = { ...x, chosen: index };                     // a second key press before the render does nothing
    setSpin((y) => (y?.phase === 'question' ? { ...y, chosen: index } : y));
    machine.current?.pick(index).then((ok) => { if (!ok) setSpin((y) => (y?.phase === 'question' ? { ...y, chosen: null, note: 'Too late: the time to answer was over.' } : y)); });
  }, []);

  const goHome = useCallback(() => { closeMachine(); setScreen('home'); setDuel(null); setResult(null); setSpin(null); }, [closeMachine]);

  useEffect(() => () => { clearTimeout(reveal.current); leave(); closeMachine(); }, [leave, closeMachine]);

  if (framed) {
    return (
      <div className="shell framed">
        <p>Plut00 only runs in its own tab.</p>
        <a href="https://plut00.aeisone.com" target="_blank" rel="noopener noreferrer">Open plut00.aeisone.com ↗</a>
      </div>
    );
  }

  return (
    <div className="shell">
      <header className="top">
        <button className="wordmark" onClick={screen === 'duel' || (screen === 'slots' && spin?.phase !== 'ready' && spin?.phase !== 'over') ? undefined : screen === 'queue' ? cancel : goHome} aria-label="Plut00, home">PLUT00</button>
        {account && (
          <span className="balance" title="The connected wallet's balance on Solana devnet">
            <Rolling value={lamports != null ? Number(lamports / 1_000_000n) : 0} format={formatSol} data-testid="balance" /> devnet SOL
          </span>
        )}
      </header>

      <main className="stage">
        {screen === 'home' && (
          <Home funds={funds} stake={stake} onStake={setStake} account={account} wallets={wallets}
                onConnect={connectWallet} onDisconnect={disconnectWallet} waiting={waiting} lower={lower} onLower={toggleLower}
                notice={notice} sound={sound} onSound={toggleSound} onHowTo={() => setHowTo(true)} onFind={findDuel} onSlots={openMachine} />
        )}
        {screen === 'queue' && <Queue stake={stake} status={status} onCancel={cancel} />}
        {screen === 'duel' && duel && <Duel duel={duel} onAnswer={answer} />}
        {screen === 'slots' && (
          <Slots spin={spin} funds={funds} stake={slotStake} onStake={setSlotStake} onSpin={doSpin} onAnswer={pickAnswer}
                 onHome={goHome} account={account} notice={notice} pack={pack} packBusy={packBusy} onBuyPack={buyPack} onCashOut={cashOut} />
        )}
        {screen === 'result' && result && (
          <Result result={result} duel={duel} canReplay={Boolean(account) && funds >= stake}
                  onReplay={() => { setDuel(null); setResult(null); findDuel(); }} onHome={goHome} />
        )}
      </main>

      <footer className="foot">
        <p>Solana {CLUSTER}: test SOL with no value.</p>
      </footer>

      <HowTo open={howTo} onClose={() => setHowTo(false)} />
    </div>
  );
}
