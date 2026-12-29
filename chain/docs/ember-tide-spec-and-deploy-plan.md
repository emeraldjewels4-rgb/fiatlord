# Loveriver Ember and Loveriver Tide: chain spec and staged deploy plan

Status: draft for approval. Nothing in this plan is deployed. No chain, coin, VPS service, contract, or bridge exists yet. The 999 Ember and 999 Tide user wallet keys exist locally in `.archives/ember-tide-wallets-2026-12-29.json`, and the 24 Ember and 24 Tide role wallet keys exist locally in `.archives/ember-tide-role-wallets-2026-12-29.json` (both ignored by git, mode 600, separate from the NIGHTOWL wallet set).

## 1. Scope

Add two new proof-of-work chains and one native coin per chain:

- Loveriver Ember, native coin Ember (EMBR).
- Loveriver Tide, native coin Tide (TIDE).

Both chains use the NIGHTOWL emission rules: 8 decimals, a 1 coin block reward that never halves, and no maximum supply. The EVM wallet endpoint is off at launch.

This plan also covers the code needed to remove NIGHTOWL hardcoding from the node. The live `loveriver-entangle-1` chain, its NIGHTOWL coin, its genesis block, its fee fork at block 172,800, and its existing fee wallets must not change.

Out of scope for launch:

- EVM JSON-RPC and EVM transfers.
- ERC-20 contracts or asset-token deployments.
- Bridges, custodians, exchange listings, or market making.
- A promise that either coin has a market price.
- Any change to the live Loveriver Entangle chain or to NIGHTOWL supply.

## 2. Chain summary

| Item | Loveriver Entangle (live) | Loveriver Ember | Loveriver Tide |
| --- | --- | --- | --- |
| Chain ID | `loveriver-entangle-1` | `loveriver-ember-1` | `loveriver-tide-1` |
| Native coin | NIGHTOWL | Ember (EMBR) | Tide (TIDE) |
| Decimals | 8 | 8 | 8 |
| Maximum supply | No cap | No cap | No cap |
| EVM numeric chain ID | 7712 | 7713, reserved | 7714, reserved |
| EVM endpoint at launch | Off | Off | Off |
| P2P port | 20100 | 20110 | 20120 |
| API port on loopback | 8545 | 8555 | 8565 |
| Reserved EVM port on loopback | 8546 | 8556 | 8566 |
| Explorer path | `/` | `/ember/` | `/tide/` |
| Config file | `chain/chain.config.json` | `chain/ember.config.json` | `chain/tide.config.json` |
| Systemd node service | `loveriver-entangle.service` | `loveriver-ember.service` | `loveriver-tide.service` |

Ember and Tide are both in scope. Launch Ember first. Add Tide only after Ember passes the stability gate in section 8.

The EVM numeric chain IDs are reserved now so that a future wallet setup cannot claim them by mistake. Reserving an ID does not start an EVM endpoint.

## 3. Common chain rules

### 3.1 Consensus and block production

Both new chains use the existing NIGHTOWL emission rules (8 decimals, 1 coin per
block, no halving) with no maximum supply and these proof-of-work settings:

| Rule | Value |
| --- | --- |
| Block time target | 15 seconds |
| Difficulty retarget interval | 20 blocks |
| Minimum difficulty | 1,000 |
| Block reward | 1 coin per block |
| Halving interval | Never (0) |
| Maximum supply | No cap (`genesis.maxSupply` is null) |
| Genesis allocation | 33,989,998,977 coins (999 user wallets × 9,999,999 each; 24 role wallets × 999,999,999 each; set in current configs) |
| Extra genesis coins | None. ZPC is not issued on either new chain. |
| Mempool limit | 5,000 transactions |
| Block transaction limit | 500 transactions |

Genesis timestamp and genesis difficulty are fixed in each config before the first block is created. Do not use the current time at node startup. Benchmark the seed miner first so the first blocks are close to 15 seconds. Record the exact values in the config and in the launch record. The live Entangle genesis used difficulty 4,000,000; do not copy that value without a benchmark.

Genesis block format stays version 1. Block 1 and later blocks use the final fee-policy format, version 2 in the current code, with that chain's fee-policy hash. Version 3 is not allowed while EVM is off.

### 3.2 Supply and allocations

