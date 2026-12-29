# ZPC draft chain

[`chain/zpc-draft.config.json`](../zpc-draft.config.json) is a new chain that
gives the 9,999 archived ZPC draft wallets spendable ZPC. The live chain
([`chain/chain.config.json`](../chain.config.json), chain ID
`loveriver-entangle-1`) is unchanged.

## Genesis

| Item | Value |
| --- | --- |
| Chain ID | `loveriver-entangle-zpc-1` |
| Genesis hash | `000000bebdae2e3ff52616cc332be56c7d10532b627f6b4ad732273f3f82b9be` |
| Genesis timestamp | `2026-12-29T00:00:00Z` (`1798502400000`) |
| P2P | `0.0.0.0:20130` |
| API and explorer | `127.0.0.1:8575` |
| EVM RPC | disabled (port `8576`, EVM chain ID `7715`) |
| Data directory | `./data-zpc-draft` (from `chain/`) |
| Fee wallets | Dedicated NIGHTOWL and ZPC addresses in `fees.wallets` |
| Fee wallet directory | `./fee-wallets-zpc-draft` (from `chain/`) |
| Pre-fork fees | `fees.enabled: false` |

The NIGHTOWL allocations are copied unchanged from the live genesis. The ZPC
allocations are the 733 live ZPC allocations plus the 9,999 archived draft
addresses:

- The 733 live ZPC allocations keep **705,005,658 ZPC**.
- Each of the 9,999 archived draft addresses gets **99,999,999 ZPC**
  (`9,999 × 99,999,999 = 999,899,990,001 ZPC`).
- Total ZPC supply: **1,000,604,995,659 ZPC** across 10,732 addresses.
- ZPC `maxSupply` is `1000604995659`, equal to the supply. No ZPC can be minted
  after block 0.

Do not change this config after the chain starts. The genesis hash changes and
nodes reject each other.

## Wallet keys

These files are local only, ignored by git, mode 600 and plaintext. Keep them
private, back them up securely, and encrypt them before moving them off this
machine. Never paste a private key into chat, a commit or a log.

- `.archives/zpc-draft-chain-wallets-2026-12-29.jsonl` has one wallet JSON object
  per line for each of the 9,999 draft wallets, sorted by address. Each line has
  `version`, `address`, `publicKey`, `privateKey`, `createdAt` and `label`.
- `.archives/zpc-private-keys-2026-12-29.txt` has the same 9,999 private keys,
  one per line, sorted by address.
- `.archives/zpc-draft-fee-wallets-2026-12-29.json` has the keys for the
  dedicated NIGHTOWL and ZPC fee wallets, under `wallets.nightowl` and
  `wallets.zpc`.
- `.archives/zpc-draft-keys-2026-12-24.tar.gz` is the original archive, with its
  `.sha256` checksum file beside it.

To make one wallet file from the JSONL file, select its address and write the
line to a new mode-600 file:

```bash
jq -c 'select(.address=="<fl-address>")' \
  .archives/zpc-draft-chain-wallets-2026-12-29.jsonl > ~/zpc-wallet.json
chmod 600 ~/zpc-wallet.json
```

Each wallet has its 99,999,999 ZPC in the new genesis.

`fees.dir` is `./fee-wallets-zpc-draft`. A fee-wallet command that reads
per-asset files needs a copy of the matching wallet object at
`chain/fee-wallets-zpc-draft/nightowl.json` or
`chain/fee-wallets-zpc-draft/zpc.json`, mode 600. That directory is ignored by
git.

## Run the new chain

These commands use the new config only. Use the separate data directory and do
not point the live Entangle service at it.

```bash
cd chain
node src/cli.ts wallet new --out keys/zpc-draft-miner.json

# Start a mining node on the new chain.
node src/cli.ts mine --config zpc-draft.config.json --key keys/zpc-draft-miner.json

# In another terminal: status, balance and a ZPC transfer.
node src/cli.ts status --rpc http://127.0.0.1:8575
node src/cli.ts wallet balance --config zpc-draft.config.json \
  --rpc http://127.0.0.1:8575 --key ~/zpc-wallet.json
node src/cli.ts wallet send --config zpc-draft.config.json \
  --rpc http://127.0.0.1:8575 --key ~/zpc-wallet.json \
  --coin ZPC --to <recipient-fl-address> --amount 100 --fee 0
```

A ZPC `--amount` is a whole ZPC count because ZPC has 0 decimals.

### Fees

Before block 172,800 this config has `fees.enabled: false`, and the draft wallets
hold no NIGHTOWL. Pass `--fee 0` on a ZPC transfer. With `--fee 0`, the transfer
needs only ZPC. If you leave out `--fee`, `wallet send` defaults to 0.001
NIGHTOWL, which the draft wallet cannot pay.

At block 172,800 the compiled fee schedule starts. A ZPC transfer then pays a
minimum fee of 1 ZPC from the sender's ZPC balance, and `wallet send` defaults
to 1 ZPC. The 1 ZPC minimum goes to the `fees.wallets.nightowl` address and any
fee above 1 ZPC goes to `fees.wallets.zpc`. The miner gets only the block reward.

The `fees.wallets.nightowl` and `fees.wallets.zpc` addresses are dedicated to
this chain, not copied from the live Entangle config:

- NIGHTOWL fee wallet: `flVZuEzFLWQpq5ebEqoc4JCQvwnC991o4vKQ`
- ZPC fee wallet: `flVMvVzV6khepsbe1yjBrgQPTpJ48kxNKQiK`

Their keys are in `.archives/zpc-draft-fee-wallets-2026-12-29.json`. The other
fee-wallet entries (`eth`, `usdc`, `usdt`, `avax`) stay copied from the live
config because EVM RPC is off on this chain. Change fee addresses only before
the chain starts; after the fork this changes the fee policy hash.

## Verification

Run the focused checks from `chain/`:

```bash
node --test test/zpc-draft-chain.test.ts
npx tsc --noEmit
```

The test checks the allocation counts and totals, the genesis hash, the state
balances, the zero-fee pre-fork ZPC transfer and the 1 ZPC post-fork default.
When the local `.archives/zpc-draft-chain-wallets-2026-12-29.jsonl` and
`.archives/zpc-draft-fee-wallets-2026-12-29.json` files are present, it also
checks all 9,999 draft keys and both fee wallet keys against the config and
checks that the files stay mode 600.
