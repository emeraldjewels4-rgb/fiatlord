# Coins and assets

This repository creates **three native chain coins: NIGHTOWL, Ember (EMBR) and
Tide (TIDE)**. NIGHTOWL is the native coin of the Loveriver Entangle chain.
"Loveriver" is the name of the chain and its old coin name; it is not a
separate coin. Everything else below is either a legacy mirror label or an
external asset that the dashboard and quote desk read.

| Name | What it is | Status |
| --- | --- | --- |
| **NIGHTOWL** | Native coin of the Loveriver Entangle chain (`loveriver-entangle-1`) | Experimental chain coin; tradeable asset in the desk lists |
| **Ember (EMBR)** | Native coin of the Loveriver Ember chain (`loveriver-ember-1`) | New chain coin; EVM is off |
| **Tide (TIDE)** | Native coin of the Loveriver Tide chain (`loveriver-tide-1`) | New chain coin; EVM is off |
| **LWC/AUD**, `LWCBridged` | Legacy x10 mirror labels | Not a coin issued here |
| **BTC, ETH, USDC, USDT, AVAX, AUD** | External market and quote assets | Not issued here |

## NIGHTOWL — the native chain coin

NIGHTOWL is the native coin of the proof-of-work chain in [`chain/`](chain/README.md)
(chain id `loveriver-entangle-1`). It pays block rewards and transaction fees
and is the unit shown by the wallet, API and explorer.

- 8 decimals: 1 NIGHTOWL = 100,000,000 units.
- Block reward: 1 NIGHTOWL per block. The reward never halves
  (`genesis.halvingInterval` is 0).
- Supply: no cap (`genesis.maxSupply` is null). The first block credits 9,999
  wallets with 9,999,999,990 NIGHTOWL each, total 99,989,999,900,010 NIGHTOWL.
  Mining then adds 1 NIGHTOWL per block.
- Protocol fee: `fees.enabled` is on. Before block 172,800 a transfer pays the
  network fee (0.001 NIGHTOWL by default) plus a 0.66 NIGHTOWL protocol
  surcharge to `fees.wallets.nightowl`. From block 172,800 the whole fee is at
  least 0.66 NIGHTOWL and goes to the fee wallets: the minimum goes to
  `fees.wallets.nightowl` and the excess goes to the coin's own fee wallet.
  Native NIGHTOWL fees go in full to `fees.wallets.nightowl`, and the miner
  gets the block reward only.
- The chain is experimental and unaudited. It has no exchange or custody
  integration, and its coins should not be treated as valuable. The repository
  now has a guarded QuickSwap V2 launch script for a separate ERC-20 NIGHTOWL
  pool on Polygon or Base, but no pool is live until an operator broadcasts it.
- Public release status: the native chain is live and wallet-to-wallet
  NIGHTOWL transfers work. There is no bridge, custodian, exchange listing,
  market maker, audit or legal review. The five Polygon/Base liquidity wallets
  hold no POL, ETH or USDC, and the five native liquidity addresses hold no
  NIGHTOWL. No tradeable market exists today. New local wallet sets from
  `generate-drughub-wallets.mjs` fund every role with 999,999,999 NIGHTOWL;
  the live genesis still has 9,999 wallets with 9,999,999,990 NIGHTOWL each.
- A bridge is not live. The concrete bridge and multichain listing plan is in
  [`chain/docs/bridge-and-listing-plan.md`](chain/docs/bridge-and-listing-plan.md).
  It uses a named custodial wrapped-token route and states the checks needed
  before launch. No custodian has agreed to support Loveriver today.
- A funded market-making plan is in
  [`chain/docs/market-making-plan.md`](chain/docs/market-making-plan.md). It
  explains why a pool cannot fill a trade larger than its inventory, names
  market makers to contact, and lists the checks before funds move. No market
  maker or funded pool is live today.

## Ember and Tide — native chain coins

Ember and Tide are the native coins of the two new proof-of-work chains in
`chain/ember.config.json` and `chain/tide.config.json`. Each coin uses the
NIGHTOWL emission rules and has no maximum supply, like NIGHTOWL.

- 8 decimals: 1 EMBR or 1 TIDE = 100,000,000 units.
- Block reward: 1 coin per block. The reward never halves
  (`genesis.halvingInterval` is 0).