Both chains use the same amounts. The current `chain/ember.config.json` and
`chain/tide.config.json` allocate 33,989,998,977 coins to 1,023 generated wallets:
999 user wallets get 9,999,999 coins each, and 24 role wallets (6 operator,
6 admin, 6 deployer, 6 treasury) get 999,999,999 coins each. The user keys are
local only in `.archives/ember-tide-wallets-2026-12-29.json`. The role keys are
local only in `.archives/ember-tide-role-wallets-2026-12-29.json`, separate from
the NIGHTOWL wallet set. Both files are ignored by git and mode 600. There is no
maximum supply, so there is no remaining-under-cap calculation.

The role wallet sets are reproducible with
`chain/scripts/generate-ember-tide-role-wallets.mjs`. From `chain/`, run
`node scripts/generate-ember-tide-role-wallets.mjs --seed-file <secret-file>`.
The `--seed-file` option is required unless `EMBER_TIDE_ROLE_SEED_FILE` is set.
The same seed file and input configs produce the same wallets, archive bytes and
config allocations. The script keeps the role archive separate from the
NIGHTOWL wallet set and the user wallet archive. It refuses to overwrite an
existing role archive or replace role allocations unless you add `--replace`.
Keep the seed file private, mode 600, and out of git.

| Allocation | Coins | Base units (8 decimals) |
| --- | ---: | ---: |
| 999 user wallets (current configs) | 9,989,999,001 | 998,999,900,100,000,000 |
| 24 role wallets (current configs) | 23,999,999,976 | 2,399,999,997,600,000,000 |
| Genesis allocation total (current configs) | 33,989,998,977 | 3,398,999,897,700,000,000 |
| Maximum total supply | No cap | No cap |

There is no maximum supply. Mining adds 1 coin per block forever. A burn moves
coins to an address with no known key, so those coins stay in total supply but
cannot be spent.

Use separate user, role, fee, burn, and miner addresses for each chain. Do not
reuse a live Entangle key or address. The 999 user wallet keys and the 24 role
wallet keys are also separate for Ember and separate for Tide; they are not shared
with each other or with the fee, burn, or miner keys.

### 3.3 Fees and burn

Both new chains use the same fee rule from block 1:

| Rule | Value |
| --- | --- |
| Transfer fee | Minimum 0.66 of the native coin (66,000,000 base units) |
| Fee start | Block 1. No legacy 0.001 phase and no pre-fork surcharge. |
| Fee recipient | The chain's own native fee wallet |
| Miner share of transfer fee | 0 |
| Miner income | Block reward only |
| Fee wallet config key | `fees.wallets.embr` for Ember; `fees.wallets.tide` for Tide |
| Burn address config key | `fees.burnAddresses.embr` for Ember; `fees.burnAddresses.tide` for Tide |
| Fee pre-funding at genesis | None |

Only the native coin exists at launch. Every transfer pays the full fee to the native fee wallet. The fee wallet is an ordinary chain account. Its key is not in the repo or the config. The key goes in the chain's fee-wallet directory on the server.

Monthly burn job:

1. Read the full native fee-wallet balance.
2. Pay the 0.66 minimum network fee to the same fee wallet.
3. Send the rest to the chain's burn address.
4. Delete the fee-wallet key file only after the burn transaction is confirmed in a block.

Burn behavior comparison:

- Before NIGHTOWL block 172,800, the legacy rule does not credit a transfer to the configured burn address and charges no surcharge. A pre-fork burn can reduce total supply. The shipped live config leaves `fees.burnAddresses` empty.
- From NIGHTOWL block 172,800, every transfer is credited, including a transfer to the burn address. The burn address becomes an ordinary account with no known key. The fee goes to the fee wallet, the remaining coins go to the burn address, and total supply does not fall.
- Ember and Tide start with the final fee rule at block 1. Use the simpler post-fork NIGHTOWL rule: the burn address is an ordinary account whose private key is discarded. The monthly burn credits it, deletes the fee-wallet key after confirmation, and leaves total supply unchanged. There is no maximum supply check.

The burn job needs a balance above 0.66 plus at least one base unit to make a useful transfer. An empty or too-small wallet leaves the key in place and reports that it cannot burn. Never keep the burn address private key.

Live NIGHTOWL keeps its current behavior. Do not change the pre-fork legacy exception or the post-fork credited rule on `loveriver-entangle-1`.

### 3.4 Fees for other services

