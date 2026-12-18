# NIGHTOWL bridge (testnet prototype)

> **Not audited. Do not use real funds.** A fault in the validator set, the
> custody key, the release service or the replay store can lose coins.

## What is built

- `contracts/NightOwlBridge.sol`: the wrapped NIGHTOWL token on an EVM chain.
  It mints only with a threshold of validator signatures and burns to request
  a release.
- `chain/src/bridge.ts`: memo parsing, mint and release digests, threshold
  signature checks, replay keys and a `BridgeService`.
- `chain/src/bridge-store.ts`: `FileBridgeStore`, a single-host durable replay
  store with an atomic lock file.
- `chain/src/bridge-adapters.ts`: Loveriver deposit watcher, EVM mint/burn
  adapter, EVM `Burn` watcher and Loveriver release sender.
- Tests: `contracts/test/nightowl-bridge.test.cjs`,
  `chain/test/bridge.test.ts`, `chain/test/bridge-watchers.test.ts` and
  `chain/test/bridge-e2e.test.ts`.

`bridge-e2e.test.ts` starts a local Loveriver node and Ganache, deploys the
real contract, and passes a deposit mint and a burn release. Run it with:

```bash
cd chain
node --test test/bridge-e2e.test.ts
```

## Security review

### Fixed in this prototype

- The service no longer holds every validator key. It calls a threshold signer
  service (`BridgeSigningService.sign`) and then verifies the result.
- The replay claim is atomic. `BridgeStore.reserve` must claim a key in one
  operation, so two workers cannot both send for the same deposit or burn.
- `FileBridgeStore` writes the owner PID into its lock. A lock left by a dead
  process is removed on the next reserve. A live owner returns an error that
  names the lock file and says to delete it only when that process is gone.
- A release key includes the burn log index. One transaction can contain more
  than one `Burn` log, and each log is released once.
- The release digest binds the log index as well as the EVM chain, bridge
  address, Loveriver chain and recipient, amount and burn transaction hash.
- The contract rejects a malformed Loveriver recipient and rejects a
  high-s ECDSA signature. The unused burn nonce was removed.
- Mint authorizations include a deadline. The contract and the service reject
  expired mints.

### Still required before deployment

- The custody key can move every locked NIGHTOWL. Use a multisig or an
  HSM-backed service, not one hot key.
- The validator threshold can mint without a deposit. Split the keys between
  independent operators. Do not run all of them in one process.
- The owner can replace validators and pause mint/burn. Use a multisig owner.
- The release path has no on-chain check on Loveriver. The release service must
  verify the burn log, the validator signatures and the replay claim.
- Wait for enough confirmations on both chains before signing or releasing.
  The watchers enforce their configured count; the service does not.
- The watchers retry a failed poll on the next interval. They do not retry an
  external mint or release: the replay claim is already written, so a failed
  send needs manual reconciliation.
- The Loveriver deposit watcher reads confirmed blocks from a saved height
  cursor and checks every transaction in each block. It no longer depends on
  the latest-50 list, so a busy chain cannot push a deposit out of the poll
  window. Set `cursorPath` to keep the cursor across restarts; without it the
  cursor is only in memory.
- The Loveriver watcher and release sender time out every HTTP request after
  10 seconds by default. Set `timeoutMs` on either adapter to change it. A
  stalled node then fails the poll or release instead of hanging the bridge.
- Use a durable, transactional store keyed by
  `mint:<chain>:<deposit-tx>` and
  `release:<chain>:<burn-tx>:<log-index>`. A failed send after a claim needs
  manual reconciliation; never retry it automatically.
- The store, the watchers, the signer service and the custody wallet need an
  independent review. The tests here are not an audit.

## Status and reconciliation

Use the read-only bridge status command to list the reserved replay keys and
the mint or release items that need manual reconciliation:

```bash
cd chain
node src/cli.ts bridge status --store /var/lib/loveriver-entangle/bridge-store.json
node src/cli.ts bridge reconcile --store /var/lib/loveriver-entangle/bridge-store.json
```

