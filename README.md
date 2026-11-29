<p align="center">
  <img src="docs/hero.jpg" alt="Plut00: an ink drawing of riders, a bull and a bird, breaking out of a thin white frame on black" width="100%">
</p>

# Plut00

One question, two players, one pot. The first right answer takes it.

Plut00 is a trivia duel on Solana. Both players put up the same stake and see the same question at the same instant,
with twelve seconds on the clock. The first right answer takes the pot, minus a 5% cut. A wrong answer locks you out
for five seconds while your rival keeps playing. If nobody gets it, both stakes go back.

The stakes never pass through anyone's hands: each duel is an account of an escrow program on chain, which holds both
stakes and pays the winner when the referee names them. Plut00 runs on **Solana devnet**, where SOL is free test money
with no value.

<p align="center">
  <img src="docs/duel.gif" alt="A full duel: connecting a wallet, the deposit, the introduction, the question, the right answer and the payout" width="800">
</p>

## How a duel works

```
   player A                         referee (server/index.mjs)                 player B
      │  join {stake}                         │                                    │
      │ ◄──────────── create {duelId} ─────── │                                    │
      │  create_duel: stake → escrow ──────── chain ──► the referee reads it back   │
      │                                       │ ◄────────────────── join {stake}   │
      │                                       │ ── sign-join {tx, co-signed} ────► │
      │                                       │   join_duel: stake → escrow ◄───── │
      │                                       │   the referee reads it back        │
      │ ◄─────────── found · question · countdown · wrong · rival-wrong ─────────► │
      │                                       │  settle(winner) ──► chain:          │
      │                                       │  pot − 5% to the winner, 5% to the  │
      │ ◄──────────── win / lose / draw {signature} ─────────────────────────────► │
```

- **A deposit only counts once it is on chain.** The referee reads every stake back from the escrow account before a
  duel starts; a browser that says "I paid" without paying gets nothing.
- **The referee can only name a result.** It can pay the winner, call a tie (both stakes back) or return an open duel to
  its player. It cannot send the stakes anywhere else, and the fee is capped at 10% by the program.
- **Nothing can get stuck.** Leaving while waiting returns the stake. Every minute the referee looks for duels left
  behind (a closed tab, a restart) and returns them. If the referee were gone for good, anyone can call the program's
  `expire` after ten minutes and both stakes go back to their players.
- **The browser checks what it signs.** Before the wallet is asked to sign the join the referee sends, the page checks
  that it does exactly one thing: this wallet joins this duel of this program, and nothing else.

## Play it

Open the site, connect Phantom or Solflare set to **devnet**, pick a stake and find a duel. Devnet SOL is free at
[faucet.solana.com](https://faucet.solana.com).

Keys: `Enter` finds a duel and plays again, `1` to `4` answer, `Esc` cancels a search.

## Run it yourself

You need Node 20.9 or newer. The escrow program is already on devnet at
`6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX`; to deploy your own, see [`chain/README.md`](chain/README.md).

```sh
npm install
REFEREE_SECRET_KEY="$(cat referee.json)" npm run server                 # the referee, on port 4000
NEXT_PUBLIC_MATCH_SERVER=http://localhost:4000 npm run dev              # the site, on port 3000
```

| Variable | Where | What it does |
| --- | --- | --- |
| `NEXT_PUBLIC_MATCH_SERVER` | site, at build time | Address of the referee. |
| `NEXT_PUBLIC_SOLANA_RPC` | site, at build time | Solana RPC. Default `https://api.devnet.solana.com`. |
| `NEXT_PUBLIC_ESCROW_PROGRAM` | site and referee | The escrow program, if you deployed your own. |
| `NEXT_PUBLIC_BASE_PATH` | site, at build time | Only when the site is served from a folder, for example `/plut00`. |
| `REFEREE_SECRET_KEY` | referee | The referee keypair, as `solana-keygen` writes it. Keep it secret. |
| `SOLANA_RPC` | referee | Solana RPC. Default devnet. |
| `ALLOWED_ORIGIN` | referee | Sites that may connect, comma-separated. Unset: only `localhost`. |
| `TRUST_PROXY` | referee | `1` behind your own reverse proxy, to count connections by visitor. |

The site is static (`npm run build` writes `./out`) and `.github/workflows/pages.yml` publishes it to GitHub Pages on
every push to `main`. `render.yaml` describes the referee for Render.

## How it is made

| Path | What is in it |
| --- | --- |
| `chain/programs/plut00_escrow` | The escrow program (Rust, Anchor 1.2): `create_duel`, `join_duel`, `settle`, `cancel`, `expire`. |
| `lib/escrow.mjs` | Instructions, accounts and transactions for the program, shared by the browser and the referee. |
| `lib/chain-match.mjs` | A duel from the browser's side: deposits through the wallet, and what the referee says, checked. |
| `lib/wallet.mjs` | Wallets through the Wallet Standard: Phantom, Solflare, Backpack, with no wallet-specific code. |
| `server/index.mjs` | The referee (socket.io): pairs players, asks the question, has the program pay. |
| `lib/rules.mjs`, `lib/questions.mjs` | Stakes, clock, lock, cut, and the questions. |
| `app/`, `components/` | The page and one file per screen. |
| `scripts/harden.mjs` | Runs after the build and writes the Content-Security-Policy. |
| `scripts/chain-setup.mjs` | Sets the program's rules on chain (referee, treasury, fee, stake limits, time limit). |

## Security

- **The program** checks every account it is given: the duel by its seeds, each player against the duel, the treasury
  and the referee against the config. Rules can only be set by the program's upgrade authority. A duel can be joined only
  with the referee's signature, only once, and never by its own creator. Every payout keeps the account rent-exempt
  until it closes.
- **The referee** keeps its key in an environment variable and never in the code, trusts no message from a browser,
  keeps the right answer to itself until the duel is over, and limits messages, connections and origins.
- **The page** runs only its own code: the build writes a Content-Security-Policy that allows the site's files, the
  referee and the Solana RPC, and nothing else. Fonts, images, clips and sounds are served by the site itself.
- **The dependencies** are few and current, with no known vulnerabilities in `npm audit` at the time of writing; the
  tests run `npm audit` on every push.

The program has not had an external audit. Plut00 runs on devnet, where nothing has value.

## Tests

```sh
npm test                                       # the rules, the program's byte layouts, the join check, payouts
PLUT00_TEST_RPC=http://127.0.0.1:8899 PLUT00_TEST_ADMIN=chain/keys/admin.json npm test
                                               # + 13 on a local validator: the program and the referee with two wallets
PLUT00_TEST_RPC=… PLUT00_TEST_ADMIN=… npm run test:e2e
                                               # two browsers with test wallets play a duel and get paid on chain
```

`chain/README.md` explains how to start the local validator with the program loaded.

## Licence

The code is under the [MIT licence](LICENSE). The drawing, the skull clips and the sounds in `public/media` and `docs`
are not covered by it: all rights reserved.

The type is Jersey 10 and Jersey 20, by The Soft Type Project Authors, under the SIL Open Font License.