There are no other coins on Ember or Tide at launch, so no coin-specific fee wallet is needed. If a later spec adds another genesis coin, it must define that coin's fee wallet and minimum fee before genesis.

Platform trading rules stay in their own specs. Do not add a market or price feed as part of this launch. Any later fiat quote must use a real venue and the existing 50-basis-point (0.50%) spread and 120-second freshness rules. Any later EVM desk route must use the existing 10-basis-point (0.10%) rule. Neither rule creates a price for EMBR or TIDE.

### 3.5 Node defaults and limits

- RPC mine endpoint stays off (`CHAIN_RPC_MINE=0`).
- API and EVM listeners bind to loopback only. Publish the API only through a TLS reverse proxy if the explorer is public.
- EVM is disabled in config (`evm.enabled: false`). Config validation must fail if an EVM-only launch flag tries to enable it for these chains.
- Each chain uses its own data directory, config, miner key, fee-wallet directory, env file, service account, backup directory, and monitoring check.
- Set `CHAIN_RATE_LIMIT_REDIS_PREFIX` to a different prefix per chain, for example `loveriver:ratelimit:ember` and `loveriver:ratelimit:tide`, when nodes share one Redis.

## 4. Config examples

The values below are the target shape. Addresses, timestamp, difficulty, and keys are fixed during launch prep.

### 4.1 Ember

`chain/ember.config.json`:

```json
{
  "chainId": "loveriver-ember-1",
  "nativeCoin": {
    "name": "Ember",
    "symbol": "EMBR",
    "decimals": 8
  },
  "dataDir": "./data",
  "genesis": {
    "timestamp": 0,
    "difficulty": 0,
    "blockReward": "100000000",
    "blockTimeMs": 15000,
    "retargetInterval": 20,
    "minDifficulty": 1000,
    "halvingInterval": 0,
    "maxSupply": null,
    "allocations": [
      { "address": "<EMBER_USER_ADDRESS_1>", "amount": "999999900000000" },
      { "address": "<EMBER_OPERATOR_ADDRESS_1>", "amount": "99999999900000000" }
    ]
  },
  "p2p": { "host": "0.0.0.0", "port": 20110 },
  "rpc": { "host": "127.0.0.1", "port": 8555, "mineEnabled": false },
  "evm": {
    "enabled": false,
    "host": "127.0.0.1",
    "port": 8556,
    "chainId": 7713,
    "gasPrice": "32000000000000"
  },
  "mining": { "enabled": false, "minerKey": null },
  "mempool": { "maxTransactions": 5000, "maxBlockTransactions": 500 },
  "fees": {
    "enabled": true,
    "dir": "./fee-wallets",
    "wallets": { "embr": "<EMBER_FEE_WALLET_ADDRESS>" },
    "burnAddresses": { "embr": "<EMBER_BURN_ADDRESS>" }
  },
  "fiat": {
    "enabled": false,
    "base": "AUD",
    "spreadBps": 50,
    "maxAgeMs": 120000,
    "venues": []
  }
}
```

Notes:

- Replace the zero timestamp and difficulty during launch prep. Never change them after genesis is published.
- The snippet is an abbreviated example. The actual configs allocate 33,989,998,977 coins to 1,023 wallets: 999 user wallets at 9,999,999 coins each and 24 role wallets at 999,999,999 coins each.
- `fees.wallets.embr` and `fees.burnAddresses.embr` are public addresses only.
- The fee-wallet private key is not in this file.
- EVM values are reserved only. Leave `evm.enabled` false.
- Fiat endpoints stay off at launch because no real EMBR venue exists. Keep `venues` empty until a real market exists and fiat quoting is approved.
- The planned config loader must keep a disabled profile's empty venue list. It must not copy Entangle's default fiat venues into a chain with fiat off.

### 4.2 Tide

Use the same structure in `chain/tide.config.json`, with these changes:

- `chainId`: `loveriver-tide-1`
- Native coin: `Tide`, symbol `TIDE`, 8 decimals.
- P2P port: 20120
- API port: 8565
- Reserved EVM port: 8566
- EVM numeric chain ID: 7714
- Fee key: `fees.wallets.tide`
- Burn key: `fees.burnAddresses.tide`
- Its own timestamp, difficulty, user wallets, role wallets, fee wallet, and burn address.

Do not copy Ember addresses or keys into Tide.

