# Funded market-making and trading plan

**Status:** plan only. No market maker, exchange, bridge or funded pool is live.
No code can make a coin trade without a buyer or seller.

## The rule liquidity cannot bypass

A market maker fills trades from its own inventory. It holds the coin and the
quote asset, such as USDC or BTC. That inventory is liquidity. Bitcoin trades
because exchanges and many market makers hold BTC and dollars across many
venues. It is not a special code trick.

A constant-product pool can only pay out what it holds. If a pool has 1 USDC,
it cannot pay out 1 billion dollars of any coin. If a buyer sends 1 USDC, the
most they can receive is close to half of the token reserve in the pool. Cheap
tokens in a thin pool are not 1 billion dollars of cash. To turn tokens into
BTC worth 1 billion dollars, a BTC seller must hold or finance that much BTC.

For a pool with quote reserve `Q`, a buy of size `X` moves the price by about
`2X / Q` after the trade, before fees. Examples:

| Trade size | Quote reserve for about a 5% price move | Quote reserve for about a 1% price move |
| --- | ---: | ---: |
| 1,000 USDC | about 40,000 USDC | about 200,000 USDC |
| 10,000 USDC | about 400,000 USDC | about 2,000,000 USDC |
| 1,000,000 USDC | about 40,000,000 USDC | about 200,000,000 USDC |
| 1,000,000,000 USDC | about 40,000,000,000 USDC | about 200,000,000,000 USDC |

The token side needs the same value at the chosen starting price. For example,
at a starting price of 0.01 USDC per token, 40,000 USDC pairs with 4,000,000
tokens. This is an example, not a valuation. The price is set by the ratio the
project funds.

**A 1 billion dollar trade needs a counterparty, market maker or pool with
roughly 1 billion dollars of inventory and risk capacity.** No software change
can remove that requirement. Do not fake fills, fake volume or a fake price.

## What can trade today

| Asset | Where it lives | Can it trade now? |
| --- | --- | --- |
| Native NIGHTOWL | Loveriver Entangle only | No market. Wallet-to-wallet transfers only. No DEX or bridge on Loveriver. |
| ERC-20 NIGHTOWL | Polygon or Base via `contracts/launch-quickswap.cjs` | A separate 18-decimal token with no backing. A funded QuickSwap V2 pool can trade it. It is not native NIGHTOWL. |
| wNIGHTOWL | Not deployed | Needs the custodial bridge plan to pass first. |
| BTC | External market | Native NIGHTOWL cannot trade to BTC today. Needs a bridge to wNIGHTOWL and a WBTC market, or a centralized exchange that accepts NIGHTOWL deposits. |

The existing script does not make a market maker. If no one funds the pool,
there is no trade. If the project funds it, the project is the liquidity
provider and carries the inventory and price risk.

## Which asset to fund first

1. **Do not spend a professional market-making budget on the current unbacked
   ERC-20 NIGHTOWL as if it were native NIGHTOWL.**
2. You may run a small **project-funded pilot** on Polygon with the current
   ERC-20 NIGHTOWL. Label it clearly as a separate token with no reserve.
3. The main route is to finish the custodial bridge in
   [`bridge-and-listing-plan.md`](bridge-and-listing-plan.md), then market
   audited `wNIGHTOWL` on Polygon and Base, and later a `wNIGHTOWL/WBTC` market
   on Arbitrum One or Ethereum.

Do not use the fixed-supply ERC-20 BTC, ETH, USDC, USDT, AVAX or AUD tokens
from `deploy-mainnet-asset-tokens.cjs` as if they were real assets. They are
separate tokens with no reserve. Any market for them needs its own disclosure,
legal review and liquidity. One pool cannot back every coin.

## Named market makers to contact

Request written quotes from these firms. None has agreed to support NIGHTOWL.

