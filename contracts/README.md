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

`deploy-nightowl-bridge.cjs` checks the build against the pinned
`NightOwlBridge.build.json` record, checks the RPC chain against an explicit
allowlisted testnet chain id, compiles `NightOwlBridge.sol`, deploys the
contract with the given owner and validator set, and reads the owner, validator
set and threshold back. The owner is a constructor argument and can be a
multisig or another address, not only the deployer. After deployment the script
checks that the deployed owner matches `--owner` and that the on-chain runtime
bytecode hash matches the pinned build record. It then saves a deployment
record to `--record`. It refuses mainnet and unknown chain ids.

Check the pinned build record first:

```bash
cd contracts
npm ci
npm run check:nightowl-bridge
```

Compile and check the record without RPC access or a key:

```bash
npm run deploy:nightowl-bridge -- --compile-only
```

Validate the config, RPC chain and build, simulate the deployment, and check
that the deployer balance covers the gas estimate. This does not send a
transaction or write a record:

```bash
TESTNET_RPC_URL=https://sepolia.example.test \
DEPLOYER_PRIVATE_KEY=0x... \
npm run deploy:nightowl-bridge -- --dry-run --chain-id 11155111 \
  --owner 0x3333333333333333333333333333333333333333 \
  --validators 0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222 \
  --threshold 2
```

Deploy after the dry run:

```bash
TESTNET_RPC_URL=https://sepolia.example.test \
DEPLOYER_PRIVATE_KEY=0x... \
npm run deploy:nightowl-bridge -- --chain-id 11155111 \
  --owner 0x3333333333333333333333333333333333333333 \
  --validators 0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222 \
  --threshold 2 \
  --record deployments/sepolia.json
```

The deploy command writes the record to `--record` after all checks pass. The
record holds the chain id, contract address, deployer, owner, validators,
threshold, transaction hash, block number and build hashes.

Verify an existing deployment against its record and the service chain config:

```bash
TESTNET_RPC_URL=https://sepolia.example.test \
npm run verify:nightowl-bridge -- \
  --record deployments/sepolia.json \
  --service-config service-chains.json \
  --expected-owner 0x3333333333333333333333333333333333333333
```

The service chain config must contain the chain entry as
`{ "chains": { "11155111": { "bridge": "0x..." } } }` or as the direct
`{ "11155111": { "bridge": "0x..." } }` map. Verify checks the RPC chain id
against the record, the runtime bytecode hash, owner, validators, threshold and
the bridge address in the service config. `--expected-owner` is optional and
makes verify reject a record or contract owned by another address. It needs no
private key and sends no transaction.

The contract owner can start a two-step transfer with `transferOwnership`. The
new owner must call `acceptOwnership` to take control. The old owner keeps
owner-only rights until that call succeeds.

Each mint call carries a deadline in Unix seconds. The signed mint digest
includes the deadline, and the contract rejects an expired mint.

The owner must be a nonzero EVM address. It may be the deployer or a multisig.
The validator addresses must be sorted from lowest to highest. The script
rejects an invalid owner, a zero owner, a missing owner, an invalid validator
address, a duplicate, the zero validator address, an unsorted list, a threshold
outside `1..validators.length`, a missing record path on deploy, a malformed
key, a non-HTTP RPC URL, a mainnet chain id and an unknown chain id. Set `--chain-id` or
`TESTNET_CHAIN_ID` on every deploy or dry run. Known testnets include Sepolia
(`11155111`), Holesky (`17000`), Hoodi (`560048`), Base Sepolia (`84532`),
Arbitrum Sepolia (`421614`), Optimism Sepolia (`11155420`), Polygon Amoy
(`80002`), BSC Testnet (`97`) and Avalanche Fuji (`43113`).

After a source edit, run `npm run build:nightowl-bridge` and review the diff to
`NightOwlBridge.build.json` before deployment.

## Tests

Run `npm ci` once, then `npm test`. It runs the MetaKakoon cycle tests, the
Solidarity runtime test, the NightOwlBridge contract test and the deploy script
input, record and verify tests.