## 5. Code changes to remove NIGHTOWL hardcoding

The current node treats NIGHTOWL as a module constant in many places. Multi-chain support needs one chain profile that every layer reads. The live Entangle profile must produce the same blocks, roots, fee hashes, and genesis hash as today.

### 5.1 Chain identity and native coin

| File | Change |
| --- | --- |
| `src/types.ts` | Replace the exported constant `NATIVE_SYMBOL = "NIGHTOWL"` as the only native symbol with a chain profile value. Keep a compatibility value only for old tests or old config imports. `Tx.coin` stays absent for the native coin. |
| `src/units.ts` | Keep base-unit math, but pass the native decimals into parse, format, and fee helpers. Do not assume NIGHTOWL or 8 decimals inside chain logic. |
| `src/config.ts` | Add optional `nativeCoin: { name, symbol, decimals }`. If the field is absent, use `NIGHTOWL`, 8 decimals, name `NightOwl`. This keeps the live config valid. Validate that the native symbol is uppercase alphanumeric, is not repeated in `genesis.coins`, and matches a lowercase `fees.wallets` key. Keep an empty fiat venue list when a new profile disables fiat. Do not fill Entangle's default fiat venues into Ember or Tide. |
| `src/state.ts` | Replace `NATIVE_SYMBOL` references with the loaded profile's native symbol. Keep state roots for Entangle unchanged. |
| `src/tx.ts` | Reject a `coin` field that equals the chain's native symbol. Use the profile value in error messages. |
| `src/rpc.ts` | Return the native symbol, name, and decimals from config in `/api/coins`, balances, fee errors, faucet defaults, and status output. |
| `src/explorer.ts` | Remove hardcoded `NIGHTOWL` labels, HTML strings, and `NIGHT` wallet metadata. Build labels from the chain profile and set the explorer base path to `/`, `/ember/`, or `/tide/`. |
| `src/tx-index.ts` | Use the profile's native symbol in indexed labels and queries instead of treating NIGHTOWL as the only native coin. |
| `src/cli.ts` | Use the native symbol and decimals in help, balance output, send output, fee errors, and default fee selection. Treat an omitted `--coin` as the chain's native coin. |

### 5.2 Chain-specific fee policy and block rules

The current fee fork is named after NIGHTOWL and is compiled for every chain. Split the general fee-policy engine from the NIGHTOWL schedule.

| File | Change |
| --- | --- |
| `src/fees.ts` | Replace `NIGHTOWL_FEE_PER_ASSET` and `NIGHTOWL_FEE_ACTIVATION_HEIGHT` in chain logic with a compiled schedule per chain ID: minimum fee text, decimals, activation height, and block version start. Keep the 0.66 rule. |
| `src/nightowl-fork.ts` | Move generic split, fee hash, and block-version helpers into a new `src/fee-policy.ts`. Keep a thin NIGHTOWL wrapper for live behavior. Preserve the exact NIGHTOWL policy-hash inputs (`POLICY_TAG`, `feeSplit`, minimums, and wallets) so existing blocks still validate. Do not rename JSON fields used in that hash. |
| New `src/chain-profiles.ts` | Hold compiled schedule data for `loveriver-entangle-1`, `loveriver-ember-1`, and `loveriver-tide-1`: native minimum, fee start height, final block version, EVM allowance, and policy-hash inputs. Unknown chain IDs fail at load time. |
| `src/block.ts` | Replace `blockVersionAt(height)` and global fork calls with profile-aware versions. Entangle keeps block 1-172,799 as version 1 and block 172,800 as version 2. Ember and Tide use version 1 for genesis and version 2 from block 1. Validate the fee-policy hash against the block's own chain profile. Keep version 3 refused while EVM is off. Remove the NIGHTOWL-only genesis error. |
| `src/chain.ts` | Use the profile's fee policy, treasury key (native symbol, lowercased), and policy hash. Do not require `fees.wallets.nightowl` for a chain whose native coin is EMBR or TIDE. |
| `src/mempool.ts` | Use the profile's minimum fee and fee-policy check instead of NIGHTOWL's global fork height. |
| `src/miner.ts` | Select the block version and fee-policy hash from the active chain profile, not from the NIGHTOWL constant. |
| `src/cli.ts` | Use profile fee rules for `wallet send --fee` and burn defaults. Remove hardcoded "NIGHTOWL fork" and "0.66 NIGHTOWL" messages. Keep live CLI behavior the same for Entangle. |
| `src/rpc.ts` | Use profile fee rules for faucet transactions and balance checks. Do not expose the native minimum as a fixed NIGHTOWL value. |

