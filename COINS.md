# Coins and assets

This repository creates **one coin: NIGHTOWL**. Everything else below is either a
legacy mirror label or an external asset that the dashboard and quote desk read.

| Name | What it is | Status |
| --- | --- | --- |
| **NIGHTOWL** | Native coin of the Loveriver Entangle chain | Experimental chain coin |
| **LoveriverEntangle/AUD**, `LoveriverEntangleBridged` | Legacy Loveriver Entangle mirror labels | Not a coin issued here |
| **BTC, ETH, USDC, USDT, AVAX, AUD** | External market and quote assets | Not issued here |

## NIGHTOWL — the native chain coin

NIGHTOWL is the native coin of the proof-of-work chain in [`chain/`](chain/README.md)
(chain id `loveriver-entangle-1`). It pays block rewards and transaction fees
and is the unit shown by the wallet, API and explorer.

- 8 decimals: 1 NIGHTOWL = 100,000,000 units.
- Maximum supply: 998,999,999,999,001 NIGHTOWL (`genesis.maxSupply`). That is
  999 wallets at 999,999,999,999 each. Block rewards stop at this cap.
- Block reward: 1 NIGHTOWL per block. The reward never halves
  (`genesis.halvingInterval` is 0).
- The chain is experimental and unaudited. It has no exchange or custody
  integration, and its coins should not be treated as valuable.

## LoveriverEntangle/AUD and `LoveriverEntangleBridged` — legacy mirror labels

LoveriverEntangle/AUD and `LoveriverEntangleBridged` appear only as historical
labels in the x10 mirror schema in [`x10_fuse.py`](x10_fuse.py). They are the
renamed legacy Loveriver Entangle mirror labels. They are not a coin, token,
trading pair or balance supported by this project, and there is no wallet, chain
or quote implementation for them here.

AUD stays an external asset, and the AUD route stays quote-only. Treat those
strings as compatibility labels for old mirrored records, not as an asset you
can buy, sell, mine or hold through this repository.

## BTC, ETH, USDC, USDT, AVAX and AUD — external assets

Bitcoin (BTC), Ether (ETH), USD Coin (USDC), Tether (USDT), Avalanche (AVAX) and
Australian dollars (AUD) are external assets. The dashboard and quote desk may
read their prices, show balances or route trades, but the project does not
issue, mint or custody them.

Each asset follows the rules of its own network or issuer. Holding or trading
one is not a claim on NIGHTOWL, and quoting it does not make it part of this chain.

The RPC can record external AUD placements for trade accounting. Each AUD adds
1:1 reserve backing and 2,000,000,000 trade liquidity units. This ledger does
not issue, mint or custody AUD. A move quote can assess the fee even when the
liquidity ledger is empty. It does not move funds or settle a trade. An operator
can collect the quoted fee with the AUD fee-settlement route, which records it
in the ledger as collected without changing reserve backing or liquidity units.
`GET /api/liquidity/aud-coin` gives a read-only XE.com AUD/USDC valuation of
that external AUD, with optional integer inflation correction. It stays a quote
only: it does not support USDC redemption and does not issue, mint or custody
AUD or send USDC.

`contracts/Solidarity.sol` records glossary terms that say aud coin is backed
by the australian dollar and that fiat trade rising makes 1 dollar worth 10
dollars and more continuing fast. These are glossary text only. They add no
backing, redemption or price logic. AUD stays an external asset, and the AUD
route stays quote-only.

## Fee wallets

Fees are charged in the **asset's own unit**, not converted to NIGHTOWL or AUD.

NIGHTOWL is the only asset whose fee is enforced by this chain's state transition.
Before block 172,800, when `fees.enabled` is on, a 0.66 NIGHTOWL surcharge is
deducted on top of the normal network fee and credited to `fees.wallets.nightowl`.
From block 172,800 (the compiled NIGHTOWL fee fork), every transfer pays a fee
of at least 0.66 NIGHTOWL inside the amount, split 20% to the miner and 80% to
`fees.wallets.nightowl`; the old surcharge is not added. `fees.wallets.nightowl`
must be set before the fork: without it, a block at or after 172,800 is refused
with `missing_fee_treasury`, even when `fees.enabled` is false. The shipped
config already sets it. Fork height, minimum fee and split are compiled and are
rejected as config fields.

Before the fork, transfers to `fees.burnAddresses.nightowl` are not credited, so
a monthly NIGHTOWL burn destroys the coins and lowers total supply. The shipped
config has no NIGHTOWL burn address; set `fees.burnAddresses.nightowl` to a valid
NIGHTOWL address before the fork if the burn must reduce supply. A blank or
whitespace burn address counts as unset: `burn-all` skips NIGHTOWL and keeps its
key instead of failing, and a blank `--burn-address=` falls back to config.
Changing `chain.config.json` needs approval, updated SHA-256 pins and the same
file on every node.

From block 172,800 a split block credits every transfer, including the burn
address. A monthly NIGHTOWL burn then pays the 0.66 NIGHTOWL minimum fee (20%
miner, 80% treasury), moves the rest to the burn address instead of destroying
it, and still deletes the fee key after confirmation. Total supply then changes
only by block rewards. Decide and record this before the fork; changing the
post-fork rule needs a consensus change, not a config edit.

EVM quotes and swaps carry a separate fee transfer in the source asset. BTC and
AUD have no signer or custody here, so their fee addresses can be configured
for disclosure but cannot be burned by this repository.

## Short version

**NIGHTOWL is the only coin this repository creates.** LoveriverEntangle/AUD is
a legacy mirror label; BTC, ETH, USDC, USDT, AVAX and AUD are external assets
used for pricing and routing.
