# Contracts

`MetaKakoon.sol` is the settlement token. `Solidarity.sol` is a read-only copy
of the glossary.

## Solidarity glossary

`fusion/data/solidarity.json` is the only source for the glossary text.
`Solidarity.sol` is generated from it and exposes `VERSION`, `NUMBERS`,
`SHAPES`, `DECIMALS` and `LEXICON`. Do not edit the constants by hand.

For callers that do not want to split the ` = ` text, the contract also has
structured getters: `numberEntries()` returns `(symbol, value)` pairs,
`decimalEntries()` and `unitEntries()` return `(name, value)` pairs,
`shapeEntries()` returns an array of names, and `lexiconGroups()` returns an
array of term groups. The order matches the text constants.

After a change to the data file, run both commands:

```bash
python fusion/tools/generate_solidarity.py
cd contracts && npm run build:solidarity
```

The first rewrites `Solidarity.sol`. The second rewrites
`Solidarity.build.json` with the new hashes. `npm test` fails while the source
or the recorded hashes do not match the data file, and the Fusion test suite
fails while `Solidarity.sol` differs from the generated text.

## Deploy MetaKakoon on Arbitrum One

`deploy-metakakoon.cjs` compiles the contract, compares its source and bytecode
hashes with `MetaKakoon.build.json`, and checks the constructor values. Dry-run
is the default and never connects to a network or reads a key:

```bash
METAKAKOON_NAME=MetaKakoon METAKAKOON_SYMBOL=MKK \
METAKAKOON_FEE_WALLET=0x... METAKAKOON_TREASURY=0x... \
METAKAKOON_LIQUIDITY=0x... METAKAKOON_ADMINS=0x...,... \
METAKAKOON_EPOCH=2026-01-01 \
ARBITRUM_ONE_RPC_URL=https://arbitrum-one-mainnet.gateway.tatum.io \
node deploy-metakakoon.cjs --dry-run
```

Every value also has a flag: `--name`, `--symbol`, `--fee-wallet`,
`--treasury`, `--liquidity`, `--admins`, `--epoch`, `--rpc-url`. To send the
deployment, add `--broadcast --record <new-path>` and set `CONFIRM_MAINNET=1`.
`DEPLOYER_PRIVATE_KEY` is read from the environment only. The Arbitrum RPC
defaults to `https://arbitrum-one-mainnet.gateway.tatum.io`; `ARBITRUM_ONE_RPC_URL`
or `--rpc-url` can override it. `TATUM_API_KEY` is required for the Tatum
gateway and is sent as `x-api-key`; without it the deploy stops with a clear
blocker because the gateway returns HTTP 402. Use another RPC URL to avoid the
key. The record never holds a key or an RPC URL.

## Mainnet preflight

`preflight-mainnet.cjs` is the gate that runs before a mainnet deploy sends a
transaction. It checks, in order:

1. `CONFIRM_MAINNET=1` is set. Without it, nothing else runs and no RPC is called.
2. `DEPLOYER_PRIVATE_KEY` is a valid key.
3. The RPC chain id matches the expected chain id.
4. Gas can be estimated, from `--data` or a positive `--gas-units` value.
5. The deployer balance covers the gas estimate.

```bash
CONFIRM_MAINNET=1 DEPLOYER_PRIVATE_KEY=0x... \
ARBITRUM_ONE_RPC_URL=https://arbitrum-one-mainnet.gateway.tatum.io \
node preflight-mainnet.cjs --chain-id 42161 --gas-units 2000000
```

For chain `42161`, `preflight-mainnet.cjs` also uses
`https://arbitrum-one-mainnet.gateway.tatum.io` when no RPC URL is set. That
gateway needs `TATUM_API_KEY`, sent as `x-api-key`; without it the check stops
with a clear blocker before any RPC call because the gateway returns HTTP 402.

A failed check stops the run with a clear message. Errors never print the key
or the RPC URL. Both `deploy-metakakoon.cjs --broadcast` and
`deploy-mainnet-asset-tokens.cjs --broadcast` call the same checks before any
transaction, so a direct call cannot skip the gate. Dry-run never needs the
flag or a key.

## Launch NIGHTOWL on QuickSwap V2

`launch-quickswap.cjs` prepares a QuickSwap V2 NIGHTOWL/USDC pool on Polygon
(chain id `137`, default) or Base (`8453`). Dry-run is the default and never
connects to an RPC endpoint or reads a key:

```bash
QUICKSWAP_TOKEN_AMOUNT=100000 QUICKSWAP_QUOTE_AMOUNT=5000 \
ASSET_TOKEN_OWNER=0xYourDeployer ASSET_TOKEN_FEE_WALLET=0xYourFeeWallet \
node launch-quickswap.cjs --out quickswap-launch.json
```

