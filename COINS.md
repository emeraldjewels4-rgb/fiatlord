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

Fees are charged in the **asset's own unit**, not converted to NIGHTOWL or AUD. The
default `0.66` means 0.66 NIGHTOWL on an NIGHTOWL transfer, 0.66 USDC on a USDC swap, and
0.66 BTC on a BTC trade. Each asset has its own fee wallet, and the monthly
burn destroys each asset in place.

NIGHTOWL is the only asset whose fee is enforced by this chain's state transition:
when `fees.enabled` is on, the surcharge is deducted on top of the normal
network fee and credited to `fees.wallets.nightowl`. Transfers to the configured
`fees.burnAddresses.nightowl` are not credited, so the monthly NIGHTOWL burn reduces
total supply. EVM quotes and swaps carry a separate fee transfer in the source
asset. BTC and AUD have no signer or custody here, so their fee addresses can
be configured for disclosure but cannot be burned by this repository.

## Short version

**NIGHTOWL is the only coin this repository creates.** LoveriverEntangle/AUD is
a legacy mirror label; BTC, ETH, USDC, USDT, AVAX and AUD are external assets
used for pricing and routing.
