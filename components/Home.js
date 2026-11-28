import { useEffect, useRef } from 'react';
import { STAKES, formatSol } from '@/lib/rules.mjs';
import { asset } from '@/lib/base.mjs';

export default function Home({ purse, stake, onStake, mode, onMode, live, notice, sound, onSound, onHowTo, onFind, onRefill, onName }) {
  const broke = purse.balance < STAKES[0];
  const short = purse.balance < stake;
  const art = useRef(null);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Enter' && !e.repeat && !short && e.target.tagName !== 'INPUT' && e.target.tagName !== 'BUTTON') onFind(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onFind, short]);

  // the drawing leans a little towards the pointer; the pink wash leans further, so it sits in front of the ink
  useEffect(() => {
    if (!matchMedia('(pointer: fine)').matches || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    const move = (e) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        art.current?.style.setProperty('--px', (e.clientX / window.innerWidth - 0.5).toFixed(3));
        art.current?.style.setProperty('--py', (e.clientY / window.innerHeight - 0.5).toFixed(3));
      });
    };
    window.addEventListener('pointermove', move, { passive: true });
    return () => { window.removeEventListener('pointermove', move); cancelAnimationFrame(frame); };
  }, []);

  return (
    <section className="screen home">
      <div className="box">
        <div className="art" ref={art}>
          <picture className="ink">
            <source media="(max-width: 760px)" srcSet={asset('/media/art-ink-small.webp')} />
            <img src={asset('/media/art-ink.webp')} alt="Ink drawing: riders, a bull and a bird tangled together" width="960" height="1319" fetchPriority="high" />
          </picture>
          <picture className="wash" aria-hidden="true">
            <source media="(max-width: 760px)" srcSet={asset('/media/art-wash-small.webp')} />
            <img src={asset('/media/art-wash.webp')} alt="" width="960" height="1319" />
          </picture>
        </div>
      </div>

      <div className="under">
        <h1 className="line">One question. The first right answer takes the pot.</h1>

        {live && (
          <div className="row">
            <div className="choice" role="radiogroup" aria-label="Rival">
              {[['practice', 'Practice bot'], ['live', 'Another player']].map(([value, label]) => (
                <button key={value} role="radio" aria-checked={mode === value} className="chip" onClick={() => onMode(value)}>{label}</button>
              ))}
            </div>
            {mode === 'live' && (
              <label className="name">
                Your name
                <input value={purse.name} maxLength={16} placeholder="Shade" onChange={(e) => onName(e.target.value)} />
              </label>
            )}
          </div>
        )}

        <div className="row">
          <div className="choice" role="radiogroup" aria-label="Stake, in SOL, for each player">
            {STAKES.map((value) => (
              <button key={value} role="radio" aria-checked={stake === value} className="chip" disabled={purse.balance < value} onClick={() => onStake(value)}>
                {formatSol(value)}
              </button>
            ))}
          </div>
          {broke
            ? <button className="primary" onClick={onRefill}>Refill to 1.000</button>
            : <button className="primary" onClick={onFind} disabled={short}>Find a duel</button>}
        </div>

        {notice && <p className="notice" role="status">{notice}</p>}

        <nav className="links" aria-label="Game">
          <button onClick={onHowTo}>How to play</button>
          <button onClick={onSound} aria-pressed={sound}>{sound ? 'Sound on' : 'Sound off'}</button>
        </nav>
      </div>
    </section>
  );
}
