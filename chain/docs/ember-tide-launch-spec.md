# Ember and Tide staged launch spec

Status: live on 2026-12-29. See `chain/records/ember-tide-launch-20261229.json`
for the live chain IDs, genesis hashes, public addresses, seed peers and explorer
paths. Private keys are not in the repo. Custodian inquiry drafts for NIGHTOWL,
EMBR and TIDE are in [`custodian-inquiry.md`](custodian-inquiry.md). Both chains
are live as recorded. Tide bridge and listing work remains phase 2 and waits for
the Ember bridge review and the recorded Ember stability gate.

This spec covers the launch of Loveriver Ember first, then Loveriver Tide.
It does not change the live Loveriver Entangle chain.

## Ember defaults

| Item | Value |
| --- | --- |
| Chain ID | `loveriver-ember-1` |
| Native coin | Ember (`EMBR`), 8 decimals |
| Maximum supply | 21,000,000 EMBR |
| Genesis allocation | 1,000,000 EMBR: 950,000 treasury, 50,000 deployment |
| Genesis timestamp | `1798531200000` (2026-12-29T08:00:00Z) |
| Genesis difficulty | `1000` |
| Genesis hash | `00363c77d5cc400d254fbc02f0efddda0c27aaf8b57b8332578f52400eec032c` |
| Mining rewards | 20,000,000 EMBR from block rewards |
| Block time | 15 seconds |
| Difficulty retarget | Every 20 blocks, minimum 1,000 |
| Block reward | 1 EMBR; halves every 10,000,000 blocks |
| Extra genesis coins | None |
| Transfer fee | Minimum 0.66 EMBR from block 1, paid to the Ember fee wallet |
| Miner fee share | 0 |
| Fee key | `fees.wallets.embr` |
| Burn key | `fees.burnAddresses.embr` |
| Burn behavior | The burn address is an ordinary account; total supply does not fall |
| EVM status | Off; chain ID 7713 and port 8556 are reserved only |
| P2P port | 20110 |
| API port | 8555, loopback only |
| Explorer path | `/ember/` |
| Config file | `chain/ember.config.json` |
| Service | `loveriver-ember.service` |
| Data directory | `/var/lib/loveriver-ember` |
| Fee-wallet directory | `/var/lib/loveriver-ember/fee-wallets` |
| Env file | `/etc/loveriver-ember.env` |
| Backups | `/var/backups/loveriver-ember` |

Block 1 uses block version 2 with the Ember fee-policy hash. Version 3 and EVM
transfers stay disabled.

Ember uses its own live treasury, deployment, fee, burn, and miner addresses.
Do not reuse Entangle keys or addresses. The live genesis timestamp, difficulty,
allocations, and hash are fixed in `chain/ember.config.json`; never change them
on the running chain.

Keep private keys off git and out of logs. Rehearse the fee burn on a test copy;
do not run a public burn outside the monthly window.

## Launch stages

1. **Phase 0: common code.** Add chain profiles, remove NIGHTOWL hardcoding, and
   keep the live Entangle rules and hashes unchanged.
2. **Phase 1: Ember only.** Prepare the config and wallets, run seed plus a
   follower, check fee, supply, sync, backup, monitor, and port rules, then open
   public peer access and the `/ember/` explorer.
3. **Phase 2: stability gate.** Keep Tide frozen until Ember passes every gate
   check below.
4. **Phase 3: Tide.** Prepare and launch Tide using the same profile code with
   its own values and keys.

## Ember stability gate

Tide stays frozen until all of these are true:

- Seven full days after public launch with no unresolved critical issue.
- No chain stall longer than five minutes.
- At least two nodes are in sync and height keeps rising.
- The public explorer and API answer reliably through TLS.
- All Ember launch checks still pass.
- Backup restore and monitoring alerts pass on the live host.
- No secret leak is found.
- The fee-burn timer is installed, and its first-run behavior is documented.
  If a real monthly burn is required before Tide, allow up to one more month.

Record the gate result in the launch log. Fix any Ember failure before starting
Tide.

## What changes when Tide is added

Reuse the same node and profile code. Do not fork the node or copy Ember values.

| Item | Tide value |
| --- | --- |
| Chain ID | `loveriver-tide-1` |
| Native coin | Tide (`TIDE`), 8 decimals |
| Maximum supply | 21,000,000 TIDE |
| Genesis allocation | 1,000,000 TIDE: 950,000 treasury, 50,000 deployment |
| Mining rewards | 20,000,000 TIDE from block rewards |
| Genesis timestamp | `1798531200000` (2026-12-29T08:00:00Z) |
| Genesis difficulty | `1000` |
| Genesis hash | `0028fa617ee3a06c2bcbbef43263a417a275b1f0637181ead02eeddb4a50b271` |
| Block time | 15 seconds |
| Block reward | 1 TIDE; halves every 10,000,000 blocks |
| Transfer fee | Minimum 0.66 TIDE from block 1, paid to the Tide fee wallet |
| P2P port | 20120 |
| API port | 8565, loopback only |
| EVM chain ID | 7714, reserved only; EVM stays off |
| Explorer path | `/tide/` |
| Config file | `chain/tide.config.json` |
| Service | `loveriver-tide.service` |
| Data directory | `/var/lib/loveriver-tide` |
| Fee-wallet directory | `/var/lib/loveriver-tide/fee-wallets` |
| Env file | `/etc/loveriver-tide.env` |
| Backups | `/var/backups/loveriver-tide` |
| Fee key | `fees.wallets.tide` |
| Burn key | `fees.burnAddresses.tide` |
| Redis prefix | `loveriver:ratelimit:tide` |

Tide uses its own live treasury, deployment, fee, burn, and miner addresses and
its own fee-burn directory. The Tide burn job must not read Ember keys. Keep
TCP 20120 open for peers and publish `/tide/` through TLS.

Enabling EVM, adding bridges or listings, adding a genesis coin, or changing a
fee or consensus rule needs a separate spec and approval. Never change a live
chain's genesis or fee schedule in place.