| Firm | What they offer | What they require |
| --- | --- | --- |
| **Wintermute** | Token liquidity across CEX, DEX and aggregators; token loan plus call option structure. | KYC and onboarding. Public material says it works with projects that expect top-tier exchange listings. No published minimum size. |
| **GSR** | Market making on 60+ CEX and DEX venues; loan or fee-based structures. | Signed client agreement, due diligence and KYC/AML before trading. |
| **Keyrock** | Market making, token loans and onchain/DEX liquidity management. | Master services agreement and master loan agreement for market making; custody agreement for over-the-counter trades. |
| **Amber Group** | Liquidity provision and market making; public token-loan precedents. | Onboarding and a negotiated agreement. No published minimum size. |
| **Flowdesk / Caladan** | Alternative liquidity providers for token issuers and exchanges. | Ask for current onboarding terms, venues and minimums. |

For onchain liquidity only, also ask **Arrakis Finance** (Arrakis Pro) and
**Gamma Strategies**. They run non-custodial managed vaults for token issuers.
Arrakis currently lists Uniswap, Aerodrome, PancakeSwap, Velodrome and Solana;
it does not list QuickSwap V2. QuickSwap V2 is a plain 50/50 pool with no active
manager. QuickSwap V3/V4 uses Algebra and is not the QuickSwap V2 script in this
repo. If you run your own bot, **Hummingbot** is open source, but its Gateway
does not list a QuickSwap connector; QuickSwap V2 would need a custom connector
or simple manual rebalancing.

## Funding models

### 1. Project-owned pool (simplest pilot)

- The project supplies both NIGHTOWL (or wNIGHTOWL) and USDC.e to QuickSwap V2.
- The project owns the LP tokens and keeps the fees.
- The project carries price risk and impermanent loss.
- This is the only route that uses the current `launch-quickswap.cjs` script.
- Start small. Use it to test the flow, not to claim deep liquidity.

### 2. Token loan to a market maker

- The project lends tokens to a market maker for a fixed term.
- The market maker quotes buy and sell prices and reports inventory.
- The deal often includes a call option or strike price. Read the terms.
- Risks: the market maker may sell or hedge the tokens, the price may fall, and
  the loan can dilute or pressure the market. Get legal and treasury review.
- A signed loan agreement, collateral terms, reporting and return terms are
  required before the tokens leave the treasury.

### 3. Retainer or managed liquidity

- The project pays a fee and may also supply inventory.
- The market maker manages orders or DEX positions under agreed limits.
- Ask for spread, depth, uptime, inventory and reporting commitments. Do not
  pay for fake volume or wash trades.

### 4. BTC pair

- A `wNIGHTOWL/WBTC` pool needs both wNIGHTOWL and real WBTC in the pool.
- A centralized BTC pair needs an exchange that accepts NIGHTOWL deposits and
  withdrawals and lists NIGHTOWL/BTC.
- A market maker for BTC needs BTC inventory or a hedge. It will not provide
  BTC liquidity from nothing.
- Finish the bridge and reserve process before asking for any BTC market.

## Budget scenarios

These are planning examples, not quotes from a market maker.

- **Pilot only:** fund a small QuickSwap V2 pool with an amount you can afford
  to lose. Use a small NIGHTOWL reserve and the matching USDC.e at a price you
  set. Expect high price impact. Do not market it as deep liquidity.
- **Serious DEX market:** use the table above to pick the largest trade size you
  want to support and the price move you will accept. Fund both sides of the
  pool at that size. For example, to keep a 10,000 USDC trade near a 5% price
  move, the quote side needs about 400,000 USDC and the token side needs the
  same value at the starting price.
- **Market-maker program:** expect the market maker to set minimum volume,
  exchange listing and inventory requirements. Some will not take a token
  without a top-tier exchange listing. Ask before you spend on legal work.
- **BTC market:** budget for both sides in BTC terms and for hedging. A BTC
  pair with less than the needed BTC reserve will have the same slippage math.

## Checks before any funds move

### Legal and compliance

- Legal opinion on the token, market-making agreement, token loan, custody and
  restrictions by country.
- KYC/AML and sanctions checks on the market maker and its principals.
- Written rule that the project will not use wash trades or fake volume.
- Public disclosure that the existing ERC-20 NIGHTOWL is not native NIGHTOWL
  and has no backing. Use a separate `wNIGHTOWL` only after the bridge is live.
