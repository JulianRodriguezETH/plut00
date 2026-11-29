import { useEffect, useRef } from 'react';
import Rolling from '@/components/Rolling';
import { formatSol, settle } from '@/lib/rules.mjs';
import { asset } from '@/lib/base.mjs';
import { explorer } from '@/lib/chain-match.mjs';

const TITLE = { win: 'You win', lose: 'You lose', draw: 'Nobody got it' };

export default function Result({ result, duel, canReplay, onReplay, onHome }) {
  const { outcome, stake, answer, signature, sealed } = result;
  const { net } = settle(stake);
  const change = outcome === 'win' ? net : outcome === 'lose' ? -stake : 0;
  const rival = duel?.opponent?.name || 'Your rival';
  const right = duel?.question?.options[answer];

  // Enter plays again at once; the focus is given without scrolling the page on a short screen
  const again = useRef(null);
  useEffect(() => { again.current?.focus({ preventScroll: true }); }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Enter' && canReplay && e.target.tagName !== 'BUTTON') onReplay();
      if (e.key === 'Escape') onHome();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onReplay, onHome, canReplay]);

  return (
    <section className={`screen result ${outcome}`} aria-live="polite">
      <div className="box">
        <div className="scene">
          {outcome === 'draw'
            ? <img className="skull still" src={asset('/media/skull.webp')} alt="" width="320" height="320" />
            : <video className="skull" src={asset(`/media/skull-${outcome}.mp4`)} autoPlay muted loop playsInline width="480" height="480" aria-hidden="true" />}
          <h2 data-testid="outcome">{TITLE[outcome]}</h2>
          <p className="change">
            <Rolling value={change} start={0} ms={700} format={(n) => (outcome === 'draw' ? formatSol(0) : formatSol(n, { sign: true }))} /> devnet SOL
          </p>
        </div>
      </div>
      <div className="under">
        <p className="line">
          {outcome === 'win' && (duel?.question ? `You answered before ${rival}.` : `${rival} left the duel.`)}
          {outcome === 'lose' && `${rival} got there first.`}
          {outcome === 'draw' && 'Time ran out. Both stakes went back.'}
          {right && <> The answer was <q>{right}</q>{sealed === true && <span data-testid="sealed">, sealed on chain before the question</span>}.</>}
        </p>
        {sealed === false && <p className="notice" data-testid="sealed">The referee&rsquo;s answer does not match what it sealed on chain.</p>}
        {(signature
          ? <a className="chainlink" href={explorer(signature)} target="_blank" rel="noopener noreferrer">See the payout on Solana Explorer</a>
          : <p className="notice">The payout is still on its way. If it does not arrive, the referee pays it within a minute.</p>)}
        <div className="row">
          <button ref={again} className="primary" onClick={onReplay} disabled={!canReplay}>Duel again</button>
          <button className="ghost" onClick={onHome}>Home</button>
        </div>
      </div>
    </section>
  );
}
