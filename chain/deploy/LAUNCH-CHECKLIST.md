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
- [x] Fee wallet: `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`. Fees are off before block 172,800; the code then takes 0.66 NIGHTOWL and splits 20/80.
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

## Not on the launch branch

- [ ] The 50/50 NIGHTOWL/Loveriver AUD split and the bridge prototype are uncommitted. Decide if they must be in the launch build; they are not in `LAUNCH.md`.