`bridge reconcile` is an alias for `bridge status`. Both print JSON with
`reserved` for all keys in the store, `stuck.mint` and `stuck.release` for
reserved claims of those types, `unknown` for keys that do not match either
format, and `counts`. Each reserved claim is written before an external send
and has no completion record in the store, so each mint or release key is
listed as stuck. Check the matching chain transaction and reconcile it by hand.
The command does not acquire the store lock, change the store, call an RPC or
send a transaction. A missing store file is reported with `exists: false` and
is not created. Set `BRIDGE_STORE_PATH` instead of `--store` if needed. The
`--out` option writes the JSON report to a file.

## Why the lock side is an address, not a contract

The Loveriver EVM path accepts transfers only. `chain/src/evm-tx.ts` rejects
contract creation and call data, so a lock contract cannot run on Loveriver.
A deposit is a normal NIGHTOWL transfer to a custody address with this memo:

```text
bridge:<evm-chain-id>:<0x-recipient>
```

The memo is at most 256 bytes; this form fits. The custody address holds the
locked NIGHTOWL. Its key is the main trust boundary.

## Flow

1. The user sends NIGHTOWL to the custody address and puts the memo on the
   transaction. The amount is in 8-decimal NIGHTOWL units.
2. A Loveriver watcher passes the transaction to `BridgeService.handleDeposit`.
   The service checks the address, memo, chain and amount. Before it reserves
   the deposit key or asks the signer for a mint, it reads the deployed
   contract validator list and threshold and compares them with the service
   config. `JsonRpcEvmBridge` provides this read. A mismatch fails with
   `bridge_config`, leaves the replay key unreserved and sends no mint. The
   service then atomically reserves the deposit key and asks the threshold
   signer for a mint. The mint authorization has a deadline of now plus
   `mintTtlSeconds` (300 seconds by default).
3. The EVM adapter sends
   `mint(recipient, amount8, nonce, deadline, signatures)` to the bridge
   contract. The contract checks the chain id, contract address, recipient,
   amount, nonce, deadline and sorted validator signatures. It rejects an
   expired mint. It mints `amount8 * 10^10` wrapped units, so the wrapped coin
   has 18 decimals.
4. To withdraw, the holder calls `burn(amount8, loveriverRecipient)`. The
   contract burns the wrapped amount and emits `Burn`.
5. An EVM watcher passes the burn and its log index to
   `BridgeService.handleBurn`. The service checks the chain, transaction,
   log index, amount and `fl...` recipient, atomically reserves the release
   key, and asks the threshold signer for a release.
6. The Loveriver releaser sends the native NIGHTOWL from the custody address
   to `loveriverRecipient`. The release signature binds the EVM chain id, the
   bridge address, the Loveriver chain and recipient, the amount, the burn
   transaction hash and the log index.

## Trust model

- The validator threshold can mint wrapped NIGHTOWL. A majority (or the
  configured threshold) can create supply without a deposit.
- The custody key can move the locked NIGHTOWL.
- The owner can replace validators and pause mint/burn.
- The release path has no on-chain check on Loveriver.
- `MemoryBridgeStore` is for tests only. It is not durable.
- The bridge contract validates the full Loveriver address before burning:
  the `fl` prefix, base58 characters, 25-byte payload length, version byte
  `0x46`, 20-byte address body and the 4-byte SHA-256 checksum. The service
  checks the recipient again on the release path.

## EVM chains

The same contract can be deployed to any EVM chain. Add each deployment to the
service's `chains` record as `{ "bridge": "0x..." }` keyed by its decimal chain
id. The mint digest includes the EVM chain id, so a signature for one chain
cannot be used on another.

Native Bitcoin is not an EVM chain. It is not covered by this contract. The
existing BTC/AUD book only prices Bitcoin; it does not bridge NIGHTOWL to it.
"All previous blockchains" therefore means every EVM chain you deploy to and
add to the config, not every chain that exists.

