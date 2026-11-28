import { useEffect } from 'react';
import { formatSol } from '@/lib/rules.mjs';
import { asset } from '@/lib/base.mjs';

export default function Queue({ stake, mode, onCancel }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <section className="screen queue" aria-live="polite">
      <div className="box">
        <div className="scene">
          <video className="skull" src={asset('/media/skull-loading.mp4')} autoPlay muted loop playsInline width="480" height="480" aria-hidden="true" />
          <h2>Looking for a rival<span className="dots" aria-hidden="true" /></h2>
        </div>
      </div>
      <div className="under">
        <p className="line">{formatSol(stake)} SOL is on the table{mode === 'live' ? '. Waiting for someone with the same stake.' : '.'}</p>
        <div className="row">
          <button className="primary" onClick={onCancel}>Cancel and take it back</button>
        </div>
      </div>
    </section>
  );
}
