# Ember and Tide bridge and multichain listing plan

**Status:** plan only. No bridge exists for Ember or Tide. No custodian has
agreed to support Loveriver Ember or Loveriver Tide. Do not call EMBR or TIDE
bridged, wrapped or multichain until every gate in this plan passes.

This plan is separate from
[`bridge-and-listing-plan.md`](bridge-and-listing-plan.md), which covers native
NIGHTOWL only. It does not change Loveriver Entangle, native NIGHTOWL, or the
live Ember and Tide launch rules. For funded trading and market-making after a
bridge, see [`market-making-plan.md`](market-making-plan.md).

Custodian inquiry drafts covering NIGHTOWL, EMBR and TIDE are in
[`custodian-inquiry.md`](custodian-inquiry.md). Complete the legal-entity fields
there before sending any inquiry.

## Current facts

- **Ember (`EMBR`)** is the native 8-decimal coin of `loveriver-ember-1`. Its
  maximum supply is 21,000,000 EMBR. The chain launched on 2026-12-29.
- **Tide (`TIDE`)** is the native 8-decimal coin of `loveriver-tide-1`. Its
  maximum supply is 21,000,000 TIDE. The chain launched on 2026-12-29.
- Both chains use proof of work with a 15-second block target. Each block pays
  1 coin at launch. The transfer fee minimum is 0.66 of the native coin from
  block 1.
- The repo configs match the live launch config in
  [`../records/ember-tide-launch-20261229.md`](../records/ember-tide-launch-20261229.md):
  21,000,000 supply cap and 1,000,000 genesis allocation.
- Ember and Tide have no smart-contract virtual machine. EVM JSON-RPC is off.
  EVM chain IDs `7713` (Ember) and `7714` (Tide) are reserved only.
- Each chain currently runs a seed node and one follower node on the same VPS.
  There is no independent indexer. This does not meet Gate 1.
- No market, DEX, bridge, wrapped token, or listing exists for EMBR or TIDE.
  The AUD quote endpoint is a reference tool. It returns `no_quote` for EMBR
  and TIDE because no configured venue lists them.
- The existing ERC-20 NIGHTOWL, `AssetToken`, and
  `contracts/launch-quickswap.cjs` are not Ember or Tide bridge tokens. Do not
  reuse them as wEMBR or wTIDE.
- wNIGHTOWL does not cover EMBR or TIDE. A custodian yes for NIGHTOWL does not
  cover Ember or Tide.

## Chosen route: custodial wrapped tokens

**Primary route:** **Wrapped.com (Tokensoft) with Anchorage Digital** holding
the native reserve, the same route as the NIGHTOWL plan.

- Wrapped.com was founded by Tokensoft and launched with Anchorage. A regulated
  custodian holds the underlying asset 1:1 for users. Tokensoft monitors that
  custody and mints or burns the wrapped token on EVM chains.
- This is a sales-led onboarding route. Get written confirmation that the
  provider still accepts new wrapped layer-1 assets and accepts each Loveriver
  chain separately. Acceptance for Ember does not mean acceptance for Tide.
- Use a separate custody agreement, reserve account, mint/burn ledger, and
  wrapped token contract for each coin.

**Fallback route:** **Hex Trust Canonical Token Wrapping**. Use this only after
Hex Trust confirms in writing that it can custody native EMBR or TIDE and
support the matching Loveriver chain.

**Optional quote:** **BitGo Mint** can mint and burn 1:1 backed tokens, but
custom native blockchains need extra engineering work. Ask for a quote, but do
not rely on it for the first launch.

This is a trusted model. The custodian and mint/burn operator can freeze or
lose reserves. The public terms must say this. It is not a trustless bridge.

### Why other routes do not fit now

- **LayerZero, Wormhole, Axelar, Chainlink CCIP and LI.FI** need a token or
  bridge contract on the source chain. Loveriver Ember and Tide have no
  smart-contract virtual machine. They cannot bridge native EMBR or TIDE today.
- **THORChain Bifrost and Maya Protocol** can add a custom chain without source
  contracts, but their published criteria require an older, more decentralized
  chain, a working node and wallet client, stagenet tests, meaningful use, and
  an audit. Both Loveriver chains are new and experimental. This is a long-term
  option, not a launch route.

## Sequence: start with Ember

Ember is phase 1. Tide is phase 2.

Do not deploy wTIDE, open a TIDE pool, or send a Tide custody request until:

