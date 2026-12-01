<p align="center">
  <img src="docs/hero.jpg" alt="Plut00: an ink drawing of riders, a bull and a bird, breaking out of a thin white frame on black" width="100%">
</p>

# Plut00

One question, two players, one pot. The first right answer takes it.

**play it at. --  [plut00.aeisone.com](https://plut00.aeisone.com)** , 

on Solana devnet.

Plut00 is a trivia duel on Solana. Both players put up the same stake and see the same question at the same instant,
with twelve seconds on the clock. The first right answer takes the pot, minus a 5% cut. Each answer locks you out for
five seconds while your rival keeps playing. If nobody gets it, both stakes go back.

There is no one to trust in between. Each duel is an account of an escrow program on chain: it holds both stakes, shows
the question, records every answer in the order the chain received it, and pays the first right one itself. The match
server only pairs players and posts the question. Plut00 runs on **Solana devnet**, where SOL is free test money with no
value.

<p align="center">
  <img src="docs/duel.gif" alt="A full duel: connecting a wallet, the deposit, the introduction, the question, the right answer and the payout" width="800">
</p>

| Connected | Stake in the escrow |
| --- | --- |
| ![The home screen with a wallet connected: three stakes and one button](docs/home.jpg) | ![Waiting for a rival, with the stake already in the escrow](docs/queue.jpg) |
| **The question** | **Paid on chain** |
| ![A question with four answers, the clock and the pot](docs/duel.jpg) | ![The result, with a link to the payout on Solana Explorer](docs/result.jpg) |

## How a duel works

```
   player A                  referee (server/index.mjs)                 player B
      │ create_duel: stake + session key ─► chain                          │
      │                              │ ◄──────────────────── join {stake}  │
      │                              │ ── join tx, co-signed, with the     │
      │                              │    question and answer sealed ────► │
      │                              │      join_duel: stake + session key │
      │                              │ open_question ─► chain              │
      │ read the question ◄────────────────── chain ─────────────────────► │ read the question
      │ answer (session key) ─► chain ◄───────────── answer (session key)  │
      │                              │ settle(salt, answer) ─► chain:      │
      │                              │ the program checks the seal, finds  │
      │                              │ the first right answer, pays it     │
      │ ◄──────── win / lose / draw {signature, salt, answer} ───────────► │
```

- **The chain decides who was first.** Answers are transactions signed by a session key each page makes for the duel
  (so the wallet signs once, for the stake). The program keeps them in the order the chain received them, refuses any
  after the time to answer and any less than four seconds after the same player's last one, and pays the first right
  answer. The referee cannot name a winner.
- **The answer is sealed before the question.** When the second player joins, the referee writes into the duel a
  sha256 of the question, the order of its options and the right answer. To close the duel it has to reveal them, and
  the program checks the reveal against the seal. Each player's page checks it too, and says so on the result screen.
- **The question comes from the chain.** Both pages read it from the duel account, not from the referee, so the
  referee cannot show it to one player earlier or differently.
- **Different stakes still meet.** The home screen shows how many rivals wait at each stake. A player can also accept
  to play for less: then a rival with a smaller stake is matched at that stake, and the program hands back the
  difference the moment the rival joins (or it never leaves the wallet, for whoever arrives second). A duel is never
  played for more than either player chose, nor for less than the least they accepted.
- **The referee cannot play, and the fee is fixed.** Neither player may be the referee's key. The fee is the one in
  force when the duel was opened, capped at 10% by the program.
- **Nothing can get stuck.** Leaving while waiting returns the stake, less the 0.000005 SOL network fee of returning
  it. Every minute the referee closes duels left behind. If it were gone for good, anyone can call `expire` after ten
  minutes and both stakes go back. What is left in the session keys goes back to the wallets at the end of the duel.

## Play it

Open [plut00.aeisone.com](https://plut00.aeisone.com), connect Phantom or Solflare set to **devnet**, pick a stake and find a duel. Devnet SOL is free at
[faucet.solana.com](https://faucet.solana.com).

Keys: `Enter` finds a duel and plays again, `1` to `4` answer, `Esc` cancels a search.

New to it? **[Watch how to play](https://www.youtube.com/watch?v=5FIU_kewzVM)**, or open *How to play* on the page.

The page asks the wallet to sign once per duel, for the stake. It also puts 0.001 SOL in the duel's session key, which
pays for the answers; what is left goes back to the wallet when the duel ends.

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
| `chain/programs/plut00_escrow` | The escrow program (Rust, Anchor 1.2): `create_duel`, `join_duel`, `open_question`, `answer`, `settle`, `cancel`, `expire`. |
| `lib/escrow.mjs` | Instructions, accounts and transactions for the program, shared by the browser and the referee. |
| `lib/chain-match.mjs` | A duel from the browser's side: deposits through the wallet, the session key, the question read from the chain, answers sent to it. |
| `lib/wallet.mjs` | Wallets through the Wallet Standard: Phantom, Solflare, Backpack, with no wallet-specific code. |
| `server/index.mjs` | The referee (socket.io): pairs players, posts the question, watches the answers land, reveals the sealed answer. |
| `lib/rules.mjs`, `lib/questions.mjs` | Stakes, clock, lock, cut, and the questions. |
| `app/`, `components/` | The page and one file per screen. |
| `scripts/harden.mjs` | Runs after the build and writes the Content-Security-Policy. |
| `scripts/chain-setup.mjs` | Sets the program's rules on chain (referee, treasury, fee, stake limits, time limit). |

## Security

- **The program** checks every account it is given: the duel by its seeds, each player against the duel, the treasury
  and the referee against the config, each answer's signer against the duel's two session keys. Rules can only be set
  by the program's upgrade authority. A duel can be joined only with the referee's signature, only once, never by its
  own creator and never by the referee. It pays only the first right answer it recorded, and only against the answer
  sealed at join time. Every payout keeps the account rent-exempt until it closes.
- **The referee's key** cannot play, choose a winner, change the question or the answer, or move the stakes anywhere
  but back to the two players. At worst it can refuse to finish a duel, and then both stakes come back. Stakes are
  capped at 1 SOL, and the admin can replace the referee at any time (`chain/README.md`).
- **The referee** keeps its key in an environment variable and never in the code, trusts no message from a browser,
  and limits messages, connections and origins.
- **The page** runs only its own code: the build writes a Content-Security-Policy that allows the site's files, the
  referee and the Solana RPC, and nothing else. Fonts, images, clips and sounds are served by the site itself.
- **The dependencies** are few and current, with no known vulnerabilities in `npm audit` at the time of writing; the
  tests run `npm audit` on every push.

What no program can stop: someone who knows the question bank (it is in this repository) or uses a bot answers faster,
and the referee, which picks the question, could tell it to a friend beforehand. The program has not had an external
audit. Plut00 runs on devnet, where nothing has value.

## Tests

```sh
npm test                                       # the rules, the program's byte layouts, the join check, payouts
PLUT00_TEST_RPC=http://127.0.0.1:8899 PLUT00_TEST_ADMIN=chain/keys/admin.json npm test
                                               # + 21 on a local validator: the program and the referee with two wallets
PLUT00_TEST_RPC=… PLUT00_TEST_ADMIN=… npm run test:e2e
                                               # two browsers with test wallets play a duel and get paid on chain
```

`chain/README.md` explains how to start the local validator with the program loaded.

## Licence

The code is under the [MIT licence](LICENSE). The drawing, the skull clips and the sounds in `public/media` and `docs`
are not covered by it: all rights reserved.

The type is Jersey 10 and Jersey 20, by The Soft Type Project Authors, under the SIL Open Font License.