- Supply: no cap (`genesis.maxSupply` is null). Genesis allocates
  33,989,998,977 coins per chain to 1,023 wallets: 999 user wallets get
  9,999,999 coins each, and 24 role wallets (6 operator, 6 admin, 6 deployer,
  6 treasury) get 999,999,999 coins each. Mining adds 1 coin per block without
  a cap.
- Protocol fee: `fees.enabled` is on. From block 1 every transfer pays at
  least 0.66 of the native coin (66,000,000 units) to the chain's native fee
  wallet (`fees.wallets.embr` for Ember or `fees.wallets.tide` for Tide). The
  miner gets the block reward only.
- EVM is off at launch. P2P ports are 20110 for Ember and 20120 for Tide; API
  ports are 8555 for Ember and 8565 for Tide.

The role wallet sets are reproducible with
`chain/scripts/generate-ember-tide-role-wallets.mjs`. From `chain/`, run
`node scripts/generate-ember-tide-role-wallets.mjs --seed-file <secret-file>`.
The `--seed-file` option is required unless `EMBER_TIDE_ROLE_SEED_FILE` is set.
The same seed file and input configs produce the same wallets, archive bytes
and config allocations. The script keeps the role archive separate from the
NIGHTOWL wallet set and the user wallet archive. It refuses to overwrite an
existing role archive or replace role allocations unless you add `--replace`.

## Tradeable assets (desk list)

NIGHTOWL is a tradeable asset in the desk lists:

- `chain/chain.config.json` sets `fees.wallets.nightowl` to
  `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo` as the NIGHTOWL fee wallet. The
  quote desk uses `fees.wallets` for its per-asset fees.
- `contracts/deploy-mainnet-asset-tokens.cjs` lists NIGHTOWL with BTC, ETH,
  USDC, USDT, AVAX and AUD for the mainnet AssetToken deployment on Ethereum,
  Polygon, Base and Arbitrum One. The ERC-20 NIGHTOWL has 18 decimals and a
  fixed 1,000,000,000 supply; the native coin uses 8 decimals. That deployment
  is still a dry run, so no ERC-20 NIGHTOWL market or liquidity exists yet.
  `contracts/launch-quickswap.cjs` prepares a QuickSwap V2 NIGHTOWL/USDC pool
  on Polygon or Base, and can split the pool across the five ignored liquidity
  wallet key files with `--liquidity-wallet-dir`. The quote desk can quote that
  pool after its token address is configured with `CHAIN_FIAT_QUICKSWAP_TOKENS`.
  This is a separate ERC-20 token, not a bridge for native NIGHTOWL.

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
one is not a claim on NIGHTOWL, and quoting it does not make it part of this chain.

## Fee wallets

Fees are charged in the **asset's own unit**, not converted to NIGHTOWL or AUD. The
default `0.66` means 0.66 NIGHTOWL on a NIGHTOWL transfer, 0.66 USDC on a USDC swap, and
0.66 BTC on a BTC trade. Each asset has its own fee wallet, and the monthly
burn destroys each asset in place.

NIGHTOWL is the only asset whose fee is enforced by this chain's state transition:
when `fees.enabled` is on, before block 172,800 the surcharge is deducted on top
of the normal network fee and credited to `fees.wallets.nightowl`. Pre-fork
transfers to the configured `fees.burnAddresses.nightowl` are not credited and
pay no surcharge, so a monthly NIGHTOWL burn would reduce total supply; the
shipped config leaves `fees.burnAddresses` empty. From block 172,800 every
transfer is credited, including one to a burn address, and fees go to the fee
wallets. EVM quotes and swaps carry a separate fee transfer in the source asset.
BTC and AUD have no signer or custody here, so their fee addresses can be
configured for disclosure but cannot be burned by this repository.

## Wallet locations

This map lists key file paths only. Do not put a private key or secret value in
a document, commit or issue. A fresh clone does not contain these key files.
Paths are relative to the repo root. On the live VPS, the repo root is
`/home/administrator/fiatlord`.

