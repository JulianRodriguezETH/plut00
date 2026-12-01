import { useEffect, useRef } from 'react';
import { FEE_PERCENT, LOCK_MS, ROUND_SECONDS } from '@/lib/rules.mjs';

// The Plut00 video. The player loads only while the dialog is open, from YouTube's no-cookie domain, in a sandbox:
// it can play and open YouTube in a new tab, but it cannot navigate this page, open forms or reach the wallet.
export const VIDEO_ID = '5FIU_kewzVM';

export default function HowTo({ open, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog ref={ref} className="howto" onClose={onClose} onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      <h2>How to play</h2>
      {open && (
        <div className="video">
          <iframe src={`https://www.youtube-nocookie.com/embed/${VIDEO_ID}?rel=0`} title="Plut00: how to play"
            loading="lazy" allow="encrypted-media; picture-in-picture; fullscreen" allowFullScreen
            sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="strict-origin-when-cross-origin" />
        </div>
      )}
      <a className="watch" href={`https://www.youtube.com/watch?v=${VIDEO_ID}`} target="_blank" rel="noopener noreferrer">
        Watch the video on YouTube ↗</a>
      <ol>
        <li>Choose a stake. Your rival puts up the same; a pink number shows rivals already waiting. If you also play
          for less, a rival with a smaller stake can take you on at theirs.</li>
        <li>One question appears, with four answers and {ROUND_SECONDS} seconds on the clock.</li>
        <li>The first right answer takes the pot, minus a {FEE_PERCENT}% house cut.</li>
        <li>Each answer locks you out for {LOCK_MS / 1000} seconds, and your rival is still playing.</li>
        <li>If nobody gets it in time, both stakes go back.</li>
      </ol>
      <p>Duels use SOL on Solana devnet, free test money with no value. Both stakes, the question and every answer go on
        chain, and the program itself pays the first right answer. Your wallet signs once, for the stake.</p>
      <button className="primary" onClick={onClose}>Got it</button>
    </dialog>
  );
}