For new chains the policy hash must include the chain identity and native symbol so that an Ember block cannot validate as a Tide block. For NIGHTOWL, the hash bytes and values must stay exactly as they are today. Add a regression test with a pinned NIGHTOWL fee-policy hash.

### 5.3 Fee wallets and burn behavior

| File | Change |
| --- | --- |
| `src/fee-wallet.ts` | Replace the `"nightowl"` wallet kind with a generic `"native"` kind while accepting old `"nightowl"` records for Entangle. Resolve the native fee wallet by the chain's native symbol. Replace hardcoded NIGHTOWL burn messages and fee checks with profile values. |
| Burn behavior | Use the existing credited transfer in `State.executeSplit` for Ember and Tide. A transfer to the burn address is credited, so total supply does not fall. Do not add a new burn path or issued-supply tracking. Keep the legacy pre-fork NIGHTOWL exception and all Entangle state-root behavior unchanged. |
| `src/cli.ts` | Ensure `fee-wallet burn-all` uses the chain profile and its burn address. It must fail closed when the burn address or fee-wallet key is missing. |
| `src/fill-wallets.ts`, `src/liquidity-wallets.ts` | Remove hardcoded NIGHTOWL labels and selection. Either make them profile-aware or fail with a clear message when run against a chain they do not support. Do not let them touch new-chain keys. |

No issued-supply counter is needed. `totalSupply()` already equals total coins, and the credited burn leaves the balance in state. Add a test that performs a monthly burn and checks that the burn address is credited, total supply is unchanged, and unlimited max supply works.

### 5.4 EVM code while EVM is off

| File | Change |
| --- | --- |
| `src/evm-rpc.ts`, `src/evm-tx.ts`, `src/evm-address.ts` | Replace NIGHTOWL labels and chain assumptions with profile values. Do not start the EVM server when `evm.enabled` is false. |
| `src/config.ts` | Reject `evm.enabled: true` for the Ember and Tide profiles until a separate EVM launch spec is approved. Validate that reserved EVM chain IDs 7713 and 7714 are not changed. |
| Explorer/rpc | Do not show an EVM wallet prompt or EVM send path for a chain with EVM off. |

The EVM chain IDs and ports stay reserved. No EVM RPC listener is opened at launch.

### 5.5 Existing live-chain compatibility

These checks are mandatory before any new chain can run:

- The live `chain/chain.config.json` loads without new fields and resolves to NightOwl, NIGHTOWL, 8 decimals.
- The live Entangle genesis hash is unchanged.
- The live NIGHTOWL fee-policy hash and block-version schedule are unchanged at 172,800.
- The existing fee wallets `fees.wallets.nightowl` and `fees.wallets.zpc` still validate.
- Existing Entangle state roots, explorer output, and CLI fee behavior do not change in a way that affects consensus.
- A node with the old data directory starts and syncs without a resync or migration.

## 6. Deployment code changes

### 6.1 Files to add or change

