# Native NIGHTOWL bridge and multichain listing plan

**Status:** plan only. No bridge exists now. No custodian has agreed to support
Loveriver Entangle. Do not call native NIGHTOWL bridged, wrapped or multichain
until every gate in this plan passes. For the funded trading and market-making
steps after the bridge, see [`market-making-plan.md`](market-making-plan.md).
For a smaller one-way BTC to native NIGHTOWL purchase desk, see
[`nightowl-btc-route-plan.md`](nightowl-btc-route-plan.md). That desk is not a
wrapped token and does not replace this bridge plan. For the Ember and Tide
bridge plan, see [`ember-tide-bridge-and-listing-plan.md`](ember-tide-bridge-and-listing-plan.md).
Custodian inquiry drafts covering NIGHTOWL, EMBR and TIDE are in
[`custodian-inquiry.md`](custodian-inquiry.md).

## Current facts

- Native NIGHTOWL is the 8-decimal coin of `loveriver-entangle-1`. It pays
  block rewards and transfer fees. Supply is uncapped.
- The Loveriver chain has no smart-contract virtual machine. Its EVM JSON-RPC
  endpoint supports plain transfers, balances, blocks and receipts only. It
  cannot deploy or call a bridge contract.
- The current ERC-20 NIGHTOWL is a separate 18-decimal token with a fixed
  1,000,000,000 supply. It has no reserve, backing or redemption. The QuickSwap
  pool from `contracts/launch-quickswap.cjs` trades this separate token. It is
  not native NIGHTOWL.
- The quote desk, LI.FI and QuickSwap can quote or route EVM assets. They cannot
  reach native NIGHTOWL on Loveriver because there is no bridge endpoint there.

## Chosen near-term route: custodial wrapped token

**Primary named route:** **Wrapped.com (Tokensoft) with Anchorage Digital**
holding the native reserve.

- Wrapped.com was founded by Tokensoft and launched with Anchorage. Its stated
  model is a custodial bridge: a regulated custodian holds the underlying asset
  1:1 in an account for the benefit of users, and Tokensoft monitors that
  custody and mints or burns the wrapped token on EVM chains.
- This model has been used for non-EVM assets, including wrapped Filecoin and
  wrapped Zcash with Anchorage.
- Wrapped.com now also markets tokenized assets and stablecoins. Treat this as
  a sales-led onboarding route. It must confirm in writing that it still
  accepts new wrapped layer-1 assets and that it accepts Loveriver.

**Fallback named route:** **Hex Trust Canonical Token Wrapping**.

- Hex Trust offers a chain-agnostic wrapping service and has served as custodian
  for wrapped XRP through Wrapped.com.
- Use this only after Hex Trust confirms in writing that it can custody native
  NIGHTOWL and support the Loveriver chain.

**Optional third quote:** **BitGo Mint** can mint and burn 1:1 backed tokens,
but BitGo states that custom native blockchains need extra engineering work.
Ask for a quote, but do not rely on it for the first launch.

This is a trusted model. The custodian and the mint/burn operator can freeze or
lose reserves. The plan must say this in public. This is not a trustless bridge.

### Why the other named routes do not fit now

- **LayerZero, Wormhole, Axelar, Chainlink CCIP and LI.FI** need a token or
  bridge contract on the source chain. Loveriver has none. They cannot bridge
  native NIGHTOWL today.
- **THORChain Bifrost and Maya Protocol** can add a custom chain without source
  smart contracts, but their published criteria need a much older and more
  decentralized chain, working node and wallet client, stagenet tests and an
  audit. Loveriver is new and experimental. This is a long-term option, not a
  launch route.

## Token design

- Keep native NIGHTOWL at 8 decimals. A wrapped token must not change the
  native chain's unit.
- Issue a new **wNIGHTOWL** ERC-20 at 18 decimals on each target EVM chain.
  Do not reuse the fixed-supply ERC-20 NIGHTOWL or its QuickSwap pools.
- Conversion rule: **1 wNIGHTOWL = 1 native NIGHTOWL** in whole coins. In base
  units, `1e18` wNIGHTOWL units equal `1e8` native NIGHTOWL units.
- Only the approved bridge operator may mint and burn wNIGHTOWL. There must be
  no public mint, no hidden owner mint and no way to mint without the matching
  native reserve.
- Admin controls should use a named multisig, for example a **5-of-9
  Safe{Wallet}** held by separate people, with a timelock for contract changes.
  The bridge operator role must be separate from the admin multisig.
