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

## Tests

Run `npm ci` once, then `npm test`. It runs the MetaKakoon cycle tests and the
Solidarity runtime test.