| Path | Change |
| --- | --- |
| `chain/deploy/chain-profiles/` | Add profile files for `ember` and `tide`. Each profile holds chain ID, config path, user, install dir, data dir, fee dir, env file, service names, P2P port, API port, reserved EVM port, explorer path, and backup path. |
| `chain/deploy/bootstrap-chain-vps.sh` | New parameterized installer for a profile. It must create the service user and directories, install the env file with mode 0600, install one node unit and one fee-burn unit/timer, open only the profile P2P port, and never overwrite an existing config or key. Keep the existing Entangle bootstrap script unchanged. |
| `chain/deploy/loveriver-ember.service` | Ember node unit. Runs as `loveriver-ember`, uses `/opt/loveriver-ember/chain`, data `/var/lib/loveriver-ember`, and env `/etc/loveriver-ember.env`. |
| `chain/deploy/loveriver-ember-fee-burn.service` and `.timer` | Ember monthly burn. Writes only inside `/var/lib/loveriver-ember`. |
| `chain/deploy/loveriver-ember.env.example` | Example env for ports 20110 and 8555, loopback API, EVM off, Ember config, fee dir, Redis prefix. |
| Tide equivalents | Add Tide-specific units and env example: `loveriver-tide.service`, fee-burn units, ports 20120 and 8565, env `/etc/loveriver-tide.env`. |
| `chain/deploy/bootstrap-vps.sh` | Keep defaults for Entangle. Add a clear refusal if called with a non-Entangle profile, so it cannot mix chain IDs or overwrite another service. |
| `chain/deploy/seed-preflight.sh` | Accept the profile and check that the selected config chain ID, ports, data dir, and service name match. Refuse a chain ID or port collision with a running node. |
| `chain/deploy/smoke-test.sh` | Read ports and chain ID from the profile. Check status, height gain, genesis hash, and peer count. |
| `chain/deploy/deploy-remote.sh` | Accept a profile and target only that chain's unit and checkout. Do not restart Entangle when deploying Ember or Tide. |
| `chain/deploy/docker-compose.yml` | Keep the current Entangle service. Add optional Ember and Tide services with separate container names, volumes, ports 20110/8555/8556 and 20120/8565/8566. Do not change the live service. |
| `chain/deploy/windows/install-service.ps1`, `watchdog.ps1`, `backup.ps1` | Add a chain/profile parameter or fail closed when the config is not Entangle. These files set chain ID `loveriver-entangle-1` and Entangle paths and task names. Windows support for the new chains is not part of this launch. |
| `chain/deploy/windows/README.md` | State clearly that the current Windows installer is Entangle-only until a profile-aware release lands. |
| `chain/deploy/LAUNCH.md`, `chain/deploy/MULTI-NODE.md`, `chain/README.md` | Add Ember and Tide runbooks and profile notes. Keep the live Entangle instructions valid. |

### 6.2 Server layout for each new chain

Use one service account and one directory set per chain. If both run on one VPS, they share only the reverse proxy, Redis, monitoring agent, and backup transport. They do not share service accounts, data, env files, or fee-wallet directories.

| Path or item | Ember | Tide |
| --- | --- | --- |
| Service account | `loveriver-ember` | `loveriver-tide` |
| Checkout | `/opt/loveriver-ember` | `/opt/loveriver-tide` |
| Data | `/var/lib/loveriver-ember` | `/var/lib/loveriver-tide` |
| Fee keys | `/var/lib/loveriver-ember/fee-wallets` | `/var/lib/loveriver-tide/fee-wallets` |
| Miner key | `/etc/loveriver-ember/miner.json` | `/etc/loveriver-tide/miner.json` |
| Env file | `/etc/loveriver-ember.env` | `/etc/loveriver-tide.env` |
| Config | `chain/ember.config.json` | `chain/tide.config.json` |
| Backups | `/var/backups/loveriver-ember` | `/var/backups/loveriver-tide` |
| Nginx path | `/ember/` to `127.0.0.1:8555` | `/tide/` to `127.0.0.1:8565` |

File modes:

- Env file and miner key: owner root, group service account, mode 0600.
- Fee-wallet directory: owner service account, mode 0700.
- Fee-wallet key record: mode 0600.
- Config: readable by the service, no private keys inside.
- Data directory: owner service account, mode 0750 or stricter.
- Backups: write-only for the service account where possible; test restore before launch.

### 6.3 Env example for Ember

```dotenv
CHAIN_CONFIG=/opt/loveriver-ember/chain/ember.config.json
CHAIN_DATA_DIR=/var/lib/loveriver-ember
CHAIN_P2P_HOST=0.0.0.0
CHAIN_P2P_PORT=20110
CHAIN_P2P_PEERS=
CHAIN_RPC_HOST=127.0.0.1
CHAIN_RPC_PORT=8555
CHAIN_RPC_MINE=0
CHAIN_MINE=1
CHAIN_MINER_KEY=/etc/loveriver-ember/miner.json
CHAIN_FEES_DIR=/var/lib/loveriver-ember/fee-wallets
CHAIN_RATE_LIMIT_REDIS_PREFIX=loveriver:ratelimit:ember
# CHAIN_RATE_LIMIT_REDIS_URL=redis://127.0.0.1:6379/0
# Leave EVM disabled at launch.
CHAIN_EVM_RPC_ENABLED=0
```

Use the same shape for Tide with its own paths and ports. Do not put private keys in the env file.

### 6.4 Firewall and reverse proxy

