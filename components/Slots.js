import { useEffect, useRef } from 'react';
import Machine, { Symbol } from '@/components/Machine';
import Rolling from '@/components/Rolling';
import { SLOT_STAKES, JACKPOT_X, THEMES, CLOCKS, PRIZES } from '@/lib/slots.mjs';
import { formatSol } from '@/lib/rules.mjs';
import { explorer } from '@/lib/chain-match.mjs';
import { asset } from '@/lib/base.mjs';
import { SPIN_RENT } from '@/lib/chain-slots.mjs';

// packs of spins: one wallet signature for all of them, at exactly their stakes
const PACKS = [10, 25, 50];
const RENT = Number(SPIN_RENT) / 1_000_000;           // thousandths of SOL each spin's account holds while it is open
const depositOf = (count) => Math.ceil(count * RENT + 7);   // and the pack's own account and its key's float

const KEYS = ['1', '2', '3', '4'];

// The lucky question. One screen in four moments:
//   ready     the machine at rest; a stake and Spin under the frame
//   spinning  the reels turn (the wallet signs, the referee shows its seed, the chain reads the reels)
//   question  the reels have built a question: answer it before the clock runs out
//   over      what it paid, and the proof
export default function Slots({ spin, funds, stake, onStake, onSpin, onAnswer, onHome, account, notice, pack = null, packBusy = false, onBuyPack, onCashOut }) {
  const { phase = 'ready', stops = null, outcome = null, question = null, left = 0, total = 0, chosen = null, answer = null,
    paid = 0, signature = null, fair = null, note = '' } = spin || {};
  const inPack = Boolean(pack && pack.left > 0);
  const playable = inPack && pack.playable;
  const short = !account || packBusy || (playable ? false : inPack || funds < stake);
  const played = spin?.stake ?? stake;                  // what this spin put up (a pack's stake, or the chosen one)
  const again = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if (e.repeat || e.target.tagName === 'INPUT') return;
      if (phase === 'question') { const i = KEYS.indexOf(e.key); if (i >= 0 && i < question.options.length) onAnswer(i); }
      if ((phase === 'ready' || phase === 'over') && e.key === 'Enter' && e.target.tagName !== 'BUTTON' && !short) onSpin();
      if ((phase === 'ready' || phase === 'over') && e.key === 'Escape') onHome();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [phase, question, onAnswer, onSpin, onHome, short]);
  useEffect(() => { if (phase === 'over') again.current?.focus({ preventScroll: true }); }, [phase]);

  const asking = phase === 'question' || (phase === 'over' && question);
  const win = phase === 'over' && paid > 0;
  const skull = phase === 'spinning' ? 'loading' : phase === 'over' ? (win ? 'win' : 'lose') : 'still';
  const lit = phase === 'over' ? (outcome?.kind === 'jackpot' ? 'jackpot' : win ? 'win' : 'lose') : '';

  return (
    <section className={`screen slots is-${phase}${asking ? ' asking' : ''}`}>
      <div className="box">
        <div className="backdrop" aria-hidden="true">
          <picture className="ink"><img src={asset('/media/art-ink.webp')} alt="" width="960" height="1319" /></picture>
          <picture className="wash"><img src={asset('/media/art-wash.webp')} alt="" width="960" height="1319" /></picture>
        </div>
        <Machine stops={stops} spinning={phase === 'spinning'} compact={Boolean(asking)}
                 skull={asking && phase !== 'over' ? 'still' : skull} lit={lit} onStopped={spin?.onStopped} />

        {asking && question && (
          <div className="round ticket" key={question.id}>
            <div className={`clock${left <= 2 && phase === 'question' ? ' urgent' : ''}`} role="timer" aria-label={`${Math.max(left, 0)} seconds left`}>
              <span className="bar"><span style={{ animationDuration: `${total}s` }} /></span>
              <b>{Math.max(left, 0)}</b>
            </div>
            <h2 className="question">{question.question}</h2>
            <div className="answers">
              {question.options.map((text, i) => (
                <button key={text} style={{ '--i': i }} disabled={phase !== 'question' || chosen != null}
                        className={`answer${chosen === i ? ' sent' : ''}${phase === 'over' && i === answer ? ' right' : ''}${phase === 'over' && chosen === i && i !== answer ? ' missed' : ''}`}
                        onPointerDown={(e) => { if (e.button === 0) onAnswer(i); }} onClick={(e) => { if (e.detail === 0) onAnswer(i); }}>
                  <kbd>{KEYS[i]}</kbd><span>{text}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {phase === 'over' && !question && (
          <div className="verdict">
            <h2>{outcome?.kind === 'jackpot' ? 'Three skulls' : 'The skull ate it'}</h2>
          </div>
        )}
      </div>

      <div className="under">
        {phase === 'ready' && (
          <>
            <h1 className="line">Three reels build one question. Answer it in time and the prize multiplies your stake.</h1>
            {account ? (
              <Controls pack={pack} stake={stake} funds={funds} onStake={onStake} onSpin={onSpin} short={short}
                        packBusy={packBusy} onBuyPack={onBuyPack} onCashOut={onCashOut} />
            ) : <p className="muted">Connect a wallet on the home screen to play.</p>}
            <Paytable />
          </>
        )}

        {phase === 'spinning' && <p className="line" role="status">{note || 'The reels are turning…'}</p>}

        {phase === 'question' && (
          <p className="line" role="status">
            {note || (chosen != null ? 'Sent to the chain…' : `A right answer pays × ${outcome?.x ?? ''}: ${formatSol(Math.floor(stake * (outcome?.x || 0)))} devnet SOL. Press 1 to 4.`)}
          </p>
        )}

        {phase === 'over' && (
          <>
            <p className={`change${win ? '' : ' lost'}`}>
              <Rolling value={win ? paid - played : -played} start={0} ms={700} format={(n) => formatSol(n, { sign: true })} /> devnet SOL
            </p>
            <p className="line">
              {outcome?.kind === 'jackpot' && `× ${JACKPOT_X}, paid by the program straight away.`}
              {outcome?.kind === 'eaten' && 'A skull on the prize reel takes the stake. No question.'}
              {outcome?.kind === 'question' && (win ? 'Right, and in time.' : chosen == null ? 'The clock ran out.' : 'Wrong answer.')}
              {fair === true && ' The reels match the seed the referee committed before your spin.'}
            </p>
            {fair === false && <p className="notice">The reels do not match the referee&rsquo;s committed seed.</p>}
            {signature && <a className="chainlink" href={explorer(signature)} target="_blank" rel="noopener noreferrer">See it on Solana Explorer</a>}
            <Controls pack={pack} stake={stake} funds={funds} onStake={onStake} onSpin={onSpin} short={short} again={again}
                      packBusy={packBusy} onBuyPack={onBuyPack} onCashOut={onCashOut} onHome={onHome} />
          </>
        )}

        {notice && <p className="notice" role="status">{notice}</p>}
      </div>
    </section>
  );
}

/**
 * Under the machine: a stake and Spin, and the packs; while a pack has spins, Spin plays the next one (no wallet)
 * and Cash out takes the rest back.
 */
function Controls({ pack, stake, funds, onStake, onSpin, short, again, packBusy, onBuyPack, onCashOut, onHome }) {
  if (pack && pack.left > 0) {
    return (
      <div className="packed">
        <div className="row">
          {pack.playable && (
            <button ref={again} className="primary" onClick={onSpin} disabled={short}>
              Spin <span className="left">{pack.left} left</span>
            </button>
          )}
          <button className="ghost" onClick={onCashOut} disabled={packBusy}>Cash out {pack.left}</button>
          {onHome && <button className="ghost" onClick={onHome}>Home</button>}
        </div>
        <p className="muted small">
          {pack.playable
            ? `A pack at ${formatSol(pack.stake)} a spin: no wallet approval until it runs out.`
            : `Your pack's key is in another browser. Cash out returns its ${pack.left} spins to your wallet.`}
        </p>
      </div>
    );
  }
  return (
    <div className="packed">
      <div className="row">
        <div className="choice" role="radiogroup" aria-label="Stake, in devnet SOL">
          {SLOT_STAKES.map((value) => (
            <button key={value} role="radio" aria-checked={stake === value} className="chip" disabled={funds < value} onClick={() => onStake(value)}>
              {formatSol(value)}
            </button>
          ))}
        </div>
        <button ref={again} className="primary" onClick={onSpin} disabled={short}>{onHome ? 'Spin again' : 'Spin'}</button>
        <span className="packs" role="group" aria-label="Or buy a pack of spins, one approval for all of them">
          {PACKS.map((count) => (
            <button key={count} className="chip pack" disabled={packBusy || funds < count * stake + depositOf(count)} onClick={() => onBuyPack(count)}
                    title={`One approval for ${count} spins at ${formatSol(stake)}. Each holds ${formatSol(Math.ceil(RENT))} SOL of account rent until it closes, then it comes back.`}>
              <b>{count} spins</b> <span>{formatSol(count * stake)}</span>
            </button>
          ))}
        </span>
        {onHome && <button className="ghost" onClick={onHome}>Home</button>}
      </div>
    </div>
  );
}

/** What each reel means, in one line each. */
function Paytable() {
  return (
    <details className="paytable">
      <summary>What the reels mean</summary>
      <dl>
        <dt><Symbol reel={0} index={0} size="small" /></dt>
        <dd>Theme: where the question comes from. A skull: any theme.</dd>
        <dt><Symbol reel={1} index={0} size="small" /></dt>
        <dd>Clock: seconds to answer ({CLOCKS.filter((c) => c.key !== 'skull').map((c) => c.seconds).join(', ')}). A skull: 3.</dd>
        <dt><Symbol reel={2} index={3} size="small" /></dt>
        <dd>Prize: a right answer pays the stake × {PRIZES.filter((p) => p.bps).map((p) => p.bps / 10_000).join(', ')}. A skull eats the stake.</dd>
        <dt><Symbol reel={0} index={THEMES.length - 1} size="small" /></dt>
        <dd>Three skulls: × {JACKPOT_X}, no question.</dd>
      </dl>
      <p className="small">
        A pack of {PACKS.join(', ')} spins costs exactly their stakes, with one wallet approval for all of them; the page
        spins them for you after that. Each spin&rsquo;s account also holds {formatSol(Math.ceil(RENT))} SOL of rent while it
        is open, which comes back to your wallet as it closes. Cash out returns the spins you have not played.
      </p>
    </details>
  );
}