- The existing `AssetToken` and `contracts/launch-quickswap.cjs` are not the
  bridge token. Do not use that fixed-supply token as wNIGHTOWL. Reuse only the
  pool-seeding and verification pattern after the bridge token is audited and
  deployed.

## Bridge flows

### Wrap: native NIGHTOWL to wNIGHTOWL

1. The custodian gives the user a deposit address and any required reference.
2. The user sends native NIGHTOWL on Loveriver with a plain transfer.
3. Independent bridge nodes wait for the agreed confirmation count. Set this
   count from a reorg test. Use 20 blocks as a starting point, not as a proven
   value. At 15 seconds per block this is about five minutes.
4. The custodian checks the deposit and screens the address and transaction
   under its AML and sanctions rules.
5. Tokensoft or the custodian mints wNIGHTOWL on the target EVM chain to the
   user's address. Each mint records the Loveriver transaction hash.
6. Publish the deposit, mint and reserve balances in a public reconciliation
   report. Never mint more wNIGHTOWL than the native balance held in custody
   minus pending redemptions.

### Unwrap: wNIGHTOWL to native NIGHTOWL

1. The user sends wNIGHTOWL to the bridge burn address on the EVM chain.
2. The bridge waits for the target chain's finality policy.
3. The operator burns wNIGHTOWL and the custodian sends native NIGHTOWL to the
   user's `fl...` address on Loveriver.
4. Record the EVM burn transaction and the Loveriver payout transaction. Keep a
   single ledger so a retry cannot pay twice.
5. Large redemptions should have a delay and manual review. State the limit and
   delay in the bridge terms.

## Multichain listing sequence

Start with one chain and one audited token contract. Add chains only after the
first bridge and reserve process passes a live review.

1. **Polygon (chain id 137)**
   - Deploy wNIGHTOWL after the bridge contract audit.
   - Seed a wNIGHTOWL/USDC.e pool on QuickSwap V2. Use a separate audited
     bridge token, not the current fixed-supply NIGHTOWL token.
   - Apply to the QuickSwap default token list through QuickSwap's official
     process. Creating a pool does not add the token to that list.
   - Apply to LI.FI and Velora EVM token lists after the token has verified
     source code, liquidity and a live website.
2. **Base (chain id 8453)**
   - Deploy the same audited wNIGHTOWL contract and add a QuickSwap V2 pool.
   - Apply to Base ecosystem lists and a second major Base DEX if it accepts
     the token and liquidity terms.
3. **Arbitrum One (chain id 42161)**
   - Deploy wNIGHTOWL and open a Uniswap V3 pool or another Arbitrum DEX pool.
   - This chain already has the five liquidity wallet addresses in the ignored
     key folder. Fund them before any pool launch.
4. **Ethereum mainnet (chain id 1)**
   - Deploy wNIGHTOWL and open a Uniswap V3 pool only after the bridge has a
     track record and an independent reserve attestation.
5. **Listing sites and aggregators**
   - Apply to CoinGecko and CoinMarketCap after there is a live market, website,
     docs, explorer, audit and public bridge risk disclosure.
   - Apply to LI.FI for token discovery on EVM chains only. LI.FI is not the
     Loveriver bridge. Native deposits and withdrawals must use the custodian's
     process until a route provider integrates that bridge directly.
   - Treat centralized exchanges as a later step. They need legal review,
     custody support, compliance checks and real volume. Do not promise a date.

Do not describe the existing ERC-20 NIGHTOWL as wrapped NIGHTOWL. Do not merge
its supply or pools into wNIGHTOWL. Keep the two assets clearly separate unless
the fixed-supply token is retired or migrated under a public plan.

## Checks and gates

### Gate 1: chain readiness

- Run at least two independent Loveriver RPC nodes and one independent indexer.
  Do not use one seed node as the only bridge source.
- Publish a stable chain ID, address format, wallet EVM chain ID (`7712` in the
  current docs), block time and confirmation policy.
- Test reorgs, delayed blocks, restart recovery, duplicate deposits and missing
  transactions on a test chain before taking real deposits.
- Confirm native transfer rules, fees, 8 decimals and `fl...` to `0x...` address
  conversion against the live node.
- Provide a public wallet or JavaScript/TypeScript client and stagenet
  instructions for the custodian and bridge operator.
- Complete an independent chain review and node hardening. The bridge custodian
  will not accept an unaudited single-node chain without its own review.

### Gate 2: custodian and legal

- Get written confirmation from Wrapped.com/Tokensoft and Anchorage Digital, or
  from Hex Trust, that native NIGHTOWL and the Loveriver chain are accepted.
