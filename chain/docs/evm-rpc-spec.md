# EVM layer, step 0: approved values

Short spec. No code in this step. These four values are pinned; change one later
and it is a new fork, not an edit.

| # | Item | Pinned value |
| --- | --- | --- |
| 1 | Numeric chain ID | `7712` (`0x1e61`) |
| 2 | Fork height and header version | block `345,600`, header version `3` |
| 3 | Gas price | `32,000,000,000,000` wei per gas |
| 4 | Decimal rule | exact `10^10` |

## 1. Chain ID `7712`

- EIP-155 value and the number wallets show. Decimal `7712`, hex `0x1e61`.
- It lives in node config only. No block header carries it, so the chain id
  `loveriver-entangle-1` and the genesis hash do not change.
- `7712` did not answer on `chainid.network` on 2026-12-09. Check again before
  the port is public.
- Permanent after the first wallet adds the network.

## 2. Fork at block `345,600`, header version `3`

- Heights `172,800` to `345,599`: version 2, the approved 0.66 NIGHTOWL fee fork,
  unchanged.
- Height `345,600` and above: version 3 required. A version-3 block below it is
  invalid, and a version-2 block at it is invalid. The boundary is one block wide.
- At a 15 s target from the `2026-12-01T00:00:00Z` genesis, that is 60 days,
  about `2027-01-30T00:00:00Z`. Slow blocks move the date, not the height.
- Version 3 adds one rule: a transaction may carry a secp256k1 key (MetaMask) as
  well as an ed25519 key. No new header field, no new address format, no state
  or block layout change.
- All miners must run the version-3 code before the height. An old node rejects
  the first version-3 block, so a mixed network splits.

## 3. Gas price `32,000,000,000,000` wei per gas

- At 21,000 gas: `672,000,000,000,000,000` wei = `0.672` NIGHTOWL.
- The chain minimum is `0.66` NIGHTOWL. The exact floor is
  `31,428,571,428,572` wei per gas; this value leaves a small margin.
- The port reports it in `eth_gasPrice`, fee history, estimates and receipts.
- A wallet may offer more. A fee under `0.66` NIGHTOWL is refused
  (`fee_below_minimum`).

## 4. Decimal rule: exact `10^10`

- 1 NIGHTOWL = `100,000,000` chain units = `10^18` wei in a wallet.
- Reads: `wei = units × 10^10`. Exact for balances, values and receipts.
- Sends: `units = wei ÷ 10^10` must be a whole number. Anything else is refused
  (`value_below_unit`). No rounding, no truncation, no dust.
- Fees follow the same rule: `gasUsed × gasPrice` must be a whole number of
  units, or the transaction is refused.
- Native NIGHTOWL only. No ERC-20, no token contracts.

## Unchanged

`loveriver-entangle-1`, the genesis hash, the 8-decimal chain unit, the 0.66
NIGHTOWL fee, the 20/80 split, and the block and state layout.

## Before the send code starts

1. Approve the four values above.
2. Fund and configure `fees.wallets.nightowl` before block `345,600`.
3. Use a test chain with a lowered version-3 height for the boundary tests.
