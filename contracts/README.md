# Contracts

`MetaKakoon.sol` is the settlement token. `Solidarity.sol` is a read-only copy
of the glossary.

## Solidarity glossary

`fusion/data/solidarity.json` is the only source for the glossary text.
`Solidarity.sol` is generated from it and exposes `VERSION`, `NUMBERS`,
`SHAPES`, `DECIMALS` and `LEXICON`. Do not edit the constants by hand.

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