| Wallet | Key path | Notes |
| --- | --- | --- |
| NIGHTOWL | `chain/keys/generated/users/` (999 JSON files) and `chain/keys/generated/operators/` (9 JSON files) | Generated key files. The live VPS has the same files. The 999 user files do not match the 9,999 live NIGHTOWL or 999 KLDA genesis addresses. |
| ZPC | `.archives/zpc-draft-keys-2026-12-24.tar.gz` (source files removed) | Local-only archive of the old draft keys: 9,999 JSON files plus `chain/keys/zpc-secret-keys.txt`, with a `.sha256` file beside it. It is ignored by git, mode 600 and not encrypted; keep it private and encrypt it before moving it off this machine. The live VPS has no draft keys. Imported ZPC owners keep their own keys outside the repo (see `chain/docs/imported-zpc-transfer.md`). |
| ZPC draft chain | `.archives/zpc-draft-chain-wallets-2026-12-29.jsonl` | 9,999 wallet JSON objects, one per line, sorted by address, for the new chain in `chain/zpc-draft.config.json` (see `chain/docs/zpc-draft-chain.md`). Mode 600, ignored by git, plaintext and not encrypted. `.archives/zpc-private-keys-2026-12-29.txt` has the same 9,999 private keys, one per line. |
| ZPC draft chain fee wallets | `.archives/zpc-draft-fee-wallets-2026-12-29.json` | Keys for the dedicated NIGHTOWL and ZPC fee wallets in `chain/zpc-draft.config.json` (see `chain/docs/zpc-draft-chain.md`). Mode 600, ignored by git, plaintext and not encrypted. |
| Ember chain fee wallet | `chain/fee-wallets-ember/embr.json` and `.archives/ember-tide-fee-wallets-2026-12-29.json` (entry keyed `loveriver-ember-1`) | Dedicated EMBR fee wallet for `chain/ember.config.json`. Mode 600, ignored by git, plaintext and not encrypted. |
| Tide chain fee wallet | `chain/fee-wallets-tide/tide.json` and `.archives/ember-tide-fee-wallets-2026-12-29.json` (entry keyed `loveriver-tide-1`) | Dedicated TIDE fee wallet for `chain/tide.config.json`. Mode 600, ignored by git, plaintext and not encrypted. |
| Ember and Tide generated wallets | `.archives/ember-tide-wallets-2026-12-29.json` | 999 Ember and 999 Tide user wallet JSON objects for `chain/ember.config.json` and `chain/tide.config.json`. Each wallet has `address`, `publicKey` and `privateKey` (the secret signing key). Each wallet holds 9,999,999 coins at genesis. Mode 600, ignored by git, plaintext and not encrypted. |
| Ember and Tide role wallets | `.archives/ember-tide-role-wallets-2026-12-29.json` | 24 Ember and 24 Tide role wallet JSON objects for `chain/ember.config.json` and `chain/tide.config.json`: 6 operator, 6 admin, 6 deployer and 6 treasury per chain. Each wallet has `address`, `publicKey` and `privateKey` (the secret signing key) and holds 999,999,999 coins at genesis. This file is separate from the NIGHTOWL wallet set in `chain/keys/generated/drughub/`. Mode 600, ignored by git, plaintext and not encrypted. Generate with `chain/scripts/generate-ember-tide-role-wallets.mjs` using a required `--seed-file`; add `--replace` only to replace the existing role set. |
| KLDA | `.secrets/kloudangel-wallets.json` | Live VPS only. It is the only KLDA-named key file found there. |
| Fee wallets | `chain/fee-wallets/<asset>.json` (for example `nightowl.json`, `zpc.json` or `klda.json`) | Default `fees.dir` is `./fee-wallets`; set `CHAIN_FEES_DIR` to change it. Systemd service installs use `/var/lib/loveriver-entangle/fee-wallets/`; Windows uses `C:\ProgramData\loveriver-entangle\fee-wallets\`. |
| Miner wallet | `database/deploy/secrets.env` (`CHAIN_MINER_KEY`, `FAUCET_PRIVATE_KEY`) | Live VPS: both are env values in this file, not separate key files. Systemd service installs use `/etc/loveriver-entangle/miner.json`; Windows uses `C:\ProgramData\loveriver-entangle\miner.json`. `CHAIN_MINER_KEY` can also be a path to a wallet JSON file. |
| ZipChain wallets | `zipchain/data/reserved_wallets.json` | Premine wallet keys made by `python admin.py gen-reserved`. A block prize wallet is fresh for each block; its key is returned once in the block response and is not saved by the node. |

## Short version

**This repository creates three native chain coins: NIGHTOWL, Ember (EMBR) and
Tide (TIDE).** Loveriver is the name of the Entangle chain. LWC/AUD is a legacy
mirror label; BTC, ETH, USDC, USDT, AVAX and AUD are external assets used for
pricing and routing.
