import { useEffect, useRef } from 'react';
import Machine, { Symbol } from '@/components/Machine';
import Rolling from '@/components/Rolling';
import { SLOT_STAKES, JACKPOT_X, THEMES, CLOCKS, PRIZES } from '@/lib/slots.mjs';
import { formatSol } from '@/lib/rules.mjs';
import { explorer } from '@/lib/chain-match.mjs';
import { asset } from '@/lib/base.mjs';

const KEYS = ['1', '2', '3', '4'];

// The lucky question. One screen in four moments:
//   ready     the machine at rest; a stake and Spin under the frame
//   spinning  the reels turn (the wallet signs, the referee shows its seed, the chain reads the reels)
//   question  the reels have built a question: answer it before the clock runs out
//   over      what it paid, and the proof
export default function Slots({ spin, funds, stake, onStake, onSpin, onAnswer, onHome, account, notice }) {
  const { phase = 'ready', stops = null, outcome = null, question = null, left = 0, total = 0, chosen = null, answer = null,
    paid = 0, signature = null, fair = null, note = '' } = spin || {};
  const short = !account || funds < stake;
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
              <div className="row">
                <div className="choice" role="radiogroup" aria-label="Stake, in devnet SOL">
                  {SLOT_STAKES.map((value) => (
                    <button key={value} role="radio" aria-checked={stake === value} className="chip" disabled={funds < value} onClick={() => onStake(value)}>
                      {formatSol(value)}
                    </button>
                  ))}
                </div>
                <button className="primary" onClick={onSpin} disabled={short}>Spin</button>
              </div>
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
              <Rolling value={win ? paid - stake : -stake} start={0} ms={700} format={(n) => formatSol(n, { sign: true })} /> devnet SOL
            </p>
            <p className="line">
              {outcome?.kind === 'jackpot' && `× ${JACKPOT_X}, paid by the program straight away.`}
              {outcome?.kind === 'eaten' && 'A skull on the prize reel takes the stake. No question.'}
              {outcome?.kind === 'question' && (win ? 'Right, and in time.' : chosen == null ? 'The clock ran out.' : 'Wrong answer.')}
              {fair === true && ' The reels match the seed the referee committed before your spin.'}
            </p>
            {fair === false && <p className="notice">The reels do not match the referee&rsquo;s committed seed.</p>}
            {signature && <a className="chainlink" href={explorer(signature)} target="_blank" rel="noopener noreferrer">See it on Solana Explorer</a>}
            <div className="row">
              <button ref={again} className="primary" onClick={onSpin} disabled={short}>Spin again</button>
              <button className="ghost" onClick={onHome}>Home</button>
            </div>
          </>
        )}

        {notice && <p className="notice" role="status">{notice}</p>}
      </div>
    </section>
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
    </details>
  );
}
