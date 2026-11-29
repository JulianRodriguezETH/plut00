# The Plut00 escrow program

Holds both stakes of a duel and pays them out. Anchor 1.2, Solana 3.1.

| Instruction | Who | What happens |
| --- | --- | --- |
| `initialize` | the program's upgrade authority, once | Sets referee, treasury, fee (at most 10%), stake limits, time limit. |
| `update_config` | the admin | Changes those rules; can pause new duels. |
| `create_duel` | player A | Opens a duel and puts A's stake in it. |
| `cancel` | player A or the referee | Closes a duel nobody joined; everything goes back to A. |
| `join_duel` | player B, co-signed by the referee | Puts B's stake in; the duel is locked. |
| `settle` | the referee | Winner gets the pot minus the fee, the treasury the fee; or, on a tie, each stake goes back. |
| `expire` | anyone, past the time limit | Each player gets their own stake back. |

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
