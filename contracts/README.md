# Contracts

`MetaKakoon.sol` is the settlement token. `Solidarity.sol` is a read-only copy
of the glossary. `RealityMine.sol` is a small demo: `mine()` adds 1 to the
caller's count and the total, and `inflatedAfterOneDay(amount)` returns the
amount after 1 day of simple 5% daily inflation (1.05x, rounded down). It
reverts when `amount` is above `floor((2^256 - 1) / 10,500)` because
`amount * 10,500` overflows `uint256` before the division. It moves no funds
and has no owner. RealityMine is a demo with no deploy script and must not be
deployed.

`RealityMine.build.json` pins the source hash, compiler settings and creation
and runtime bytecode hashes. After changing `RealityMine.sol`, run
`npm run build:reality-mine` in `contracts/` and review the record diff.
`npm run check:reality-mine` fails when the source or recorded hashes drift,
and runs the RealityMine build-record tests. CI runs it as a separate step,
and `npm test` runs it through the `pretest` hook.

`MoneroEvaluation.sol` stores Monero circulating-supply readings copied from
Blockchair (`chain.circulation_xmr`, converted to piconero) and evaluates
inflation or deflation over time. Inputs are previous and current piconero
supply; outputs are the signed piconero change, signed basis points truncated
toward zero, and direction (`Unchanged`, `Inflation`, `Deflation`). Only the
deployer can append readings, timestamps must increase, heights must not
decrease, and supply must be greater than zero. It moves no funds.
`MoneroEvaluation.build.json` pins its build. After changing
`MoneroEvaluation.sol`, run `npm run build:monero-evaluation`; check it with
`npm run check:monero-evaluation`.

## Solidarity glossary

`fusion/data/solidarity.json` is the only source for the glossary text.
`Solidarity.sol` is generated from it and exposes `VERSION`, `NUMBERS`,
`SHAPES`, `DECIMALS` and `LEXICON`. Do not edit the constants by hand.

The glossary records terms that say aud coin is backed by the australian dollar
and that fiat trade rising makes 1 dollar worth 10 dollars and more continuing
fast. These terms are text only. The contract moves no funds and has no backing,
redemption or price logic. AUD stays an external asset, and the AUD route stays
quote-only. The terms do not make this project an issuer or custodian of AUD.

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
`npm test` fails while `Solidarity.sol` does not match the data file,
`npm run check:solidarity` fails while the source or the recorded hashes drift,
and the Fusion test suite fails while `Solidarity.sol` differs from the
generated text.

## NightOwlBridge testnet deployment

`deploy-nightowl-bridge.cjs` checks the build against the pinned
`NightOwlBridge.build.json` record, checks the RPC chain against an explicit
allowlisted testnet chain id, compiles `NightOwlBridge.sol`, deploys the
contract with the given owner and validator set, and reads the owner, pending
owner, validator set and threshold back. The owner is a constructor argument
and can be a multisig or another address, not only the deployer. After
deployment the script checks that the deployed owner matches `--owner`, that
there is no pending owner, and that the on-chain runtime bytecode hash matches
the pinned build record. It then saves a deployment record to `--record`. It
refuses mainnet and unknown chain ids.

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
record holds the chain id, contract address, deployer, owner, pending owner,
validators, threshold, transaction hash, block number and build hashes.

A threshold of 1 is weak: one validator alone can approve a mint. Deploy and
dry-run reject `--threshold 1` unless you also pass `--allow-threshold-one`.
Use that flag only when you accept a 1-of-N validator threshold.

Pass the deploy key with `DEPLOYER_PRIVATE_KEY` in the environment, as shown
after `DEPLOYER_PRIVATE_KEY=0x...`. Do not put the key on the command line:
`--private-key` can leak through shell history and process lists. The option is
kept for compatibility, but the script prints a warning when it is used. The
key is never written to the deployment record or logs.

### Optional source publication

Add `--publish-source` to a deploy to publish the exact source and pinned
compiler settings and wait until the service confirms that the published
source matches the deployed bytecode. This step is off by default. It cannot be
used with `--compile-only`, `--dry-run` or `--verify`. The script first sends
the Solidity standard JSON input with the compiler version
`0.8.24+commit.e11b9ed9`, then checks the match. A timeout or a failed or
unmatched result makes the command exit non-zero. The base deployment record is
already saved before this step starts, so a failed publication does not hide
the deployment.

Sourcify is the default provider:

```bash
TESTNET_RPC_URL=https://sepolia.example.test \
DEPLOYER_PRIVATE_KEY=0x... \
npm run deploy:nightowl-bridge -- --chain-id 11155111 \
  --owner 0x3333333333333333333333333333333333333333 \
  --validators 0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222 \
  --threshold 2 \
  --record deployments/sepolia.json \
  --publish-source
```

The script posts to Sourcify `/v2/verify/<chainId>/<address>`, waits for the
job and reads `/v2/contract/<chainId>/<address>` to confirm `match` is `match`
or `exact_match`. On success it prints the Sourcify contract URL and saves
`sourceVerification` in the deployment record. If the contract is already
verified, it still reads the contract lookup and fails unless that lookup
confirms the match.