- Check whether the market-making or loan agreement creates a security,
  derivative or lending obligation.

### Security and custody

- Audit the token contract and bridge before funding a real market.
- Verify every contract address and bytecode hash on the block explorer.
- Hold treasury and LP keys in a multisig or qualified custody, not one hot key.
- Confirm the market maker's custody, insurance, reporting and withdrawal
  controls. Check references and licenses.
- Keep private keys, RPC URLs and agreements out of git and chat.

### Market and operations

- Choose the venues and pairs. For Polygon, the current QuickSwap V2 pair is
  NIGHTOWL/USDC.e. Confirm the exact token and quote addresses.
- Test deposit, withdraw, wrap, unwrap, swap and emergency pause on a testnet
  before mainnet.
- Set maximum inventory, daily loss limit, order size, spread and rebalancing
  rules.
- Put monitoring on price, reserves, pool balance, open orders, bridge
  reconciliation and wallet balances.
- Publish an inventory and reserve report. Do not call the price a guarantee.

### Exchange and data listings

- Apply to QuickSwap token list, LI.FI, CoinGecko and CoinMarketCap only after
  live verified markets, website, docs, audit and liquidity exist.
- Centralized exchanges need legal, compliance, custody and technical reviews.
  Apply after the bridge and token audit. Do not promise a listing date.
- A market maker can help with exchange expectations, but it cannot promise a
  listing or make an exchange accept the asset.

## Step-by-step plan

1. **Choose the asset to fund.** Recommend waiting for audited `wNIGHTOWL` for
   the main market. Use the current ERC-20 only for a small clearly labelled
   pilot.
2. **Build the data room.** Token facts, chain facts, audit reports, supply,
   unlock or emission plan, website, docs, explorer, team and legal entity.
3. **Run legal and security checks.** Complete token/chain audits and the
   bridge plan, or keep the pilot small and disclose the gaps.
4. **Fund a small pilot.** Use the QuickSwap V2 script with project-owned
   funds. Measure fills, slippage, spread, inventory and volume. Do not fake
   activity.
5. **Send the market-maker request.** Ask Wintermute, GSR, Keyrock and Amber
   Group for terms. Include venues, pairs, inventory, loan terms, fees, minimum
   listing or volume requirements, reporting, termination and BTC capability.
6. **Compare the offers.** Check total cost, token loan size, option strike,
   lockup, collateral, reporting, conflicts and exit terms.
7. **Sign and fund.** Use a written agreement, custody controls and limits.
   Start with a capped pilot and raise limits only after reporting works.
8. **Add markets in order.** Polygon quickSwap V2 first, then Base; then
   Arbitrum/Ethereum wNIGHTOWL pools after the bridge; then BTC pairs and
   centralized exchanges when legal and custody support exists.

## Stop conditions

Do not fund a market if any of these is true:

- You do not have the inventory to support the trade size you promise.
- No signed market-maker or token-loan agreement exists.
- The token is unbacked and you are presenting it as native or wrapped.
- The bridge has no custodian, audit or reserve check.
- Legal or compliance review has not approved the plan.
- The market maker asks for fake volume, wash trading or misleading marketing.
- The budget would put core project funds or user funds at risk.

## Sources

- Wintermute liquidity: <https://www.wintermute.com/liquidity>
- GSR markets: <https://www.gsr.io/services/markets>
- Keyrock market making: <https://keyrock.com/service/market-making>
- Keyrock onchain liquidity: <https://keyrock.com/service/onchain-liquidity>
- Amber Group liquidity provision: <https://www.ambergroup.io/products/alir>
- Arrakis Pro documentation: <https://docs.arrakis.finance/>
- Gamma Strategies documentation: <https://docs.gamma.xyz/gamma/lp-vaults/introduction>
- Hummingbot Uniswap Gateway: <https://hummingbot.org/exchanges/gateway/uniswap>
- QuickSwap pools: <https://docs.quickswap.exchange/overview/pools>
- THORChain new-chain criteria: <https://dev.thorchain.org/new-chains/evaluating-new-chains.html>