1. the Ember bridge is live and passes a live reserve review; and
2. the Ember launch stability gate in
   [`ember-tide-launch-spec.md`](ember-tide-launch-spec.md) is checked and
   recorded.

A live Tide chain is not proof that the Ember stability gate was recorded.

### First practical step for each coin

| Coin | First practical step |
| --- | --- |
| **EMBR (phase 1)** | Add one independent Ember RPC node and one independent indexer outside the current VPS. Then send the EMBR email draft in [`custodian-inquiry.md`](custodian-inquiry.md) to Wrapped.com/Tokensoft with Anchorage Digital and ask for written acceptance of native EMBR on `loveriver-ember-1`. Use Hex Trust as fallback. Do not write the wEMBR contract or fund a pool before a written yes. |
| **TIDE (phase 2)** | Keep Tide single-chain while Ember bridge work runs. After the Ember bridge passes its live reserve review and the Ember stability gate is recorded, send a separate Tide request based on [`custodian-inquiry.md`](custodian-inquiry.md) to the same custodian and ask for written acceptance of native TIDE on `loveriver-tide-1`. Do not reuse wEMBR, its audits, its custody account, its reserve report, or its pool. |

The Ember fact pack should state the chain ID, genesis hash, block time, money
supply cap, fee rule, current node setup, explorer URL, public wallet client,
test-chain steps, expected users and volume, and the proposed wEMBR design. The
Tide fact pack uses Tide facts and Tide reserve details.

## Token design

- Keep native EMBR and TIDE at 8 decimals. Do not change either chain's unit.
- Issue a new **wEMBR** ERC-20 at 18 decimals on each target EVM chain.
- Issue a new **wTIDE** ERC-20 at 18 decimals on each target EVM chain.
- Conversion rule for each coin: **1 wrapped coin = 1 native coin** in whole
  coins. In base units, `1e18` wrapped units equal `1e8` native units.
- Only the approved bridge operator may mint and burn wEMBR or wTIDE. There
  must be no public mint, no hidden owner mint, and no way to mint without the
  matching native reserve.
- Admin controls should use a named multisig, for example a **5-of-9
  Safe{Wallet}** held by separate people, with a timelock for contract changes.
  Keep the bridge operator role separate from the admin multisig.
- Use separate contracts, operator roles, reserve accounts, and pools for
  wEMBR and wTIDE. Do not share a supply cap, reserve, or pool between them.
- Never mint against future mining rewards. Mint only against native EMBR or
  TIDE already held in custody minus pending redemptions. Wrapped supply must
  stay below the native 21,000,000 cap and the actual reserve.
- Do not use the existing `AssetToken` or fixed-supply ERC-20 NIGHTOWL as
  wEMBR or wTIDE. Reuse only the pool-seeding and verification pattern after
  the new token is audited and deployed.

## Bridge flows

### Wrap: native coin to wrapped coin

Use the same flow for EMBR to wEMBR and for TIDE to wTIDE.

1. The custodian gives the user a deposit address and any required reference.
2. The user sends native EMBR on Ember, or native TIDE on Tide, with a plain
   transfer.
3. Independent bridge nodes wait for the agreed confirmation count. Set this
   count from a reorg test. Use 20 blocks as a starting point, not as a proven
   value. At 15 seconds per block this is about five minutes.
4. The custodian checks the deposit and screens the address and transaction
   under its AML and sanctions rules.
5. Tokensoft or the custodian mints wEMBR or wTIDE on the target EVM chain to
   the user's address. Each mint records the Loveriver transaction hash and the
   matching chain.
6. Publish the deposit, mint, burn, and reserve balances in a public
   reconciliation report. Never mint more wrapped coins than the native balance
   held in custody minus pending redemptions.

### Unwrap: wrapped coin to native coin

1. The user sends wEMBR or wTIDE to the bridge burn address on the EVM chain.
2. The bridge waits for the target chain's finality policy.
3. The operator burns the wrapped coin. The custodian sends native EMBR to the
   user's `fl...` address on Ember, or native TIDE on Tide.
4. Record the EVM burn transaction and the Loveriver payout transaction. Keep a
   single ledger for each coin so a retry cannot pay twice.
5. Large redemptions should have a delay and manual review. State the limit and
   delay in the bridge terms.

## Multichain listing sequence

Start with one chain and one audited token contract. Add chains only after the
first bridge and reserve process passes a live review.