## Deploy and run

1. Deploy `NightOwlBridge.sol` to a testnet with the deploy script. It requires
   an explicit allowlisted testnet chain id, checks the pinned
   `NightOwlBridge.build.json` build record, takes an explicit owner address, a
   sorted validator list and a threshold, rejects bad input, refuses mainnet
   and unknown chain ids, and checks the deployed owner and runtime bytecode
   hash against the input and pinned record:

   ```bash
   cd contracts
   npm run deploy:nightowl-bridge -- --compile-only
   TESTNET_RPC_URL=https://... DEPLOYER_PRIVATE_KEY=0x... \
     npm run deploy:nightowl-bridge -- --dry-run --chain-id 11155111 \
       --owner 0x... --validators 0x...,0x...,0x... --threshold 2
   TESTNET_RPC_URL=https://... DEPLOYER_PRIVATE_KEY=0x... \
     npm run deploy:nightowl-bridge -- --chain-id 11155111 \
       --owner 0x... --validators 0x...,0x...,0x... --threshold 2 \
       --record deployments/sepolia.json
   TESTNET_RPC_URL=https://... \
     npm run verify:nightowl-bridge -- \
       --record deployments/sepolia.json \
       --service-config service-chains.json \
       --expected-owner 0x...
   TESTNET_RPC_URL=https://... DEPLOYER_PRIVATE_KEY=0x... \
     npm run deploy:nightowl-bridge -- \
       --transfer-ownership 0x... --record deployments/sepolia.json
   TESTNET_RPC_URL=https://... DEPLOYER_PRIVATE_KEY=0x... \
     npm run deploy:nightowl-bridge -- \
       --accept-ownership --record deployments/sepolia.json
   ```

   `--compile-only` checks the build with no RPC access or key. `--dry-run`
   checks the full config, RPC chain and build, estimates deployment gas, and
   checks that the deployer balance covers the estimated cost without sending a
   transaction or writing a record. Deploy saves the deployment record to
   `--record`, including `pendingOwner` (zero for a new deployment). The service
   chain config holds
   `{ "chains": { "11155111": { "bridge": "0x..." } } }` or the direct chain
   map. `--verify` rechecks an existing deployment against the record and the
   service chain config without a key or a transaction. It checks the chain id,
   runtime bytecode hash, owner, pending owner, validators, threshold and
   configured bridge address. A legacy record without `pendingOwner` is treated
   as zero pending owner. It also prints the recorded `sourceVerification` match,
   provider, id and URL when present, and rejects a record marked as unmatched.
   `--expected-owner` is optional and also requires that owner in the
   record and on chain. You can set `TESTNET_CHAIN_ID` instead of `--chain-id`.
   The constructor requires a nonzero owner and ascending validator addresses.
   The owner may be a multisig or another address, not only the deployer. After
   deployment the owner can start a two-step transfer with `transferOwnership`;
   the new owner must call `acceptOwnership`. The deploy script sends these calls
   with `--transfer-ownership <newOwner>` (current owner key) and
   `--accept-ownership` (pending owner key), checks the chain state, and updates
   `pendingOwner`, then `owner` and `pendingOwner` in the deployment record. The
   service and tests sort the validators.
2. Put the contract address, chain id, a funded relayer key and the threshold
   signer endpoint in the service's secret store. Never commit keys.
3. Wire the four adapters:
   - `LoveriverDepositWatcher` -> `handleDeposit`.
   - `JsonRpcEvmBridge` mint -> `handleDeposit`'s `evm` interface.
   - `EvmBurnWatcher` -> `handleBurn` with the log index.
   - `LoveriverRpcReleaser` -> `handleBurn`'s `loveriver` interface.
4. Use `FileBridgeStore` for one host, or a transactional database with a
   unique key constraint for several hosts. Keep each validator key on a
   separate host.
5. Test the full path on a testnet with small amounts before any real use.
6. Get an independent audit of the contract, the service and the key
   management. The prototype tests do not replace that audit.
