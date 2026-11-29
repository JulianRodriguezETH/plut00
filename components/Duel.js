import { useEffect, useState } from 'react';
import { formatSol } from '@/lib/rules.mjs';

const KEYS = ['1', '2', '3', '4'];

// Re-renders once when `until` (a timestamp) passes, and says whether it is still ahead.
function useUntil(until) {
  const [, tick] = useState(0);
  const pending = Date.now() < until;
  useEffect(() => {
    if (!pending) return;
    const id = setTimeout(() => tick((n) => n + 1), until - Date.now() + 20);
    return () => clearTimeout(id);
  }, [pending, until]);
  return pending;
}

export default function Duel({ duel, onAnswer }) {
  const { opponent, pot, payout, phase, question, left, total, missed, sent = [], lockedUntil, lockMs, rivalLockedUntil, introMs, outcome, answer, note } = duel;
  const locked = useUntil(lockedUntil);
  const rivalLocked = useUntil(rivalLockedUntil);
  const over = phase === 'over';
  const open = phase === 'question';

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => {
      const i = KEYS.indexOf(e.key);
      if (i >= 0 && i < question.options.length && !e.repeat) onAnswer(i);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onAnswer, question, open]);

  const closing = over
    ? (outcome === 'win' ? 'Right. The pot is yours.' : outcome === 'lose' ? `${opponent.name} got it first.` : 'Time. Nobody got it.')
      + (duel.settling ? ' Paying out on Solana…' : '')
    : '';

  return (
    <section className={`screen duel is-${phase}`}>
      <div className="box">
      <div className="sides">
        <span className={`side you${locked && !over ? ' locked' : ''}`}>You{locked && !over && <i className="tag">locked</i>}</span>
        <i className="rule" aria-hidden="true" />
        <span className="pot" title={`The first right answer takes ${formatSol(payout)}`}>Pot <b>{formatSol(pot)}</b></span>
        <i className="rule" aria-hidden="true" />
        <span className={`side rival${rivalLocked && !over ? ' locked' : ''}`}>
          {opponent.name}<i className="tag">{rivalLocked && !over ? 'locked' : opponent.bot ? 'bot' : ''}</i>
          {rivalLocked && !over && <span key={rivalLockedUntil} className="burn" aria-hidden="true" />}
        </span>
      </div>

      {phase === 'versus' || !question ? (
        <div className="versus">
          <p className="vs-you">You</p>
          <p className="vs-mid">against</p>
          <p className="vs-rival">{opponent.name}</p>
          <span className="fuse" aria-hidden="true"><span style={{ animationDuration: `${introMs}ms` }} /></span>
        </div>
      ) : (
        <div className="round" key={question.id}>
          <div className={`clock${left <= 4 && !over ? ' urgent' : ''}`} role="timer" aria-label={`${Math.max(left, 0)} seconds left`}>
            <span className="bar"><span style={{ animationDuration: `${total}s` }} /></span>
            <b data-testid="clock">{Math.max(left, 0)}</b>
          </div>

          <h2 className="question" data-question={question.id}>{question.question}</h2>

          <div className={`answers${locked && !over ? ' locked' : ''}`} style={{ '--lock': `${lockMs}ms` }}>
            {question.options.map((text, i) => {
              const miss = missed.includes(i) && !(over && i === answer);
              const waiting = sent.includes(i) && !over;
              return (
                <button key={text} style={{ '--i': i }}
                        className={`answer${miss ? ' missed' : ''}${waiting ? ' sent' : ''}${over && i === answer ? ' right' : ''}`}
                        disabled={over || locked || miss || waiting}
                        onPointerDown={(e) => { if (e.button === 0) onAnswer(i); }}
                        onClick={(e) => { if (e.detail === 0) onAnswer(i); }}>
                  <kbd>{KEYS[i]}</kbd>
                  <span>{text}</span>
                </button>
              );
            })}
            {locked && !over && <span key={lockedUntil} className="burn" aria-hidden="true" />}
          </div>

        </div>
      )}
      </div>
      <div className="under">
        <p className={`line note${over ? ` ${outcome}` : ''}`} role="status" aria-live="polite">
          {closing || note || (phase === 'question' ? 'Click an answer or press 1 to 4.' : 'Get ready.')}
        </p>
      </div>
    </section>
  );
}