- Ember: open TCP 20110 only for peers. Tide: open TCP 20120 only for peers.
- API ports 8555 and 8565 stay on loopback. Publish each explorer through nginx/TLS at `/ember/` and `/tide/`. Do not bind the API to the public internet.
- Reserved EVM ports 8556 and 8566 are not opened and have no listener.
- Do not expose the RPC mine endpoint.
- If both chains share one VPS, keep separate nginx location blocks and separate rate-limit prefixes.

### 6.5 Backup and monitoring

Each chain needs its own backup job, restore test, disk alert, sync alert, block-height alert, peering alert, and fee-wallet/burn alert. A backup for Ember must not contain Tide keys, and the opposite is also true. Keep fee-wallet key backups under the same access controls as the live keys. Do not store private keys in git, manifests, logs, or chat.

## 7. Staged launch plan

### Phase 0: Build the common chain profile layer

Goal: remove NIGHTOWL hardcoding without starting any chain.

Work:

1. Add the profile config loader and default NIGHTOWL fallback.
2. Split the fee-policy engine and add compiled schedules for all three chain IDs.
3. Make block validation, chain state, mempool, mining, CLI, RPC, explorer, and fee-wallet code read the active profile.
4. Keep the existing credited burn behavior for Ember and Tide. Remove NIGHTOWL-only burn labels and wallet lookups; do not add issued-supply tracking.
5. Add profile-aware deploy scripts and unit/env templates.
6. Keep the live config and existing Entangle units unchanged.
7. Add tests for:
   - live Entangle genesis hash and NIGHTOWL policy hash are pinned and unchanged;
   - Ember and Tide configs load and validate;
   - fee minimum 0.66 applies at block 1 and rejects 0.65;
   - fees go to the correct native fee wallet and the miner gets no fee share;
   - genesis supply, halving, unlimited max supply, and credited monthly burn behavior stay correct;
   - unknown chain IDs, wrong native symbols, duplicate genesis coins, and missing native fee wallets fail closed;
   - EVM cannot be enabled for Ember or Tide;
   - Entangle and new-chain peers do not sync across chain IDs;
   - deploy profile rendering uses separate paths, ports, users, and unit names;
   - Windows installer refuses a non-Entangle profile with a clear message.
8. Add a dry-run render or preflight that shows the files and units for a profile without installing or starting anything.

Exit gate before Phase 1:

- Chain typecheck and tests pass.
- `bash -n` passes for changed shell scripts.
- Live Entangle regression tests pass.
- No process is started, no VPS is touched, and no key is created.
- Review confirms that no consensus rule for `loveriver-entangle-1` changed.

### Phase 1: Prepare and launch Ember only

Goal: start one new chain and one new coin.

Before genesis:

1. Choose the seed host and a second follower host. Do not use the live Entangle seed for mining Ember.
2. Benchmark the seed miner to choose Ember's genesis difficulty. Record the result.
3. Create separate fee wallet, burn address, and miner key on trusted hosts. The 999 user wallets and 24 role wallets (6 operator, 6 admin, 6 deployer, 6 treasury) are already generated and pre-funded at genesis; keep `.archives/ember-tide-wallets-2026-12-29.json` and `.archives/ember-tide-role-wallets-2026-12-29.json` apart from the fee, burn, and miner keys, and apart from the NIGHTOWL wallet set. To regenerate the role set, use `chain/scripts/generate-ember-tide-role-wallets.mjs` with its required `--seed-file`; it replaces the existing role archive or allocations only when you also pass `--replace`. Keep the seed file private, mode 600, and out of git. For the burn address, discard its private key and keep only the public address. Keep private keys off git and out of chat.
4. Fill `chain/ember.config.json` with the public addresses, fixed timestamp, fixed difficulty, genesis allocations, fee wallet, and burn address.
5. Run the chain tests with the real config. Derive and record the Ember genesis hash. Do not change the config after this hash is published.
6. Put the fee-wallet key into `/var/lib/loveriver-ember/fee-wallets/ember.json` with mode 0600. Keep the miner key at `/etc/loveriver-ember/miner.json` with mode 0600.
7. Run the local dry-run and preflight on the target host. Check that ports 20110, 8555, and 8556 are free, and that no Entangle unit or directory is touched.
8. Install the Ember service, env file, fee-burn service/timer, backup job, monitor check, and nginx `/ember/` route.
9. Start the seed with mining on, then start the follower with mining off and the seed as its peer. Keep public peer access closed until the checks below pass.