The launch deploys a new ERC-20 NIGHTOWL (through the pinned `AssetToken` build)
when no token is supplied. The token owner must be the deployer for the first
liquidity add. To use an existing token funded to the deployer, pass `--token`
or `--asset-record <path>` from the mainnet asset deployment record. Amounts,
owner, fee wallet, LP recipient and RPC URL also have environment variables;
see `node launch-quickswap.cjs --help` and `--dry-run` blockers.

Broadcast needs `CONFIRM_MAINNET=1`, `DEPLOYER_PRIVATE_KEY`, an RPC URL through
`MAINNET_RPC_URLS`, `POLYGON_RPC_URL`/`BASE_RPC_URL`, or `--rpc-url`, and a new
`--record` path. When the selected RPC URL uses a Tatum host (ending in
`.gateway.tatum.io`), set `TATUM_API_KEY`; the script sends it as `x-api-key`.
A keyless Tatum URL is blocked with a clear error. The key is never written to
the manifest or record. Before every transaction stage it runs
`preflight-mainnet.cjs`. It:

1. deploys NIGHTOWL only when the manifest says `source: deploy`;
2. checks symbol, decimals, supply and the pinned runtime hash;
3. approves NIGHTOWL and USDC to the QuickSwap V2 router when allowance is low;
4. calls `addLiquidity` with the configured minimum amounts; and
5. verifies the pair, reserves and LP balance, then writes the record.

The record never holds a key or an RPC URL. ERC-20 NIGHTOWL is a separate
18-decimal token with no reserve, backing or redemption for native NIGHTOWL. It
is not bridged. QuickSwap listing is permissionless once a pool has liquidity;
the default token list still needs QuickSwap business-development approval.

### Add liquidity from the liquidity wallets

Use `--liquidity-wallet-dir` (or `QUICKSWAP_LIQUIDITY_WALLET_DIR`) to run the
launch from several EVM wallet JSON files. The first wallet deploys NIGHTOWL,
owns the token when no owner is set, and is the recorded fee wallet when no fee
wallet is set. It sends each other wallet its NIGHTOWL share. Each wallet then
approves NIGHTOWL and USDC and adds its own equal share to the same QuickSwap
V2 pair. The token amounts and USDC amounts are split across the wallets; the
first wallet keeps any rounding remainder.

```bash
QUICKSWAP_TOKEN_AMOUNT=10 QUICKSWAP_QUOTE_AMOUNT=10 \
node launch-quickswap.cjs \
  --liquidity-wallet-dir ../chain/keys/generated/arbitrum-liquidity \
  --rpc-url https://polygon-rpc.example \
  --out quickswap-liquidity-wallets.json
```

The dry-run and record list only wallet labels, public addresses and amounts.
They never hold a private key or RPC URL. Wallet key files must be mode `600`;
the script blocks a file that group or others can read. The ignored liquidity
wallet key files live in `chain/keys/generated/arbitrum-liquidity/`. To send
transactions, add `--broadcast --record <new-ignored-path>` and set
`CONFIRM_MAINNET=1`. The preflight checks native gas and both token balances
for every wallet before it sends that wallet's approvals and liquidity.

Before broadcast, fund every wallet with Polygon POL for gas and its share of
Polygon USDC.e (`0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174`, the QuickSwap V2
quote token). The first wallet needs enough POL for token deployment and share
transfers.
For the example total of `10` NIGHTOWL and `10` USDC, each of the 5 wallets adds
`2` NIGHTOWL and `2` USDC. A small NIGHTOWL reserve gives a large move when one
NIGHTOWL is traded: the manifest estimates a sell of `1` NIGHTOWL moves the pool
price about `17.33%` with `10` NIGHTOWL in the pool, compared with about `1.97%`
with `100` NIGHTOWL. Change `QUICKSWAP_TOKEN_AMOUNT` and `QUICKSWAP_QUOTE_AMOUNT`
to set the pool size and starting price.

### Multichain status

`deploy-mainnet-asset-tokens.cjs` already prepares separate ERC-20 asset tokens
on Ethereum, Polygon, Base and Arbitrum One. For that script, put RPC URLs for
all four chains in `MAINNET_RPC_URLS`. When any URL uses a Tatum RPC host
(ending in `.gateway.tatum.io`), set `TATUM_API_KEY`; the deploy sends it as
`x-api-key`, and a keyless Tatum URL is blocked with a clear error. The key is
never written to the manifest or record. Those tokens are not bridges for native
NIGHTOWL. QuickSwap V2 quoting in `chain/` covers Polygon and Base; LI.FI
remains the cross-chain route provider for bridgeable EVM assets. The Loveriver
Entangle chain has no smart-contract VM, so attaching native NIGHTOWL to other
chains needs a separate bridge protocol or custodian and is not done by these
scripts. The concrete bridge and listing plan is in
[`../chain/docs/bridge-and-listing-plan.md`](../chain/docs/bridge-and-listing-plan.md).

## Tests

Run `npm ci` once, then `npm test`. It runs the contract cycle tests, mainnet
deployment and preflight tests, QuickSwap launch tests and the Solidarity
runtime test.
