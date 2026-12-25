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
ARBITRUM_ONE_RPC_URL=https://... \
node deploy-metakakoon.cjs --dry-run
```

Every value also has a flag: `--name`, `--symbol`, `--fee-wallet`,
`--treasury`, `--liquidity`, `--admins`, `--epoch`, `--rpc-url`. To send the
deployment, add `--broadcast --record <new-path>` and set `CONFIRM_MAINNET=1`.
`DEPLOYER_PRIVATE_KEY` is read from the environment only. `TATUM_API_KEY` is sent
as `x-api-key` when set. The record never holds a key or an RPC URL.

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
ARBITRUM_ONE_RPC_URL=https://... \
node preflight-mainnet.cjs --chain-id 42161 --gas-units 2000000
```

A failed check stops the run with a clear message. Errors never print the key
or the RPC URL. Both `deploy-metakakoon.cjs --broadcast` and
`deploy-mainnet-asset-tokens.cjs --broadcast` call the same checks before any
transaction, so a direct call cannot skip the gate. Dry-run never needs the
flag or a key.

## Tests

Run `npm ci` once, then `npm test`. It runs the MetaKakoon cycle tests and the
Solidarity runtime test.
