import { useEffect, useRef, useState } from 'react';
import { STAKES, formatSol } from '@/lib/rules.mjs';
import { asset } from '@/lib/base.mjs';
import { short as shortAddress } from '@/lib/wallet.mjs';

// `funds`: what can be staked, in thousandths of a SOL (the wallet's devnet SOL less the network fees).
// `waiting`: how many rivals wait at each stake. `lower`: whether the player also accepts to play for less.
export default function Home({ funds, stake, onStake, account, wallets, onConnect, onDisconnect, notice, sound, onSound, onHowTo, onFind, onSlots,
  waiting = {}, lower, onLower }) {
  const short = !account || funds < stake;
  const art = useRef(null);

  // a phone has no wallet extensions: the page has to be opened inside the wallet app's own browser
  const [phone, setPhone] = useState(false);
  const [here, setHere] = useState('');
  useEffect(() => {
    setPhone(/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (matchMedia('(pointer: coarse)').matches && window.innerWidth < 900));
    setHere(window.location.href);
  }, []);
  const inApp = (base) => `${base}${encodeURIComponent(here)}?ref=${encodeURIComponent(here ? new URL(here).origin : '')}`;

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

        {account ? (
          <>
            <div className="row">
              <div className="choice" role="radiogroup" aria-label="Stake, in devnet SOL, for each player">
                {STAKES.map((value) => {
                  const n = waiting[value] || 0;
                  return (
                    <button key={value} role="radio" aria-checked={stake === value} className="chip" disabled={funds < value} onClick={() => onStake(value)}
                            aria-label={`${formatSol(value)} SOL${n ? `, ${n} waiting` : ''}`} data-testid={`stake-${value}`}>
                      {formatSol(value)}{n > 0 && <i className="waiting" aria-hidden="true">{n}</i>}
                    </button>
                  );
                })}
              </div>
              <button className="primary" onClick={onFind} disabled={short}>Find a duel</button>
            </div>
            <div className="wallet muted">
              <label className="lower">
                <input type="checkbox" checked={lower} onChange={(e) => onLower(e.target.checked)} />
                Also play for less
              </label>
              <span className="sep" aria-hidden="true" />
              {account.icon && <img src={account.icon} alt="" width="16" height="16" />}{shortAddress(account.address)}
              <button className="textbutton" onClick={onDisconnect}>Disconnect</button>
            </div>
          </>
        ) : (
          <div className="row">
            {wallets.length
              ? wallets.map((w) => (
                <button key={w.name} className="primary" onClick={() => onConnect(w)}>
                  {w.icon && <img className="walleticon" src={w.icon} alt="" width="24" height="24" />}Connect {w.name}
                </button>
              ))
              : phone
                ? (
                  <>
                    <a className="primary" href={inApp('https://phantom.com/ul/browse/')}>Open in Phantom</a>
                    <a className="ghost" href={inApp('https://solflare.com/ul/v1/browse/')}>Open in Solflare</a>
                    <p className="muted full">To play, open Plut00 inside your wallet app, set to devnet. No wallet yet?{' '}
                      <a className="textlink" href="https://phantom.com/download" target="_blank" rel="noopener noreferrer">Get Phantom</a>.</p>
                  </>
                )
                : (
                  <p className="muted">To play you need a Solana wallet set to devnet.{' '}
                    <a className="textlink" href="https://phantom.com/download" target="_blank" rel="noopener noreferrer">Get Phantom</a>, then reload this page.</p>
                )}
          </div>
        )}

        {notice && <p className="notice" role="status">{notice}</p>}

        <nav className="links" aria-label="Game">
          <button onClick={onHowTo}>How to play</button>
          <button onClick={onSlots}>Slots</button>
          <button onClick={onSound} aria-pressed={sound}>{sound ? 'Sound on' : 'Sound off'}</button>
        </nav>
      </div>
    </section>
  );
}
