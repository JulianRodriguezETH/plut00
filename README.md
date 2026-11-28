<p align="center">
  <img src="docs/hero.jpg" alt="Plut00: an ink drawing of riders, a bull and a bird, breaking out of a thin white frame on black" width="100%">
</p>

# Plut00

One question, two players, one pot. The first right answer takes it.

Plut00 is a trivia duel. Both players put up the same stake and see the same question at the same instant, with twelve
seconds on the clock. The first right answer takes the pot, minus a 5% cut. A wrong answer locks you out for five
seconds while your rival keeps playing. If nobody gets it, both stakes go back.

Plut00 began as a wager game on Solana. This version keeps the game and the art, and replaces the money with play SOL
kept in your browser: there is no wallet, no blockchain and nothing to lose, so anyone can open it and play.

<p align="center">
  <img src="docs/duel.gif" alt="A full duel: the home screen, the search, the introduction, a wrong answer and its lock, the right answer and the result" width="800">
</p>

| Home | The introduction |
| --- | --- |
| ![The home screen: the drawing in its frame, three stakes and one button](docs/home.jpg) | ![You against a rival, before the question appears](docs/versus.jpg) |
| **The question** | **The result** |
| ![A question with four answers, the clock and the pot](docs/duel.jpg) | ![The result of a duel, with the change in the purse](docs/result.jpg) |

## Play it

You need Node 20.9 or newer.

```sh
npm install
npm run dev          # http://localhost:3000
```

You play against one of five bots named after Pluto's underworld. Each has its own speed and aim: Charon is slow and
sure, Cerberus bites first and thinks later.

Keys: `Enter` finds a duel and plays again, `1` to `4` answer, `Esc` cancels a search.

### Against another person

The site can also pair two people through a small match server.

```sh
npm run server                                                # the match server, on port 4000
NEXT_PUBLIC_MATCH_SERVER=http://localhost:4000 npm run dev    # the site, with "Another player" on the home screen
```

Open the site in two browsers, choose "Another player" and the same stake in both, and find a duel.

When the server runs somewhere other than your machine, tell it which site may connect:

| Variable | Where | What it does |
| --- | --- | --- |
| `NEXT_PUBLIC_MATCH_SERVER` | site, at build time | Address of the match server. Unset: bots only. |
| `NEXT_PUBLIC_BASE_PATH` | site, at build time | Only when the site is served from a folder, for example `/plut00`. |
| `ALLOWED_ORIGIN` | server | Sites that may connect, comma-separated. Unset: only `localhost`. |
| `PORT` | server | Port to listen on. Default 4000. |
| `TRUST_PROXY` | server | Set to `1` behind your own reverse proxy, to count connections by visitor. |

## Build and publish

```sh
npm run build        # writes the whole site to ./out
npm run preview      # serves ./out on http://localhost:3000, with its security headers
```

`out/` is plain files: any static host will serve it. The build also writes `out/_headers`, which Cloudflare Pages and
Netlify apply by themselves. `.github/workflows/pages.yml` publishes the site to GitHub Pages when you run it from the
Actions tab.

## How it is made

| Path | What is in it |
| --- | --- |
| `app/page.js` | The flow of the game: home, search, duel, result. |
| `components/` | One file per screen. |
| `lib/rules.mjs` | Stakes, clock, lock, cut, and how a question is drawn. Shared by the browser and the server. |
| `lib/practice.mjs` | The bots. A duel played entirely in the browser. |
| `lib/live.mjs` | A duel against a person. Checks everything the server sends. |
| `lib/purse.mjs` | The play-money purse in `localStorage`, and its repair. |
| `lib/questions.mjs` | The questions. |
| `server/index.mjs` | The match server (socket.io). It referees; it holds no money. |
| `scripts/harden.mjs` | Runs after the build and writes the Content-Security-Policy. |
| `test/`, `scripts/e2e.mjs` | The tests. |

The bots and the server speak the same events, so the screens do not know which one they face:

```
you send   join { stake }            answer <index>            cancel
you get    waiting                   found { opponent, pot, introMs }
           question { question, seconds }                      countdown <seconds>
           wrong { lockMs }          rival-wrong
           win { payout, answer }    lose { answer }           draw { answer }     refunded
```

`found` arrives first and the question follows a moment later, so both players read it at the same time.

## Security and robustness

**The server is the referee.** The right answer never leaves the server until the duel is over. The clock, the lock and
who answered first are decided on the server, not in the browser. Every message is checked for shape and range before
use, and a handler that throws cannot stop the process. Each connection has a message budget and a size limit, each
address a connection limit, and only the sites in `ALLOWED_ORIGIN` may connect.

**The browser trusts nothing either.** What arrives from the match server is checked before it reaches the screen. The
purse in `localStorage` is repaired on every read, so a value edited by hand or left half-written cannot break the page.

**The page runs only its own code.** The build writes a Content-Security-Policy that allows the site's own files and
nothing else: no inline script beyond the ones Next generates (allowed one by one, by hash), no outside host, no frame
around the page. Fonts, images, clips and sounds are served by the site itself, so playing makes no request to anyone
else.

**Nothing is lost on the way.** A stake on the table comes back if the tab is closed, reloaded or crashes, if the match
server stops answering, or if a screen fails. Only one tab per browser can be in a duel. A result is applied once.

**The dependencies are few and current.** Six packages at run time (Next, React and React DOM, socket.io-client and two
fonts), with no known vulnerabilities in `npm audit` at the time of writing. The tests run `npm audit` on every push.

A version with real money would need more than this: accounts, escrow on the server side, and a licence to operate.
That is why this one has none.

## Tests

```sh
npm test             # 28 tests: the rules, the purse, the bots, the checks on server messages, the match server
npm run test:e2e     # 11 checks in a real browser; needs Playwright (npm i -D playwright)
```

The browser run plays duels with keyboard, mouse and touch, reloads in the middle of one, opens a second tab, breaks
the purse on purpose, pits two players against each other through the server, and then stops the server mid-search.

## Credits

Made by **Juan Sebastián Pineda** ([@harucito](https://github.com/harucito)) and **Julián Rodríguez**
([@JulianRodriguezETH](https://github.com/JulianRodriguezETH)).

The drawing, the skull animations and the sounds are by Julián Rodríguez.

Type: Jersey 10 and Jersey 20, by The Soft Type Project Authors, under the SIL Open Font License.

## Licence

The code is under the [MIT licence](LICENSE). The drawing, the skull clips and the sounds in `public/media` and `docs`
are not: they are © Julián Rodríguez, all rights reserved, and are here to be seen and heard as part of Plut00, not
reused.
