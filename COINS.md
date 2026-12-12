# Coins and assets

This repository creates **one coin: LVR**. Everything else below is either a
token on top of that coin's chain, a planned Bitcoin Rune, a legacy mirror
label, or an external asset that the dashboard and quote desk read.

| Name | What it is | Status |
| --- | --- | --- |
| **LVR** | Native coin of the Loveriver Entangle chain | Experimental chain coin |
| **NIGHTOWL** | Token on top of Loveriver Entangle | Not implemented here: no contract, issuer or supply |
| **BUFFRUNE** | Planned Bitcoin Rune | Not etched or deployed here |
| **LWC/AUD**, `LWCBridged` | Legacy x10 mirror labels | Not a coin issued here |
| **BTC, ETH, USDC, USDT, AVAX, AUD** | External market and quote assets | Not issued here |

## LVR — the native chain coin

LVR is the native coin of the proof-of-work chain in [`chain/`](chain/README.md)
(chain id `loveriver-entangle-1`). It pays block rewards and transaction fees
and is the unit shown by the wallet, API and explorer.

- 8 decimals: 1 LVR = 100,000,000 units.
- Initial block reward: 50 LVR, halving every 2,000,000 blocks.
- The chain is experimental and unaudited. It has no exchange or custody
  integration, and its coins should not be treated as valuable.

## NIGHTOWL — a token on Loveriver Entangle

NIGHTOWL is a token that sits **on top of** the chain, not the chain's coin. LVR
stays the native coin: it pays block rewards and fees, and it is the unit the
wallet, API and explorer show.

Nothing in this repository issues NIGHTOWL. There is no token contract, no
issuance rule, no supply and no balance for it in `chain/src`, and the explorer
has no view for it. Treat the name as a documented plan: a token would need its
own issuer and rules, the same way the chain's account model holds only LVR
today.

## BUFFRUNE — a planned Bitcoin Rune

BUFFRUNE is the Bitcoin Rune name used by the repository's Rune documentation,
tests and offline tooling. It is **not** the LVR chain's coin and is **not** an
asset on Loveriver Entangle.

`rune preflight` and `rune plan` can check and build a commit/reveal plan
offline, but this repository does not etch BUFFRUNE or broadcast a Bitcoin
transaction. If it is ever etched, it will be a Bitcoin Rune with its own
issuer and protocol rules, separate from this chain.

## LWC/AUD and `LWCBridged` — legacy mirror labels

LWC/AUD and `LWCBridged` appear only as historical labels in the x10 mirror
schema in [`x10_fuse.py`](x10_fuse.py). They are not a coin, token, trading pair
or balance supported by this project, and there is no LWC wallet, chain or
quote implementation here.

Treat those strings as compatibility labels for old mirrored records, not as an
asset you can buy, sell, mine or hold through this repository.

## BTC, ETH, USDC, USDT, AVAX and AUD — external assets

Bitcoin (BTC), Ether (ETH), USD Coin (USDC), Tether (USDT), Avalanche (AVAX) and
Australian dollars (AUD) are external assets. The dashboard and quote desk may
read their prices, show balances or route trades, but the project does not
issue, mint or custody them.

Each asset follows the rules of its own network or issuer. Holding or trading
one is not a claim on LVR, and quoting it does not make it part of this chain.

## Fee wallets

Fees are charged in the **asset's own unit**, not converted to LVR or AUD. The
default `0.66` means 0.66 LVR on an LVR transfer, 0.66 USDC on a USDC swap, and
0.66 BTC on a BTC trade. Each asset has its own fee wallet, and the monthly
burn destroys each asset in place.

LVR is the only asset whose fee is enforced by this chain's state transition:
when `fees.enabled` is on, the surcharge is deducted on top of the normal
network fee and credited to `fees.wallets.lvr`. Transfers to the configured
`fees.burnAddresses.lvr` are not credited, so the monthly LVR burn reduces
total supply. EVM quotes and swaps carry a separate fee transfer in the source
asset. BTC and AUD have no signer or custody here, so their fee addresses can
be configured for disclosure but cannot be burned by this repository.

## Short version

**LVR is the only coin this repository creates.** BUFFRUNE is a planned Bitcoin
Rune; LWC/AUD is a legacy mirror label; BTC, ETH, USDC, USDT, AVAX and AUD are
external assets used for pricing and routing.
