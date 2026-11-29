import { useEffect } from 'react';
import { formatSol } from '@/lib/rules.mjs';
import { asset } from '@/lib/base.mjs';

// What the wallet is being asked to do, in a devnet duel.
const STEP = {
  sign: 'Approve the deposit in your wallet.',
  send: 'Sending your stake to Solana…',
  deposited: 'Your stake is in the escrow. Waiting for a rival with the same stake.',
};

export default function Queue({ stake, status, onCancel }) {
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
          <h2>{status?.step === 'sign' ? 'Check your wallet' : 'Looking for a rival'}<span className="dots" aria-hidden="true" /></h2>
        </div>
      </div>
      <div className="under">
        <p className="line">
          {STEP[status?.step] || `Stake: ${formatSol(stake)} devnet SOL.`}
        </p>
        <div className="row">
          <button className="primary" onClick={onCancel} disabled={status?.step === 'send'}>Cancel and take it back</button>
        </div>
      </div>
    </section>
  );
}
