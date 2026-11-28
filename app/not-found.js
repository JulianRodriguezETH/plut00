import { asset } from '@/lib/base.mjs';
export const metadata = { title: 'Not here | Plut00' };

export default function NotFound() {
  return (
    <div className="shell">
      <header className="top"><a className="wordmark" href={asset('/')}>PLUT00</a></header>
      <main className="stage">
        <section className="screen fault">
          <div className="box">
            <div className="scene"><h2>Nothing down here.</h2></div>
          </div>
          <div className="under">
            <p className="line">This page does not exist. The duel is one floor up.</p>
            <div className="row"><a className="primary" href={asset('/')}>Go to the game</a></div>
          </div>
        </section>
      </main>
    </div>
  );
}
