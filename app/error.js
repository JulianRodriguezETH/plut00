'use client';
// If a screen throws, the game says so and offers a way back instead of leaving a blank page.
// A stake already in a duel is safe in the escrow program on chain: the referee or the time limit returns it.

export default function Error({ reset }) {
  return (
    <div className="shell">
      <header className="top"><span className="wordmark">PLUT00</span></header>
      <main className="stage">
        <section className="screen fault">
          <div className="box">
            <div className="scene"><h2>Something broke.</h2></div>
          </div>
          <div className="under">
            <p className="line">The duel could not go on. Any stake already in a duel is safe in the escrow and comes back to your wallet.</p>
            <div className="row">
              <button className="primary" onClick={() => window.location.reload()}>Reload the game</button>
              <button className="ghost" onClick={reset}>Try again</button>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
