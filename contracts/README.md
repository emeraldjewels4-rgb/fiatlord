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
array of term groups. The order matches the text constants. Number entries
must contain the full `⁰₀¹²³⁴⁵⁶⁷⁸⁹` sequence: `⁰` and `₀` map to `0`, and `¹`
through `⁹` map to zero runs of 6 through 14 digits.

After a change to the data file, run both commands:

```bash
python fusion/tools/generate_solidarity.py
cd contracts && npm run build:solidarity
```

The first rewrites `Solidarity.sol`. The second rewrites
`Solidarity.build.json` with the new hashes. The second command also fails if
the runtime bytecode is above 24,576 bytes, the EIP-170 deployment limit.
`npm test` fails while the source or the recorded hashes do not match the data
file, and the Fusion test suite fails while `Solidarity.sol` differs from the
generated text.

## NightOwlBridge testnet deployment

`deploy-nightowl-bridge.cjs` compiles `NightOwlBridge.sol`, checks the RPC
chain, deploys the contract and reads the validator set back. It refuses known
mainnet chain ids.

```bash
cd contracts
npm ci
TESTNET_RPC_URL=https://sepolia.example.test \
DEPLOYER_PRIVATE_KEY=0x... \
npm run deploy:nightowl-bridge -- \
  --validators 0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222 \
  --threshold 2
```

The validator addresses must be sorted from lowest to highest. The script
rejects an invalid address, a duplicate, the zero address, an unsorted list,
a threshold outside `1..validators.length`, a malformed key, a non-HTTP RPC URL
and a known mainnet. Add `--chain-id` to require an exact testnet.

## Tests

Run `npm ci` once, then `npm test`. It runs the MetaKakoon cycle tests, the
Solidarity runtime test, the NightOwlBridge contract test and the deploy script
input tests.
