'use client';
// If a screen throws, the game says so and offers a way back instead of leaving a blank page.
// A stake that was on the table is returned the next time the page loads (see lib/purse.mjs).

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
            <p className="line">The duel could not go on. If a stake was on the table, it is back in your purse.</p>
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
