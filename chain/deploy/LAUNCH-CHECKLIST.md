# NIGHTOWL launch checklist

Checked against remote `main` at `3c9c8ea` on 2026-12-12 04:31 UTC.

> This workspace now uses main's 12:00 genesis and `000002b0` hash. Keep the
> fee-split and bridge work separate from the launch config.

## Ready on main

- [x] Genesis time: 2026-12-12 12:00:00 UTC.
- [x] Genesis hash: `000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942`. Recomputed from the main config; it matches `LAUNCH.md` and the Windows hash check.
- [x] Genesis difficulty: 4,000,000. Block time: 15 s.
- [x] Block reward: 1 NIGHTOWL, no halving. Max supply: unlimited.
- [x] Starting supply: 9,999 wallets with 9,999,999,990 NIGHTOWL each; total 99,989,999,900,010. The config sum matches.
- [x] Fee wallet: `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`. Before block 172,800, the 0.66 NIGHTOWL surcharge applies only when enabled; from block 172,800, the fee is at least 0.66 NIGHTOWL and splits 20/80.
- [x] Ports: 20100 public, 8545 loopback, 8546 EVM off.
- [x] Shipped-config test pins 12:00, the premine test is present, and the Windows hash check matches.
- [x] Linux bootstrap and Windows installer exist on main.
- [x] 9,999 user key files are present in this workspace (not in git).
- [x] The fee key is present, and a backup exists at `~/nightowl-backups/2026-12-12/nightowl-fee-wallet.json`.

## Remaining before the public node

- [ ] Use a clean checkout of `main` at `3c9c8ea`. Do not launch from this working tree.
- [ ] Start the seed node on the VPS before 12:00 UTC, with mining on. Open TCP 20100 in the host firewall and the cloud firewall.
- [ ] Get the seed peer address and miner address from the bootstrap. Replace both **Pending** lines in `LAUNCH.md`.
- [ ] Check `http://127.0.0.1:8545/api/status`: chain id, genesis hash `000002b0`, rising height and supply.
- [ ] Publish `LAUNCH.md` with the seed peer, miner, API check and join command.
- [ ] Join a second node with the seed peer. Confirm the same genesis hash and sync.
- [ ] Back up the 9,999 user keys and the fee key outside the node. Do not put them in git.
- [ ] Keep 8545 off the public internet and keep 8546 off.
- [ ] Do not replace `chain.config.json` after block 0. Every node must use the same file.

## Before the NIGHTOWL fee fork (block 172,800)

The fork policy is compiled into the node: minimum fee 0.66 NIGHTOWL, split 20% miner / 80% treasury. Check these items before the chain reaches block 172,800. Do not change `chain/chain.config.json` without approval.

- [ ] Keep `fees.wallets.nightowl` set to `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`. The fork refuses blocks without it (`missing_fee_treasury`), even when `fees.enabled` is false, and every version-2 header commits to this address, so all nodes must agree.
- [ ] Decide the NIGHTOWL burn address before the fork. The shipped config has `"burnAddresses": {}`. Set `fees.burnAddresses.nightowl` to a valid NIGHTOWL address, with approval and new SHA-256 pins in the installer, watchdog, CI and docs, if the monthly burn must reduce supply before block 172,800. With no address, `fee-wallet burn-all` skips NIGHTOWL and keeps its key; `fee-wallet burn --asset NIGHTOWL` fails with `missing_burn_address`. Blank or whitespace values count as unset, and a blank `--burn-address=` falls back to config.
- [ ] Put the NIGHTOWL fee key in `fees.dir` (`CHAIN_FEES_DIR/nightowl.json`) where the monthly burn runs and keep the off-node backup. A confirmed burn deletes the key.
- [ ] Enable the monthly burn: Linux bootstrap installs `loveriver-entangle-fee-burn.timer`; on Windows pass `-FeeBurnTask`. `CHAIN_FEE_BURN_EVM_RPC` is needed only when EVM fee wallets exist.
- [ ] Upgrade every node to a release with the compiled fork before block 172,800. An old release rejects version-2 blocks from the fork.
- [ ] Rehearse on throwaway test chains: from `chain/`, run `node scripts/rehearse-fee-switch.ts`. It checks the pre-fork surcharge and burn, the 20/80 split at the fork, the missing-treasury refusal and the post-fork burn, and leaves `chain/chain.config.json` unchanged.
- [ ] Record the post-fork burn decision. Before block 172,800 a burn lowers supply because the burn address is not credited. From block 172,800 a split block credits every transfer, including the burn address: the monthly burn pays the 0.66 NIGHTOWL minimum fee, moves the rest to the burn address and deletes the key, but total supply changes only by block rewards. Changing that needs a consensus change before the fork.

## Not on the launch branch

- [ ] The 50/50 NIGHTOWL/Loveriver AUD split and the bridge prototype are uncommitted. Decide if they must be in the launch build; they are not in `LAUNCH.md`.
