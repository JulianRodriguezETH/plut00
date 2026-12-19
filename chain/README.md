# The Plut00 escrow program

Holds both stakes of a duel and pays them out. Anchor 1.2, Solana 3.1.

| Instruction | Who | What happens |
| --- | --- | --- |
| `initialize` | the program's upgrade authority, once | Sets referee, treasury, fee (at most 10%), stake limits, time limit. |
| `update_config` | the admin | Changes those rules; can pause new duels. |
| `create_duel` | player A (never the referee) | Opens a duel with A's stake and the least A also plays for (the floor), funds A's session key with 0.001 SOL and keeps the fee in force. |
| `cancel` | player A or the referee | Closes a duel nobody joined; it goes back to A, less the referee's network fee when the referee closes it. |
| `join_duel` | player B (never the referee), co-signed by the referee | Puts in a stake between A's floor and A's stake (A gets the difference back at once), funds B's session key and stores the referee's seal of question and answer; the duel is locked. |
| `open_question` | the referee | Posts the question (at most 256 bytes); answers count from now. |
| `answer` | a session key of the duel | Records an option (0 to 3), each tried once per player, at least 4 s after the same player's last, within 15 s of the question. |
| `settle` | the referee | Reveals salt and right answer; if they match the seal, pays the first right answer recorded the pot minus the duel's fee. No right answer: a tie, once the 15 s are over. A duel whose question never opened can only be a tie. |
| `expire` | anyone, past the time limit | Each player gets their own stake back; for an open duel, the caller gets its network fee back from it. |

The lucky question (slots), one player against the house:

| Instruction | Who | What happens |
| --- | --- | --- |
| `open_house` | the admin, once | Opens the house account; anyone can fund it with a plain SOL transfer. |
| `withdraw_house` | the admin | Takes SOL out of the house, never what spins in play may need. |
| `commit_seed` | the referee | Writes sha256(server seed) for a player's next spin, with the next commitment number. |
| `spin` | the player (never the referee) | Puts up 0.005-0.12 SOL against that commitment with a seed of its own, funds a session key; the house sets aside 49 × the stake. |
| `reveal` | the referee | Shows its seed; the program checks it and reads the reels from sha256(server seed ‖ player seed ‖ spin address). With a question, posts it and its seal; the clock starts. |
| `pick` | the spin's session key | Answers once, within the clock plus 3 s. |
| `settle_spin` | the referee | Shows the sealed answer; pays stake × prize, or the jackpot, or keeps the stake. |
| `expire_spin` | anyone, past the time limit | An unshown roll pays the jackpot; an unjudged answer pays as right; no answer keeps the stake. |
| `buy_pack` | the player | Buys 1-50 spins at one stake: their stakes and spin rent go into the player's pack; a session key gets a float. One pack at a time. |
| `spin_from_pack` | the pack's session key | Spins one of them against the referee's commitment, as `spin` does, without the wallet; the spin is the player's. |
| `close_pack` | the player | Takes back the spins not played (stakes and rent) and closes the pack. |

The seal is `sha256(duel address ‖ salt ‖ right answer ‖ question)`, where the question is the JSON
`{id, question, options}` exactly as `open_question` posts it.

## Build

```sh
cargo-build-sbf --manifest-path programs/plut00_escrow/Cargo.toml --sbf-out-dir target/deploy --arch v3
```

## Test on a local validator

```sh
solana-keygen new --no-bip39-passphrase -o keys/admin.json
solana-test-validator --reset \
  --upgradeable-program 6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX target/deploy/plut00_escrow.so "$(solana-keygen pubkey keys/admin.json)"
# in the project root:
PLUT00_TEST_RPC=http://127.0.0.1:8899 PLUT00_TEST_ADMIN=chain/keys/admin.json node --test --test-concurrency=1 test/ test/chain/
```

## Deploy your own

```sh
solana-keygen new -o keys/program.json            # then put its address in declare_id! (lib.rs) and NEXT_PUBLIC_ESCROW_PROGRAM
cargo-build-sbf --manifest-path programs/plut00_escrow/Cargo.toml --sbf-out-dir target/deploy --arch v3
solana program deploy target/deploy/plut00_escrow.so --program-id keys/program.json -u devnet
ADMIN_KEY=~/.config/solana/id.json REFEREE_KEY=keys/referee.json npm run chain:setup
```

## Replace the referee

If the referee's key may have leaked, or just from time to time:

```sh
solana-keygen new --no-bip39-passphrase -o keys/referee-new.json
PAUSED=1 ADMIN_KEY=keys/admin.json REFEREE_KEY=keys/referee.json npm run chain:setup       # stop new duels
# put keys/referee-new.json in the referee's REFEREE_SECRET_KEY and restart it, then:
ADMIN_KEY=keys/admin.json REFEREE_KEY=keys/referee-new.json npm run chain:setup            # the new key is the referee
```

Duels locked under the old key can still be closed with `expire` once their time runs out.

## Upgrade an existing deployment (adds the slots)

The slots are new instructions in the same program: the duels and their accounts are untouched. Deploys and upgrades
only take sBPFv3 builds now (SIMD-0500), hence `--arch v3`. The new build is
bigger, so the program account may need room first:

```sh
cargo-build-sbf --manifest-path programs/plut00_escrow/Cargo.toml --sbf-out-dir target/deploy --arch v3
solana program extend 6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX 60000 -u devnet -k keys/admin.json     # only if deploy says it is too small
solana program deploy target/deploy/plut00_escrow.so --program-id 6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX -u devnet -k keys/admin.json
ADMIN_KEY=keys/admin.json FUND_SOL=3 node ../scripts/house-setup.mjs        # opens the house and funds it
```

Then restart the referee with the same `REFEREE_SECRET_KEY` (it derives the slots' seeds from it).