Launch checks:

- The genesis hash matches on seed and follower.
- Block height advances and the follower stays in sync.
- The chain ID is `loveriver-ember-1`; `/api/coins` shows Ember, EMBR, 8 decimals.
- The 999 user wallets each hold 9,999,999 EMBR, and the 24 role wallets each hold 999,999,999 EMBR. No other genesis coin exists.
- A 0.65 EMBR fee is rejected. A 0.66 EMBR native transfer is accepted and credits the Ember fee wallet. The miner receives the block reward only.
- The fee wallet key works for a burn rehearsal on a test copy. The rehearsal credits the burn address and leaves total supply unchanged. Do not burn public fees outside the approved monthly window.
- EVM port 8556 has no listener. API port 8555 listens on loopback only. P2P 20110 is the only new public port.
- Backup restore works, and the monitor alert fires in a test.
- No key, role-wallet seed file, or seed phrase appears in git, logs, output, or manifests.

Then open public peer access and publish the explorer. Start the stability window.

### Phase 2: Ember stability gate

Keep Tide frozen until all checks pass:

- Seven full days after public launch with no unresolved critical issue.
- No chain stall longer than five minutes.
- At least two nodes are in sync and height keeps rising.
- Public explorer and API answer reliably through TLS.
- All launch checks in Phase 1 still pass.
- Backup restore and monitoring alerts pass on the live host.
- No secret leak is found.
- The fee-burn timer is installed and its first-run behavior is documented. If the policy requires a real monthly burn before Tide, allow up to one extra month for the first scheduled run.

Record the gate result in the launch log. If any check fails, fix Ember first. Do not start Tide to work around an Ember issue.

### Phase 3: Prepare and launch Tide

Only after the Ember gate passes:

1. Reuse the Phase 0 code. Do not fork the node or copy Ember config values.
2. Follow the same Ember steps with Tide's own wallets, miner key, fee wallet, burn address, timestamp, difficulty, genesis hash, config, env file, service names, ports, data paths, backups, and monitor checks.
3. Use a separate fee-wallet directory. The Tide burn job must not read Ember keys.
4. Run seed plus follower, repeat the fee, supply, sync, backup, and monitor checks, then open TCP 20120 and publish `/tide/`.
5. Update docs to show Tide as live. Do not enable EVM.

### Phase 4: Later changes, only by separate plan

These need their own spec and approval:

- Enable EVM JSON-RPC on 7713 or 7714.
- Add bridges, listings, custodians, or market making.
- Add another genesis coin or change any fee rule.
- Move a chain to another seed host or change consensus rules.

Never change a live chain's genesis or fee schedule in place. A consensus change requires a new fork plan or a new chain ID.

## 8. Launch record and rollback rules

Each launch needs a record with:

- Chain ID, native symbol, config path, and git commit.
- Genesis timestamp, genesis difficulty, and genesis hash.
- Public treasury, deployment, fee, and burn addresses. Never include private keys.
- Seed and follower node IDs and public peer addresses.
- Installed unit names, ports, env paths, backup path, and monitor checks.
- Date and result of each launch check and the stability gate.

Rollback rules:

- Before public launch: stop the service, keep the data directory for diagnosis, and fix the cause in a new dry run. Do not reuse a failed chain's genesis as a "fixed" chain without recording a new chain or new genesis plan.
- After public launch: do not rewrite genesis or the fee schedule. Stop mining if needed, preserve data, and restore from a tested backup only if the backup matches the published genesis and height. If consensus is broken, publish a new chain plan instead of silently changing the running chain.
- Never delete keys during an incident. A fee-wallet key is deleted only after a confirmed burn in normal operation.

## 9. Verification commands for the code phase

When the code exists, run these from `chain/`:

```bash
npm run typecheck
npm test
bash -n deploy/bootstrap-vps.sh
bash -n deploy/bootstrap-chain-vps.sh
bash -n deploy/seed-preflight.sh
bash -n deploy/smoke-test.sh
```

Also run the focused tests for chain profiles, native fee policy, supply and burn, live Entangle regression, and deploy profile rendering. A deploy is complete only after the target-host checks and the stability gate pass. No deploy is performed by this plan by itself.