1. **Polygon (chain id 137), Ember first**
   - Deploy wEMBR after the bridge contract audit.
   - Seed a wEMBR/USDC.e pool on QuickSwap V2. Use audited wEMBR, not the
     existing fixed-supply NIGHTOWL token.
   - Apply to the QuickSwap default token list through QuickSwap's official
     process. Creating a pool does not add the token to that list.
   - Apply to LI.FI and Velora EVM token lists after the token has verified
     source code, liquidity, and a live website.
2. **Polygon, Tide second**
   - After the Ember bridge passes its live reserve review, deploy audited
     wTIDE and seed a separate wTIDE/USDC.e pool on QuickSwap V2.
   - Apply separately to the QuickSwap list, LI.FI, and Velora. Do not assume an
     Ember or NIGHTOWL listing covers TIDE.
3. **Base (chain id 8453)**
   - Deploy the same audited wEMBR contract and add a QuickSwap V2 pool.
   - Repeat later for wTIDE after the Ember Base market is live.
   - Apply to Base ecosystem lists and a second major Base DEX if it accepts the
     token and liquidity terms.
4. **Arbitrum One (chain id 42161)**
   - Deploy wEMBR and open a Uniswap V3 pool or another Arbitrum DEX pool.
   - Fund the five liquidity wallet addresses in the ignored key folder before
     any pool launch.
   - Repeat for wTIDE only after the Ember bridge has a track record.
5. **Ethereum mainnet (chain id 1)**
   - Deploy wEMBR and wTIDE and open Uniswap V3 pools only after the bridge has
     a track record and an independent reserve attestation for each coin.
6. **Listing sites and aggregators**
   - Apply to CoinGecko and CoinMarketCap after there is a live market, website,
     docs, explorer, audit, and public bridge risk disclosure for that coin.
   - Apply to LI.FI for token discovery on EVM chains only. LI.FI is not the
     Loveriver bridge. Native deposits and withdrawals must use the custodian
     process until a route provider integrates the bridge directly.
   - Treat centralized exchanges as a later step. They need legal review,
     custody support, compliance checks, and real volume. Do not promise a date.

Do not describe wEMBR as EMBR or wTIDE as TIDE. Do not merge their supply or
pools with ERC-20 NIGHTOWL, wNIGHTOWL, or each other.

## Checks and gates

### Gate 1: chain readiness

Complete this for Ember first, then repeat for Tide before Tide bridge work.

- Run at least two independent Loveriver RPC nodes and one independent indexer
  for the coin. Do not use one VPS or one seed node as the only bridge source.
- Publish a stable chain ID, address format, reserved EVM chain ID (`7713` for
  Ember, `7714` for Tide), block time, and confirmation policy.
- Test reorgs, delayed blocks, restart recovery, duplicate deposits, and missing
  transactions on a test chain before taking real deposits.
- Confirm native transfer rules, 0.66 minimum fee, 8 decimals, and `fl...` to
  `0x...` address conversion against the live node.
- Provide a public wallet or JavaScript/TypeScript client and stagenet
  instructions for the custodian and bridge operator.
- Complete an independent chain review and node hardening. A bridge custodian
  will not accept an unaudited single-node chain without its own review.
- Check and record the Ember launch stability gate before Tide bridge work:
  seven full days after public launch with no unresolved critical issue, no
  stall longer than five minutes, two synced nodes, reliable explorer and API
  over TLS, passing backup restore and monitoring, no secret leak, and the
  fee-burn timer installed and documented.

### Gate 2: custodian and legal

- Get written confirmation from Wrapped.com/Tokensoft and Anchorage Digital, or
  from Hex Trust, that native EMBR and the Loveriver Ember chain are accepted.
  Do this separately and later for native TIDE and Loveriver Tide.
- Sign a custody agreement for each coin that states who owns the reserve, how
  it is segregated, what happens in insolvency, who can freeze it, and how
  redemptions work.
- Confirm AML, KYC, sanctions, tax, and restricted-jurisdiction rules for every
  target chain. Get legal advice that each wrapped token is not offered as an
  unlicensed security in the markets you serve.
- Agree the mint/burn authority, emergency pause, daily limits, fees, support
  process, and redemption service level for each coin.
- Publish the custodian name, reserve policy, risks, and contact process before
  launch.

### Gate 3: smart-contract security

- Write a dedicated wEMBR contract and a dedicated wTIDE contract with
  restricted mint and burn, pause, supply checks, and no public mint.
