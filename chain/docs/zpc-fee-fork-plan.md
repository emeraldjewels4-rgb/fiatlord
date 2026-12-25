# Own-currency fees and the NIGHTOWL fee fork

Status: implemented in `chain/src/`. Release version: `0.3.0`.
Upgrade steps: `chain/docs/zpc-fee-fork-upgrade.md`.

## The rule from block 172,800

- Block version 2 starts at `NIGHTOWL_FORK_HEIGHT` (`172,800`).
- Every transfer pays its fee in the coin it transfers. A ZPC transfer pays in
  ZPC, another genesis coin pays in that coin, and a native transfer pays in
  NIGHTOWL. No address is exempt.
- The minimum fee is `ceil(0.66 * 10^decimals)` units of that coin. Native
  NIGHTOWL is `66000000` units (`0.66` NIGHTOWL). ZPC has 0 decimals, so its
  minimum is `1` ZPC. A transaction below the minimum is refused with
  `fee_below_minimum`.
- The minimum goes to `fees.wallets.nightowl` in the same coin. Any amount above
  the minimum goes to the coin's own fee wallet, `fees.wallets.<coin>`, also in
  that coin. For example, a 3 ZPC fee sends 1 ZPC to the NIGHTOWL fee wallet and
  2 ZPC to the ZPC fee wallet.
- A native NIGHTOWL transfer sends its whole fee to `fees.wallets.nightowl`,
  because the minimum and the excess share the same wallet.
- The miner gets only the block reward (`NIGHTOWL_MINER_BPS` = `0`,
  `NIGHTOWL_TREASURY_BPS` = `10_000`). EVM fees also go in full to
  `fees.wallets.nightowl`.
- The header policy hash includes the fork height, the treasury basis points,
  every coin minimum and every coin fee wallet. The tracked config has
  `fees.wallets.nightowl` and `fees.wallets.zpc`.
- The ZPC fee wallet in the tracked config is
  `flVDRxtnQBehp3CtM4rewwfaUna317fZjDSX`. Its key is at
  `chain/fee-wallets/zpc.json`, which git ignores.
- The NIGHTOWL minimum, fork height and header version are unchanged. The old
  Option A ZPC exemption is removed.

## The deadline

Measured on 2026-12-24 14:12 UTC:

- `GET /explorer/api/status` showed height **654**.
- 172,800 - 654 = 172,146 blocks remain.
- At the 15 s block target, that is about **30 days** (about 2027-01-23).
  Actual time moves with the real block rate.

Check `GET /api/status` for the current height before planning a date.
Count down from the height, not from the calendar.

### Deployment rule

A change to what a version-2 block accepts is a consensus change. Every miner
and every RPC node must run version `0.3.0` **before block 172,800**. An old
node rejects a version-2 block that carries a coin fee or the new policy hash.
If the fork passes without the change, the new rule needs a new fork height.
Use `chain/docs/zpc-fee-fork-upgrade.md` for the rollout steps and the per-node
version check.

## What changed in the code

- `src/nightowl-fork.ts`: builds the per-coin minimum from each coin's decimals
  and the per-coin policy hash. Exports the split helper and minimum helper.
- `src/state.ts`: debits the fee in the transferred coin. Credits the minimum
  to the NIGHTOWL fee wallet and the excess to the coin's own fee wallet. Native
  and EVM fees go to the NIGHTOWL fee wallet.
- `src/tx.ts` and `src/mempool.ts`: coin transfers need only the coin balance
  for amount plus fee. Selection uses the per-coin minimum.
- `src/rpc.ts`: `/api/tx` returns HTTP 400 with `fee_below_minimum` when a
  transfer pays less than the next block's minimum.
- `src/block.ts` and `src/chain.ts`: commit to all coin minimums and fee
  wallets in the version-2 policy hash.
- `src/cli.ts`: `wallet send --coin ZPC` pays its fee in ZPC and defaults to
  the per-coin minimum. It shows the NIGHTOWL wallet share and own-wallet
  share.
- `src/fee-wallet.ts`: supports per-coin fee wallets for genesis coins.
- `chain.config.json`: adds `fees.wallets.zpc`.

## Tests

Focused tests cover:

- Native and coin minimums and fee-wallet splits.
- ZPC post-fork transfer pays in ZPC, minimum to the NIGHTOWL fee wallet and
  excess to the ZPC fee wallet.
- A second genesis coin pays its own fee and splits it with its own wallet.
- A post-fork ZPC transfer mines through the chain with no NIGHTOWL balance.
- The RPC rejects a below-minimum ZPC fee with `fee_below_minimum` and confirms
  a valid own-currency fee.
- The CLI defaults to 1 ZPC fee for ZPC, rejects a low fee and splits an
  explicit 3 ZPC fee.
- The policy hash changes when a coin minimum or fee wallet changes.