- Sign a custody agreement that states who owns the reserve, how it is
  segregated, what happens in insolvency, who can freeze it and how redemptions
  work.
- Confirm AML, KYC, sanctions, tax and restricted-jurisdiction rules for every
  target chain. Get legal advice that the wrapped token is not offered as an
  unlicensed security in the markets you serve.
- Agree the mint/burn authority, emergency pause, daily limits, fees, support
  process and redemption service level.
- Publish the custodian name, reserve policy, risks and contact process before
  launch.

### Gate 3: smart-contract security

- Write a dedicated wNIGHTOWL contract with restricted mint and burn, pause,
  supply checks and no public mint.
- Use two independent smart-contract audits. Publish both reports and the final
  bytecode hashes.
- Run mint, burn, allowance, pause, role-change, cap and failed-transfer tests
  on a local chain and a public testnet.
- Verify the source code on every block explorer and publish the deployment
  script and constructor arguments.
- Set a bug bounty before real value is accepted. Do not claim the contract is
  safe just because a test suite passes.

### Gate 4: operations and reserve control

- Separate bridge operator keys, admin keys and cold reserve keys. Use named
  custody or MPC for reserves and a Safe{Wallet} multisig for admin changes.
- Set per-transaction and daily mint limits. Start small and raise them after
  live reconciliation passes.
- Run a daily reserve check: total wNIGHTOWL supply must equal native NIGHTOWL
  in custody minus pending redemptions. Publish the result.
- Get periodic independent attestations of the native reserve. Publish the
  attestation and mint/burn ledger.
- Write and test an incident plan: pause minting, freeze withdrawals, publish a
  notice, replace a key and pay verified claims.
- Keep keys out of git, logs, chat and build outputs. Back up recovery material
  securely.

### Gate 5: listing readiness

- Token contract verified, audits published, bridge terms live, reserve report
  live and explorer links working.
- Liquidity seeded from a disclosed wallet. Disclose whether LP tokens are
  locked or held by a multisig.
- Website and docs state clearly: **wNIGHTOWL is a custodial wrapped token, not
  native NIGHTOWL, and the Loveriver chain is not trustlessly bridged.**
- Apply separately to QuickSwap token list, LI.FI, Velora, CoinGecko,
  CoinMarketCap and each DEX or exchange. Approval by one does not grant
  approval by another.
- Do not use wash trading, fake volume or unbacked supply to meet listing
  requirements.

## Stop conditions

Stop the bridge plan if any of these is true:

- No named custodian accepts Loveriver in writing.
- The chain cannot provide independent nodes, stable indexing and a tested
  confirmation policy.
- The bridge contract is not audited or cannot enforce the reserve limit.
- The reserve account and mint ledger cannot be reconciled daily.
- Legal review says the wrapped token cannot be offered in the target markets.

If a custodian declines, keep native NIGHTOWL single-chain. The existing
separate ERC-20 NIGHTOWL can continue only as a clearly labelled token with no
backing. Do not imply that it is a bridge.

## Long-term trustless or decentralized option

Revisit **THORChain Bifrost** (and **Maya Protocol**) only after the chain meets
their published criteria: at least two years since genesis, no more than one
hard fork every six months, independent decentralization, meaningful volume and
users, a working node client and wallet client, stagenet testing and an audit.
A THORChain integration would still need a new Bifrost `ChainClient` and a node
vote. It is not a shortcut around the current limits. A trustless bridge inside
Loveriver would need a smart-contract virtual machine or a consensus upgrade
that adds hashlock and timelock rules; neither exists today.

## Sources

- Wrapped.com model: <https://tokensoft.gitbook.io/wrapped-com>
- Tokensoft wrapped-asset architecture: <https://tokensoft.com/blog/tokenization-platform.html>
- Anchorage and Tokensoft wrapped Filecoin: <https://www.anchorage.com/press-room/anchorage-and-tokensoft-bring-wrapped-filecoin-wfil-to-ethereum>
- Hex Trust token wrapping: <https://hextrust.com/services/token-wrapping>
- BitGo Mint overview: <https://developers.bitgo.com/docs/mint-tokens-overview>
- THORChain new-chain criteria: <https://dev.thorchain.org/new-chains/evaluating-new-chains.html>
- THORChain new-chain process: <https://dev.thorchain.org/new-chains/new-chain-process.html>
- Maya Protocol new-chain guide: <https://docs.mayaprotocol.com/mayachain-dev-docs/protocol-development/adding-new-chains>