- Use two independent smart-contract audits for each contract. Publish both
  reports and the final bytecode hashes.
- Run mint, burn, allowance, pause, role-change, cap, and failed-transfer tests
  on a local chain and a public testnet.
- Verify the source code on every block explorer and publish the deployment
  script and constructor arguments.
- Set a bug bounty before real value is accepted. Do not claim a contract is
  safe just because a test suite passes.

### Gate 4: operations and reserve control

- Separate bridge operator keys, admin keys, and cold reserve keys for each
  coin. Use named custody or MPC for reserves and a Safe{Wallet} multisig for
  admin changes.
- Set per-transaction and daily mint limits. Start small and raise them after
  live reconciliation passes.
- Run a daily reserve check for each coin: total wrapped supply must equal
  native coin in custody minus pending redemptions. Publish the result.
- Get periodic independent attestations of each native reserve. Publish the
  attestation and mint/burn ledger.
- Write and test an incident plan: pause minting, freeze withdrawals, publish a
  notice, replace a key, and pay verified claims.
- Keep keys out of git, logs, chat, and build outputs. Back up recovery
  material securely.

### Gate 5: listing readiness

- Token contract verified, audits published, bridge terms live, reserve report
  live, and explorer links working for that coin.
- Liquidity seeded from a disclosed wallet. Disclose whether LP tokens are
  locked or held by a multisig.
- Website and docs state clearly: **wEMBR is a custodial wrapped token, not
  native EMBR; wTIDE is a custodial wrapped token, not native TIDE; the
  Loveriver chains are not trustlessly bridged.**
- Apply separately to the QuickSwap token list, LI.FI, Velora, CoinGecko,
  CoinMarketCap, and each DEX or exchange for each token. Approval by one does
  not grant approval by another.
- Do not use wash trading, fake volume, or unbacked supply to meet listing
  requirements.

## Stop conditions

Stop bridge work for a coin if any of these is true:

- No named custodian accepts Loveriver Ember or Loveriver Tide in writing for
  that coin.
- The chain cannot provide independent nodes, stable indexing, and a tested
  confirmation policy.
- The bridge contract is not audited or cannot enforce the reserve limit.
- The reserve account and mint ledger cannot be reconciled daily.
- Legal review says the wrapped token cannot be offered in the target markets.
- Ember bridge work cannot pass its live reserve review before Tide work starts.

If a custodian declines, keep native EMBR or TIDE single-chain. Do not use an
unbacked token or imply that it is a bridge. Do not create a fake market or a
price for EMBR or TIDE.

## Long-term trustless or decentralized option

Revisit **THORChain Bifrost** and **Maya Protocol** only after each Loveriver
chain meets their published criteria: at least two years since genesis, no more
than one hard fork every six months, independent decentralization, meaningful
volume and users, a working node client and wallet client, stagenet testing,
and an audit. A THORChain integration would still need a new Bifrost
`ChainClient` and a node vote. It is not a shortcut around the current limits.
A trustless bridge inside Loveriver would need a smart-contract virtual machine
or a consensus upgrade that adds hashlock and timelock rules; neither exists
today.

## Sources

- NIGHTOWL bridge route and gates:
  [`bridge-and-listing-plan.md`](bridge-and-listing-plan.md)
- Ember and Tide launch facts:
  [`ember-tide-launch-spec.md`](ember-tide-launch-spec.md) and
  [`../records/ember-tide-launch-20261229.md`](../records/ember-tide-launch-20261229.md)
- Wrapped.com model: <https://tokensoft.gitbook.io/wrapped-com>
- Tokensoft wrapped-asset architecture: <https://tokensoft.com/blog/tokenization-platform.html>
- Anchorage and Tokensoft wrapped Filecoin: <https://www.anchorage.com/press-room/anchorage-and-tokensoft-bring-wrapped-filecoin-wfil-to-ethereum>
- Hex Trust token wrapping: <https://hextrust.com/services/token-wrapping>
- BitGo Mint overview: <https://developers.bitgo.com/docs/mint-tokens-overview>
- THORChain new-chain criteria: <https://dev.thorchain.org/new-chains/evaluating-new-chains.html>
- THORChain new-chain process: <https://dev.thorchain.org/new-chains/new-chain-process.html>
- Maya Protocol new-chain guide: <https://docs.mayaprotocol.com/mayachain-dev-docs/protocol-development/adding-new-chains>
