# The Plut00 escrow program

Holds both stakes of a duel and pays them out. Anchor 1.2, Solana 3.1.

| Instruction | Who | What happens |
| --- | --- | --- |
| `initialize` | the program's upgrade authority, once | Sets referee, treasury, fee (at most 10%), stake limits, time limit. |
| `update_config` | the admin | Changes those rules; can pause new duels. |
| `create_duel` | player A (never the referee) | Opens a duel, puts A's stake in it and keeps the fee in force. |
| `cancel` | player A or the referee | Closes a duel nobody joined; it goes back to A, less the referee's network fee when the referee closes it. |
| `join_duel` | player B (never the referee), co-signed by the referee | Puts B's stake in and stores the referee's answer seal; the duel is locked. |
| `settle` | the referee | With the reveal that matches the seal: the winner gets the pot minus the duel's fee, the treasury the fee. A tie needs no reveal: each stake goes back. |
| `expire` | anyone, past the time limit | Each player gets their own stake back; for an open duel, the caller gets its network fee back from it. |

## Build

```sh
cargo-build-sbf --manifest-path programs/plut00_escrow/Cargo.toml --sbf-out-dir target/deploy
```

## Test on a local validator

```sh
solana-keygen new --no-bip39-passphrase -o keys/admin.json
solana-test-validator --reset \
  --upgradeable-program 6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX target/deploy/plut00_escrow.so "$(solana-keygen pubkey keys/admin.json)"
# in the project root:
PLUT00_TEST_RPC=http://127.0.0.1:8899 PLUT00_TEST_ADMIN=chain/keys/admin.json npm test
```

## Deploy your own

```sh
solana-keygen new -o keys/program.json            # then put its address in declare_id! (lib.rs) and NEXT_PUBLIC_ESCROW_PROGRAM
cargo-build-sbf --manifest-path programs/plut00_escrow/Cargo.toml --sbf-out-dir target/deploy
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