To publish to an Etherscan-compatible block explorer API instead:

```bash
TESTNET_RPC_URL=https://sepolia.example.test \
DEPLOYER_PRIVATE_KEY=0x... \
ETHERSCAN_API_KEY=... \
npm run deploy:nightowl-bridge -- --chain-id 11155111 \
  --owner 0x3333333333333333333333333333333333333333 \
  --validators 0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222 \
  --threshold 2 \
  --record deployments/sepolia.json \
  --publish-source --source-verifier etherscan
```

For a block explorer, the script sends the standard JSON input plus the
ABI-encoded constructor arguments to the Etherscan V2 `verifysourcecode`
action with the chain id. It polls `checkverifystatus` until it returns
`Pass - Verified`, then reads `getsourcecode` and checks that verified source
is present, with the expected contract name, compiler version and constructor
arguments. It prints the explorer address link when the chain has a known
Etherscan page.

Source publication options:

- `--source-verifier sourcify|etherscan`: provider, default `sourcify`.
  `explorer` is an alias for `etherscan`. Env: `SOURCE_VERIFIER`.
- `--sourcify-url <url>`: Sourcify server URL, default
  `https://sourcify.dev/server`. Env: `SOURCIFY_API_URL`.
- `--explorer-api-url <url>`: block explorer API URL, default
  `https://api.etherscan.io/v2/api`. Env: `EXPLORER_API_URL`.
- `--explorer-api-key <key>`: API key for the block explorer provider. Env:
  `ETHERSCAN_API_KEY` or `EXPLORER_API_KEY`. Required for `etherscan` and
  never written to the deployment record or logs.
- `--source-verify-timeout <seconds>`: wait limit for the match, from 1 to
  3600 seconds, default 180. Env: `SOURCE_VERIFY_TIMEOUT`.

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
against the record, the runtime bytecode hash, owner, pending owner, validators,
threshold and the bridge address in the service config. It prints the pending
owner. A legacy record without `pendingOwner` is treated as zero pending owner.
It also reads the recorded `sourceVerification` result, prints the provider and
match, and rejects a record whose result says `matched` is false. A record
without that optional field still verifies and prints
`source match not recorded`. `--expected-owner` is optional and makes verify
reject a record or contract owned by another address. It needs no private key
and sends no transaction.

### Two-step ownership transfer

The owner starts a transfer to a new owner with `transferOwnership`. The new
owner must call `acceptOwnership` to take control. The old owner keeps owner
rights until the new owner accepts. The deploy script has one command for each
step:

```bash
TESTNET_RPC_URL=https://sepolia.example.test \
DEPLOYER_PRIVATE_KEY=0x... \
npm run deploy:nightowl-bridge -- \
  --transfer-ownership 0x3333333333333333333333333333333333333333 \
  --record deployments/sepolia.json

TESTNET_RPC_URL=https://sepolia.example.test \
DEPLOYER_PRIVATE_KEY=0x... \
npm run deploy:nightowl-bridge -- \
  --accept-ownership \
  --record deployments/sepolia.json
```

`--transfer-ownership <newOwner>` needs the current owner key. It reads the
chain id from the record, checks the contract code, checks that the record owner
and pending owner match the chain, sends `transferOwnership`, checks the new
pending owner on chain and saves it as `pendingOwner` in the record.
`--accept-ownership` needs the pending owner key. It checks that the record
matches the chain, sends `acceptOwnership`, checks that the new owner is the
old pending owner and that the pending owner is now zero, then updates `owner`
and `pendingOwner` in the record. Both commands need `--record` and an RPC URL,
accept optional `--confirmations` (default 1), keep all other record fields and
reject `--compile-only`, `--dry-run`, `--verify`, source publication and deploy
options. They use the same `DEPLOYER_PRIVATE_KEY` or warned `--private-key`
rules as deploy.

`burn` checks the full `fl...` Loveriver recipient before burning: the `fl`
prefix, base58 characters, 25-byte payload length, version byte `0x46`, 20-byte
address body and 4-byte SHA-256 checksum. A bad checksum or malformed address
reverts with `bad recipient` and leaves the wrapped balance unchanged.

The contract owner can start a two-step transfer with `transferOwnership`. The
new owner must call `acceptOwnership` to take control. The old owner keeps
owner-only rights until that call succeeds. Use the deploy script ownership
commands above to send these calls and update the deployment record.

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

Run `npm ci` once, then `npm test`. The `pretest` hook first checks the build
records for MetaKakoon, Solidarity, NightOwlBridge, RealityMine and
MoneroEvaluation. Then the test script runs the MetaKakoon cycle tests, the
Solidarity runtime test, the RealityMine and MoneroEvaluation runtime tests,
the NightOwlBridge contract test, the deploy script
input, record, verify and source publication tests, and the CI coverage and
guard failure tests. CI also runs the build-record `check:*` scripts as
separate steps.
