# the.loveweb.connection

the.loveweb.connection is the project name for the Loveriver Entangle native
chain. Its native currency remains NIGHTOWL, and its existing network identifier
`loveriver-entangle-1` is preserved so the rename does not create a new network.
The native node RPC remains separate from the read-only Monero daemon client.
This connection reads Monero chain and peer data; it does not merge consensus,
collect fees from other blockchains, or establish a price for NIGHTOWL.

A complete, self-contained proof-of-work blockchain node: consensus, peer
network, HTTP API, block explorer, wallet CLI, and the files to run it on a VPS.
It needs **no runtime dependencies for the chain itself** — Node.js 24 runs
the TypeScript sources directly — so deploying a node is `git clone` plus a
service. The optional `swap` command loads [ethers](https://ethers.org/) for EVM
signing; `npm install` provides it, and the node runs without it.

> **Status: experimental.** This is a working chain, not an audited one. It has
> no economic security budget, no light clients and no exchange trading or
> custody integration.
> Do not treat its coins as valuable.

## External software

This repository does not vendor, build or execute Monero, Bisq, p2pool, Blink or
other external projects. The optional integrations are thin clients that call
only documented read-only APIs; they do not download or run code from those
repositories. Treat every external response as untrusted data.

## What is here

| Layer | What it does | Source |
| --- | --- | --- |
| Consensus | SHA-256 proof of work, 15s target, difficulty retarget every 20 blocks (no proportional clamp), fixed 1 NIGHTOWL reward per block (no halving) | `src/block.ts` |
| Transactions | ed25519 signatures, account model with per-sender nonces, fees, 8 decimals | `src/tx.ts` |
| State | Balances and nonces, deterministic state root over the sorted account list | `src/state.ts` |
| Chain | Genesis bootstrap, append-only store, heaviest-work reorg with full validation, restart replay | `src/chain.ts`, `src/store.ts` |
| Mempool | Fee ordering, nonce sequencing, replacement by higher fee | `src/mempool.ts` |
| Miner | Builds from the mempool, searches nonces, submits and broadcasts | `src/miner.ts` |
| P2P | TCP, newline-delimited JSON, handshake on chain id + genesis, locator sync, relay | `src/p2p.ts` |
| API | JSON endpoints plus a self-contained explorer page at `/` | `src/rpc.ts`, `src/explorer.ts` |
| CLI | Run a node, mine, create wallets, send transfers, read status, quote fiat and on-chain trades | `src/cli.ts` |

### Module API

- `encoding.ts` — `Json`, `canonicalJson`, `compactObject`
- `crypto.ts` — `generateKeyPair`, `encodePrivateKey`, `decodePrivateKey`,
  `parsePrivateKeyObject`, `addressFromPublicKey`, `sign`, `verify`,
  `sha256Hex`, `doubleSha256Hex`, `merkleRoot`, base58 encode/decode
- `block.ts` — `targetFromDifficulty`, `difficultyTargetHex`, `headerWork`,
  `blockHash`, `headerHasher`, `computeMerkleRoot`, `nextDifficulty`,
  `blockRewardAt`, `validateBlock`, `parseBlock`
- `state.ts` — `State` with `accounts`, `get`, `balance`, `nonce`, `credit`,
  `applyTx`, `applyBlock`, `root`, `topAccounts`, `totalSupply`
- `units.ts` — `DECIMALS`, `UNIT`, `parseAmount`, `formatAmount`
- `log.ts` — `createLogger(level, scope)`, `loggerFor(scope)`, `Logger`
- `read-only-json.ts` — `ReadOnlyJsonClient`, `ReadOnlyJsonProfile` (shared read-only requests, timeout, JSON and HTTP error handling)
- `bisq-markets.ts` — `BisqMarketsClient`, `createBisqMarketsClient` (read-only public Bisq Markets REST API, CLI only)
- `p2pool.ts` — `P2PoolClient`, `createP2PoolClient` (read-only p2pool local web API, CLI only)
- `blink.ts` — `BlinkClient`, `createBlinkClient` (read-only Blink GraphQL API, CLI only)
- `monero.ts` — `MoneroDaemonClient`, `createMoneroDaemonClient` (read-only Monero daemon RPC, CLI only)
- `dogecoin.ts` — `DogecoinClient`, `createDogecoinClient` (read-only Dogecoin JSON-RPC, CLI only)
- `data-hub.ts` — `DataHub`, `createDataHub` (isolated read-only snapshot across Bisq, p2pool, Monero and Blink; CLI only)
- `drughub-signer.ts` — `DrughubBalances`, `loadDrughubBalances` (reads public addresses from `index.csv` for balance checks without opening key files), `DrughubSigner`, `loadDrughubSigner` (loads keys only when signing or sending; keys stay private)
- `hub-server.ts` — `startHubServer` (read-only HTTP adapter for the unified snapshot)
- `hub-store.ts` — optional Memory, D1 and MySQL projections of successful hub captures
- `upgrade-planner.ts` — `parseUpgradeManifest`, `planUpgrades`, `renderFusionPolicy`, `UPGRADE_BOUNDARY` (height-gated schedule and empty automatic-update boundary; never applies)
- `swap.ts` — `executeSwap`, `readEvmKeyFile` (EVM signing and broadcast; loaded only by `swap`)
- `abort.ts` — `raceWithSignal` (one waiter's cancellation does not cancel a shared fetch)
- `aud-coin.ts` — `XeAudValuationClient`, `createXeAudValuationClient` (read-only XE.com AUD/USDC valuation with integer inflation correction)
- `fiat.ts` — `FiatPrice`, `FiatPriceBook`, `quoteFiatSwap`, freshness/bid/ask, outlier and spread helpers
- `prices.ts` — `fiatPriceSource`, per-venue sources and `mergePriceBooks`
- `generic-venue.ts` — `fetchGenericPrices` (config-mapped JSON AUD ticker)
- `btcmarkets.ts` — `fetchBtcMarketsPrices` (BTC Markets AUD market list and bulk tickers)
- `independentreserve.ts` — `fetchIndependentReservePrices` (targeted Independent Reserve AUD summaries)
- `lifi.ts` — `LifiClient`, aggregator request/quote types, single-flight and short quote cache
- `velora.ts` — `VeloraClient` (formerly ParaSwap Market API), independent same-chain route fallback
- `aggregators.ts` — `FallbackAggregator` for an ordered route-provider list
- `quote-service.ts` — `QuoteService`, `createQuoteService` and quote outcome types
- `quote-request.ts` — `AssetRef`, `QuoteRequest`, `parseQuoteQuery`, `validateQuoteRequest`, `assetIdentity`, `chainIdOf` and `NATIVE_TOKEN_ADDRESS`
- `quote-guard.ts` — `QuoteGuard` (per-client rate, concurrency, deadline and URL caps)
- `quote-valuation.ts` — `audValue`, `valued`, `usdBridge`, `ValueBasis` and `Valuation`
- `quote-ranking.ts` — `rankQuotes` and `RankableQuote`/`RankedQuotes` types
- `quote-provenance.ts` — `quotePriceSources`
- `quote-http.ts` — `quoteHttpResponse` (shared 200/502 outcome mapping)
- `quote-metrics.ts` — `QuoteMetrics` process-lifetime counters and timings
- `quote-server.ts` — `startQuoteServer`

## Quickstart

Requires Node.js 24 or newer.

```bash
cd chain
npm install                    # typecheck/tests and the swap command; a node runs without it

node src/cli.ts wallet new --out keys/node1.json
node src/cli.ts mine --key keys/node1.json
```

That starts a node on `0.0.0.0:20100` (P2P) and `0.0.0.0:8545` (API), mining
with the new key and storing data in `./data`. Open <http://127.0.0.1:8545/> for
the explorer.

Run a second node on the same machine that follows the first:

```bash
node src/cli.ts wallet new --out keys/node2.json
CHAIN_DATA_DIR=./data2 \
CHAIN_P2P_PORT=20200 \
CHAIN_RPC_PORT=8546 \
CHAIN_P2P_PEERS=127.0.0.1:20100 \
node src/cli.ts node
```

Wallet verbs talk to a running node:

```bash
node src/cli.ts wallet balance --key keys/node1.json
node src/cli.ts wallet send --key keys/node1.json \
  --to <address> --amount 1.5 --fee 0.001
node src/cli.ts status
```

## Drughub wallet generator and refills

`scripts/generate-drughub-wallets.mjs` creates the Drughub NIGHTOWL and EVM
wallet files, funds them on a local chain, and writes public `index.csv`,
`summary.json`, and `chain.config.json` files. The saved chain config matches
the saved genesis and the chain data folder, so the chain can be reopened with
it. Wallet files stay under `keys/generated/drughub` by default, are mode
`0600`, and are ignored by git. The generator never prints private keys.

The default set has 6 operators, 6 admins, 6 deployment, 6 treasury and 9,999
user wallets. User wallets use the short transaction labels `user-00001`
through `user-09999` for `drughub send`, `drughub balance` and the index. Each
user, admin, deployment and treasury wallet starts with `999,999,999` NIGHTOWL,
and each operator starts with `9,999,999` NIGHTOWL. The faucet fills every
operator, admin, deployment, treasury, user and EVM chain address. It refills
operators with no refill cap whenever their balance is short, then tops each
operator back up to its target.

```bash
node scripts/generate-drughub-wallets.mjs --out /tmp/drughub-check --batch 6
node scripts/generate-drughub-wallets.mjs --out /tmp/drughub-check --batch 1 \
  --counts 1,1,1,1,66 --operator-amount 3999999996.04
node scripts/generate-drughub-wallets.mjs --verify --out /tmp/drughub-check
```

Useful flags:

- `--out <dir>` writes the wallet set to another folder.
- `--batch <entries>` sets the number of wallet pairs per block (default `24`).
  Smaller batches make verification runs cross 100 blocks; the value must be a
  positive integer.
- `--operator-amount <NIGHTOWL>` sets each operator wallet's target and initial
  funding (default `9,999,999` NIGHTOWL). It accepts up to 8 decimals. For
  example, `3999999996.04` makes an operator empty every second batch of one
  entry, so verification can check zero-balance refills and nonzero top-ups.
- `--user-amount <NIGHTOWL>` sets each user wallet's target and funding
  (default `999,999,999` NIGHTOWL). It accepts up to 8 decimals. For example,
  `--user-amount 9999999999` gives every user wallet 9,999,999,999 NIGHTOWL.
- `--counts <operators,admins,deployment,treasury,users>` overrides the role
  wallet counts for smaller verification runs.
- `--verify` checks saved output without writing anything: block hashes, work,
  state roots, index balances, total supply, saved key matches, file modes and
  key leaks. Use it with `--out <dir>`; it cannot be combined with `--batch`,
  `--counts`, `--operator-amount` or `--user-amount`.

The generator writes to a sibling staging folder named
`<out>.staging-<random hex>`. It creates a missing parent folder first and
creates the staging folder in one exclusive step, so an existing folder is
never reused. On success it renames the staging folder to `--out`. On an error
or on `SIGINT`/`SIGTERM`, it removes the staging folder and leaves no partial
output.

Run the optional full-scale smoke test with `npm run test:generator:full`. It
uses the default 6 operators and 10,023 wallet pairs (20,048 keys) and is not
part of the fast `npm test` run.

Refills continue with no reward halving and no refill count limit: the faucet
tops up an operator each time it is short, and the block reward stays at 1
NIGHTOWL after 100 blocks. The requested empty-wallet delay is `0.00001`
seconds (`0.01` ms), but Node's `setTimeout` timer floor clamps delays below
`1` ms to `1` ms. The real refill wait is therefore `1` ms (`0.001` seconds),
still well under the one-second limit. A wallet waits only when its balance is
exactly `0`; a nonzero top-up skips the timer.

## Local RPC node

`npm run rpc:node` starts a follow-only node with the REST RPC on
`http://127.0.0.1:8555`, EVM JSON-RPC on `http://127.0.0.1:8556`, P2P on
`127.0.0.1:20200`, and data in `./data/rpc-node`. It uses the existing
`chain.config.json` genesis and does not copy wallet keys. Stop it with Ctrl-C.
Set `AI_API_KEY` before starting to allow advisor answers; set
`AI_DAILY_BUDGET` to change the default 200 requests per UTC day. `POST /api/ai/advisor`,
`POST /api/liquidity/place` and `POST /api/liquidity/settle-fee` are locked by
default. Set `CHAIN_OPERATOR_TOKEN` before starting, or use
`CHAIN_RPC_ADVISOR=1` or `CHAIN_RPC_LIQUIDITY_PLACE=1` on a private node.

## Consensus rules

- **Genesis.** Block 0 is derived from `chain.config.json`: chain id, timestamp
  (ISO-8601 or epoch milliseconds), difficulty, reward schedule and allocations.
  Every node must share it byte for byte; a node refuses to start against a data
  directory from another genesis. If you change genesis parameters, stop the
  node, delete its data directory (default `./data`, or `CHAIN_DATA_DIR`), and
  start it again to create the new genesis block. Keep wallet keys outside the
  data directory.
- **Block hash.** SHA-256 over the canonical header. A block is valid when its
  hash is numerically below `2^256 / difficulty`.
- **Difficulty.** Retargets every `genesis.retargetInterval` blocks from the
  wall-clock time the window took, scaled by expected/actual time with no
  proportional clamp, and floored at `genesis.minDifficulty`. There is no 4x
  guard: a window that was 40x too fast raises difficulty 40x. Every node must
  run the same rule, so changing it is a hard fork.
- **Timestamps.** A block must be later than the median of the previous 11 and
  no more than two minutes in the future.
- **State.** Transactions execute in order; each must carry the sender's next
  nonce and cover `amount + fee`. The miner receives the subsidy plus fees. The
  state root in the header must match the state those transactions produce.
- **Reorgs.** A branch is adopted only when it carries strictly more cumulative
  work; every block in it is revalidated, state is replayed from the fork point,
  and the block file is rewritten atomically.

Every block pays 1 NIGHTOWL and the reward never halves. One NIGHTOWL is
100,000,000 units; the API and wallet always speak integer units.

## API

Read endpoints are public and `no-store`. Writes to chain state are a signed
transaction and, when the operator allows it, one mining round. The AUD
liquidity placement and fee-settlement routes record external AUD accounting
only; they do not issue AUD or change chain state.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/` | Explorer page |
| GET | `/health` | Liveness probe |
| GET | `/api/status` | Height, tip, difficulty, supply, peers, mempool |
| GET | `/api/upgrade` | Current node version and read-only upgrade planner boundary |
| GET | `/api/blocks?limit=20&from=N` | Recent blocks, or ascending from a height |
| GET | `/api/block/:heightOrHash` | One block with its transactions |
| GET | `/api/tx/:hash` | A confirmed or pending transaction |
| GET | `/api/transactions?limit=20` | Latest transactions |
| GET | `/api/account/:address` | Balance and nonce |
| GET | `/api/accounts?limit=50` | Richest accounts |
| GET | `/api/fiat/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8` | AUD/on-chain quote (requires `fiat.enabled`) |
| GET | `/api/fiat/metrics` | quote/cache/feed counters (requires `fiat.enabled`) |
| GET | `/api/liquidity` | External AUD backing and trade-liquidity summary |
| GET | `/api/liquidity/aud-coin` | Quote-only XE.com AUD/USDC valuation of external AUD (`?aud`, `?audCents`, optional `?inflationBps`); no USDC redemption |
| POST | `/api/liquidity/place` | Record an external AUD placement (`aud` or `audCents`; needs an operator flag or token) |
| POST | `/api/liquidity/settle-fee` | Collect the AUD trade fee for a move quote (`from`, `to`, `tradeCents` and required `reference` or `paymentReference`; needs an operator flag or token) |
| POST | `/api/liquidity/move-quote` | Assessment-only move quote; returns liquidity and fee, does not move funds |
| GET | `/api/ai/advisor` | Advisor configured status (never exposes the key) |
| POST | `/api/ai/advisor` | Ask the shared AI advisor with chain and liquidity context (needs an operator flag or token; tokenless calls are rate-limited) |
| GET | `/api/ordiscan` | Ordiscan catalog, rarity colours, internal wallet summary and rules |
| GET | `/api/ordiscan/catalog` | Ordiscan coin, minerals and shards with rarity colours and movement metadata |
| GET | `/api/ordiscan/preview.svg` | Public SVG movement preview of the Ordiscan minerals and shards (`/api/ordiscan/movement.svg` is an alias) |
| GET | `/api/ordiscan/rpc` | Read-only Ordiscan Ordinals / Electrs JSON-RPC status and allowed methods |
| POST | `/api/ordiscan/rpc` | Read-only JSON-RPC call to the Ordiscan Ordinals / Electrs gateway |
| GET | `/api/ordiscan/wallets` | Internal wallet currency and shard particle ledger |
| GET | `/api/ordiscan/wallets/:address` | One internal Ordiscan wallet summary |
| POST | `/api/ordiscan/wallets` | Register a wallet and assign starter shard particles (needs an operator flag or token) |
| POST | `/api/ordiscan/place` | Place internal currency units into a wallet (needs an operator flag or token) |
| POST | `/api/ordiscan/place-shards` | Place shard particles into a wallet (needs an operator flag or token) |
| GET | `/api/mempool` | Pending transactions |
| GET | `/api/mining` | Local miner state, chain head, mempool size and difficulty |
| GET | `/api/peers` | Connected peers |
| POST | `/api/tx` | Submit a signed transaction |
| POST | `/api/mine` | Mine one block (requires `rpc.mineEnabled`) |

The list endpoints clamp nothing: `limit` accepts any positive integer and
returns as many rows as exist.

### External AUD liquidity, move quotes and fee settlement

AUD remains an external asset. The chain does not issue, mint or custody AUD.
`GET /api/liquidity` returns the persisted AUD backing ledger and stays public.
`POST /api/liquidity/place` takes `{"aud":"1.00"}` or `{"audCents":"100"}`. Each AUD
adds AUD 1:1 reserve backing and 2,000,000,000 trade liquidity units. The
ledger is saved as `aud-liquidity.json` in the node data directory with mode
`0600`; a damaged state file refuses to load.

Placement and fee settlement are locked by default. Set `CHAIN_OPERATOR_TOKEN`
and send `Authorization: Bearer <token>` or `x-operator-token: <token>`. A
missing or wrong token returns 401 `operator_auth_required`. If no token is
set, the operator can explicitly allow tokenless liquidity writes with
`rpc.liquidityPlaceEnabled` or `CHAIN_RPC_LIQUIDITY_PLACE=1`; without either
setting, placement returns 403 `liquidity_place_disabled` and fee settlement
returns 403 `liquidity_settle_disabled`. When a token is set, it is always
required. Keep this flag off on a public RPC.

`POST /api/liquidity/move-quote` takes
`{"from":"AUD","to":"BTC","tradeCents":"100000000"}`. It is an assessment-only
quote: it does not move funds, settle a trade, or change the ledger. The answer
has `quote: true`, `assessmentOnly: true`, and `settled: false`. The quote does
not require liquidity: `basis` is `"fee-only"` when the ledger is empty and
`"liquidity-and-fee"` after a placement. Every quote returns the existing
316.66 bps AUD trade-fee assessment (`status: "assessed-not-collected"`).

`POST /api/liquidity/settle-fee` takes the same `from`, `to` and `tradeCents`
and collects the assessed AUD trade fee as a persisted ledger settlement. It
requires an operator payment `reference` (also `paymentReference`). A missing or
blank reference returns 400 `bad_request` and collects no fee. Every settlement
has a reference, so a repeated reference for the same move returns the original
settlement with `duplicate: true` and does not collect again; reusing a
reference for a different move returns 409 `settlement_reference_conflict`.
Each settlement
records `settlementId`, `reference`, `settledAt`, the move details and the fee
split. The protected ledger and operator responses keep `reference`.
`GET /api/liquidity` exposes the latest 100 persisted records in
`feeSettlementHistory` without `reference`; settlement IDs, timestamps and fee
totals stay public. The ledger keeps a compact reference index for up to 10,000
older references, so trimmed payment references stay idempotent and the ledger
file and response stay bounded. References are never dropped from the index. If
the index is full, a new settlement returns 409
`settlement_reference_index_full` and collects no fee. Retries for known
references still return the original settlement. The response has
`settlement.settled: true`,
`settlement.assessmentOnly: false`, and `settlement.fee.status: "collected"`;
the fee is split into NIGHTOWL and Loveriver buckets and counted in
`summary.feesCollected` (`collectedCents`, `nightowlCents`, `loveriverCents`,
`settlements`). Settlement does not change reserve backing, placements or trade
liquidity units. A zero fee is rejected with 400 `bad_request`. This is an
internal AUD accounting settlement: external AUD payment and custody remain
outside the node.
The earlier `/api/liquidity/move` path is removed to avoid a settlement claim.

`GET /api/liquidity/aud-coin` gives a read-only XE.com Currency Data API
mid-market valuation of external AUD in USDC. With no amount it values the
current AUD reserve; `?aud=1.00` or `?audCents=100` values another amount. Set
`XE_API_KEY` for Bearer authentication, or set `XE_ACCOUNT_ID` with `XE_API_KEY`
for Basic authentication. `XE_API_URL` changes the endpoint. `inflationBps`
(default 0, maximum 100000) corrects the XE rate with
`rate * 10000 / (10000 + inflationBps)` using integer math. USDC is floored to
exact 6-decimal micro-units. The route stays quote-only: each quote returns
`quoteOnly: true` and `redemption.supported: false`. It does not support real
USDC redemption, and non-GET requests return 405 `method_not_allowed`. AUD stays
external, and this route does not issue AUD, redeem AUD, custody funds or send
USDC.

### Ordiscan catalog and internal wallet ledger

The local Ordiscan registry describes the Ordiscan coin, minerals and shards as
uncommon goods. Each entry has a rarity colour, internal trade value, liquidity
per shard particle and movement metadata for a visual preview. `GET
/api/ordiscan` and `GET /api/ordiscan/catalog` are public. `GET
/api/ordiscan/preview.svg` (also `/api/ordiscan/movement.svg`) is public and
returns an SVG image of the mineral and shard names, rarity colours, values and
movement metadata with a simple animated movement preview. `GET
/api/ordiscan` and the advisor context return the latest 100 wallet summaries;
totals cover every wallet. `GET /api/ordiscan/wallets` lists capped wallet
records, and `GET /api/ordiscan/wallets/:address` can look up any wallet.

Every registered wallet receives starter shard particles for each shard. The
counts are deterministic from the wallet address, and each shard uses its
rarity colour. `POST /api/ordiscan/place-shards` adds particles to a wallet and
increases its internal `liquidityUnits` and `tradeValueUnits` from the catalog.
`POST /api/ordiscan/place` places internal currency units with an integer or
integer string from 1 to 999999999999999999 into a wallet record. Wallets are
created on the first placement when they were not registered first.

The internal ledger is saved as `ordiscan-ledger.json` in the node data
directory with mode `0600`, and survives node restarts. Writes need
`CHAIN_OPERATOR_TOKEN` or the explicit `rpc.ordiscanEnabled` setting (also
`CHAIN_RPC_ORDISCAN=1`); without either, writes return 403 `ordiscan_disabled`.
This is internal accounting only: it does not sign or send transfers, create
fiat backing, merge consensus with Monero, or mirror external chains. The AI
advisor receives the Ordiscan summary as context.

### Ordiscan Ordinals RPC (read-only)

`/api/ordiscan/rpc` is a read-only front end for a Bitcoin Electrs JSON-RPC
gateway. The default endpoint is Tatum's public mainnet Electrs gateway at
`https://bitcoin-mainnet-electrs.gateway.tatum.io`; set `ORDISCAN_RPC_URL` to
use another endpoint. `GET /api/ordiscan/rpc` returns the endpoint and allowed
methods. `POST /api/ordiscan/rpc` takes
`{"method":"blockchain.headers.subscribe","params":[]}` and returns
`{ok:true, jsonrpc:"2.0", id, method, result}`. The same method returns the
current chain tip height and header through the client helper. Address, block,
transaction, scripthash, mempool and server read methods are allowed.
`blockchain.headers.subscribe` returns the current tip; `blockchain.headers.tip`
is not allowed because the live Tatum gateway returns method not found for it.
The write method `blockchain.transaction.broadcast` and address/scripthash
subscription methods are blocked. The public gateway allows about five requests per minute and needs no key
today; set `ORDISCAN_RPC_URL` for a higher limit or a local Electrs node. The
route is public because it is read-only; it does not change the local Ordiscan
ledger or this chain.

### AI advisor in the RPC

`chain/src/advisor.mjs` is the single plain-JS advisor module used by both the chain RPC
and the dashboard Worker. It reads `AI_API_KEY` (or `OPENAI_API_KEY`),
`AI_API_BASE` and `AI_MODEL`, and owns the shared system prompt and upstream
request. `POST /api/ai/advisor` takes
`{"question":"..."}` and sends the chain status, mempool size and liquidity
summary as context. It returns
`{ok:true, answer, model, snapshotTimes:{chainAt, liquidityAt}}` and never
returns or logs the key. Questions are limited to 1,000 characters.

`GET /api/ai/advisor` stays public. `POST /api/ai/advisor` uses the same gate as
placement: set `CHAIN_OPERATOR_TOKEN` and send `Authorization: Bearer <token>`
or `x-operator-token: <token>`. A missing or wrong token returns 401
`operator_auth_required`. If no token is set, the operator can explicitly allow
tokenless requests with `rpc.advisorEnabled` or `CHAIN_RPC_ADVISOR=1`; without
either setting the route returns 403 `advisor_disabled`. When a token is set, it
is always required. Denied requests make no upstream request. Allowed POST
requests are limited to 10 per minute per client address; a blocked request
returns 429 `rate_limited` before any upstream call. The node also keeps a
global daily budget of 200 allowed POST requests per UTC day, matching the
Worker. Set `AI_DAILY_BUDGET` to a positive whole number to change it. Over the
budget the route returns 429 `advisor_daily_budget` with the error "The AI
advisor has reached its daily budget. Try again tomorrow (UTC).", plus
`retryAfter`, `resetsAt`, and a `Retry-After` header before any upstream call.
The daily count is saved in `advisor-daily-budget.json` in the node data
directory, so a restart on the same UTC day keeps the count. A new UTC day
starts at zero. If the state cannot be saved, POST returns 500
`advisor_budget_store_failed` before any upstream call and keeps the count
unchanged. `GET /api/ai/advisor` stays public, is not rate-limited, and
reports `dailyBudget`. A missing key is reported by GET as `configured: false`;
with access, POST returns 503 with code `advisor_not_configured`.

### EVM JSON-RPC (wallets)

A separate port speaks the subset of EVM JSON-RPC that a wallet needs to add
the network, show balances, nonces, blocks, transactions and receipts, and send
a plain NIGHTOWL transfer. A send is accepted from the version-3 height
(`345,600`); the miner writes it into the next version-3 block, applies it to
state and splits its fee 20/80. The endpoint cannot sign, create an EVM key,
call a contract or run a filter. Keep it off or on loopback.

```bash
CHAIN_EVM_RPC_ENABLED=1 CHAIN_EVM_RPC_PORT=8546 node src/cli.ts node
```

| Wallet field | Value |
| --- | --- |
| Network name | Lover River Entangle |
| RPC URL | `http://127.0.0.1:8546` |
| Chain ID | `7712` (`evm.chainId`; pick an unused id before you publish it) |
| Symbol | NIGHTOWL |
| Decimals | 18 (wallet display; the chain stores 8) |
| Explorer | `http://127.0.0.1:8545/` |

Balances are the chain's 8-decimal units multiplied by 10^10, so a wallet
shows 1 NIGHTOWL as 10^18 wei. Values and fees convert exactly, so nothing
rounds. A `0x…` address and a chain `fl…` address carry the same 20-byte body
and convert both ways; a MetaMask account shows its own balance once its
address holds NIGHTOWL.

Available: `eth_chainId`, `net_version`, `web3_clientVersion`, `eth_blockNumber`,
`eth_getBalance`, `eth_getTransactionCount`, `eth_getBlockByNumber`,
`eth_getBlockByHash`, `eth_getTransactionByHash`, `eth_getTransactionReceipt`,
`eth_getBlockTransactionCountByNumber`, `eth_sendRawTransaction` (a plain
NIGHTOWL transfer), `eth_getCode`, `eth_getStorageAt`, `eth_getLogs` (empty),
`eth_gasPrice`, `eth_feeHistory`, `eth_estimateGas` (21000 for a plain
transfer), `eth_accounts` (empty), `net_peerCount`.

Refused with a clear error: sign and filter methods (`eth_sign`, `eth_signTransaction`,
`personal_*`, `eth_subscribe`), `eth_call` and `eth_getProof` (no contracts or
EVM trie), and historical `eth_getBalance`/`eth_getTransactionCount` at a
numeric block height. Batch requests and CORS are supported.

The numeric chain id is a wallet label and an EIP-155 value only. It never
enters a block header, so `loveriver-entangle-1` and the genesis hash do not
change. Do not change the numeric id after wallets have added the network.

The endpoint is unauthenticated. Publish it only through a TLS reverse proxy
that adds authentication or a rate limit.

### Mining status

`GET /api/mining` is a read-only snapshot of this node's local miner and chain.
It never starts, stops or runs mining, and it spends no CPU. A node without a
miner key answers normally with `miner.configured: false` and
`miner.address: null`:

```json
{
  "miner": { "configured": true, "running": true, "address": "fl…" },
  "chain": {
    "chainId": "loveriver-entangle",
    "height": 1234,
    "head": "…",
    "difficulty": 6,
    "timestamp": 1764547200000
  },
  "mempool": { "size": 2 },
  "asOf": "2026-12-03T00:00:00.000Z"
}
```

`miner.running` only says whether this process is mining continuously; a node
with `rpc.mineEnabled` can answer a one-off `POST /api/mine` while running is
false. `chain.height` and `chain.head` are the current tip, `chain.difficulty`
is that block's difficulty, and `mempool.size` is the pending transaction count.

Reach it the same way as the rest of the API: over loopback. The default bind
is `127.0.0.1:8545`, so from the node host run
`curl -fsS http://127.0.0.1:8545/api/mining`. From another machine, use an SSH
tunnel rather than exposing the unauthenticated API:

```bash
ssh -N -L 8545:127.0.0.1:8545 user@node-host
curl -fsS http://127.0.0.1:8545/api/mining
```

If a reverse proxy already publishes the explorer, expose this route only to
the monitoring client that needs it (for example with proxy authentication or
an IP allowlist). Do not bind `CHAIN_RPC_HOST=0.0.0.0` for this endpoint.

`POST /api/tx` takes the same JSON the wallet signs:

```json
{
  "version": 1, "from": "fl…", "to": "fl…",
  "amount": "150000000", "fee": "100000",
  "nonce": 3, "timestamp": 1764547200000,
  "publicKey": "…", "signature": "…"
}
```

## Bisq Markets (read-only)

[Bisq](https://bisq.network/) is a decentralized, non-custodial Bitcoin
exchange. Its trading daemon uses a local gRPC API and needs a running daemon
with an API password; this repository does not embed that daemon. The CLI
instead reads Bisq's public markets REST API for market metadata, tickers,
depth, open offers, completed trades, HLOC history and statistics:

```bash
export BISQ_MARKETS_URL=https://markets.bisq.network/api  # default
node src/cli.ts bisq markets
node src/cli.ts bisq currencies
node src/cli.ts bisq ticker btc_aud
node src/cli.ts bisq depth btc_aud
node src/cli.ts bisq offers btc_aud
node src/cli.ts bisq trades btc_aud --limit 20
node src/cli.ts bisq hloc btc_aud
node src/cli.ts bisq stats
node src/cli.ts bisq overview
node src/cli.ts bisq overview --currency usd --limit 10
```

Market identifiers are `base_quote` pairs such as `btc_aud`; `BTC_AUD` is
accepted and normalized. `--bisq-url` overrides the API root for one command.
`trades` accepts `--limit` from 1 to 1000.

`bisq overview` joins `/markets` and `/ticker` into one cross-currency snapshot.
`/markets` already carries the base and quote currency metadata, so the overview
makes no separate `/currencies` request. Each row carries that metadata,
last/bid/ask, high/low, both volumes and a `spreadBps` value. It defaults to
fiat-quoted BTC markets, sorts by quote volume, and accepts `--currency <code>`
to keep one quote currency. `--limit` defaults to 50 and is capped at 500.
Markets with only one side remain listed with `twoSided: false` and a null
spread; the join never invents the missing side.

This is market data only: it does not create or take offers, sign a trade, or
touch a wallet. Bisq tickers can legitimately have `null` buy/sell sides, so
this is not wired into the executable fiat quote desk as a two-sided venue.

## p2pool monitoring (read-only)

[p2pool](https://github.com/p2pool/p2pool) is a peer-to-peer Bitcoin mining
pool with its own share chain. This repository does not join that share chain,
submit shares or mine Bitcoin. The CLI reads the JSON monitoring endpoints of
a p2pool node's built-in web server, which normally binds
`http://127.0.0.1:9332`:

```bash
export P2POOL_URL=http://127.0.0.1:9332  # default
node src/cli.ts p2pool global-stats
node src/cli.ts p2pool local-stats
node src/cli.ts p2pool rate
node src/cli.ts p2pool users
node src/cli.ts p2pool peer-addresses
node src/cli.ts p2pool recent-blocks
node src/cli.ts p2pool fee
node src/cli.ts p2pool current-payouts
node src/cli.ts p2pool uptime
```

`--p2pool-url` overrides the web root for one command. The client only calls
p2pool's documented `/global_stats`, `/local_stats`, `/rate`, `/users`,
`/peer_addresses`, `/recent_blocks`, `/fee`, `/current_payouts` and `/uptime`
monitoring paths. It has no wallet, share-submission or Bitcoin RPC access.

## Blink wallet (read-only)

[Blink](https://github.com/GaloyMoney/blink) is a custodial Bitcoin and
Lightning wallet with a public GraphQL API. This repository does not create a
Blink account, create invoices, send payments, convert balances or modify
account data. The CLI sends only these queries against a running Blink API:

```bash
export BLINK_API_KEY=blink_...          # READ scope is enough
# export BLINK_API_URL=https://api.staging.blink.sv/graphql  # signet
node src/cli.ts blink account
node src/cli.ts blink transactions --limit 20
node src/cli.ts blink transactions --limit 20 --cursor <pageInfo.endCursor>
node src/cli.ts blink transactions --limit 20 --all
node src/cli.ts blink transactions --limit 20 --all --pages 5
node src/cli.ts blink auth
node src/cli.ts blink price USD
```

The production default is `https://api.blink.sv/graphql`; `BLINK_API_URL` or
`--blink-url` selects staging or a self-hosted endpoint. `account`,
`transactions` and `auth` need a READ-scoped API key in `BLINK_API_KEY`.
`price` is public and does not send the key.

The account query returns wallet IDs, currencies and balances. The transaction
query returns up to 100 signed settlement entries; pass its `pageInfo.endCursor`
back through `--cursor` to read the next page. `--all` follows that cursor until
`hasNextPage` is false and returns one merged `edges` array with the final
`pageInfo` and a `pages` count. Its safety cap defaults to 20 pages; `--pages n`
changes it up to 100, and reaching the cap with more pages left is an explicit
error rather than a silent truncation. A starting `--cursor` is honored.

Automatic paging retries a failed page up to twice (three attempts) on HTTP 429
or 5xx, so a transient rate limit does not abandon the whole history. It honors
`Retry-After` in either delta-seconds or HTTP-date form. A requested delay over
2 seconds is not waited out: the error is returned with its `retryAfterMs`.
Otherwise the client waits the requested delay, or 250 ms then 500 ms with no
header, and never sleeps longer than 2 seconds. A single `transactions` page,
`account`, `auth` and `price` are not retried, and neither are other 4xx
responses or GraphQL errors.

`auth` shows the scopes on the key. The client has no `mutation` operation at
all: it cannot send, receive, create an invoice, convert or change account
settings. Use a READ-only key so the credential cannot do those things either.

## Monero daemon (read-only)

[Monero](https://github.com/monero-project/monero) is a separate privacy-focused
network. This repository does not run monerod, use Monero wallets, sign or
submit transactions, or mine. The CLI reads a running daemon's public chain and
peer information:

```bash
export MONERO_RPC_URL=http://127.0.0.1:18081  # default
export MONERO_RPC_URL=http://127.0.0.1:18089  # restricted RPC, if enabled
node src/cli.ts monero info
node src/cli.ts monero height
node src/cli.ts monero header 3000000
node src/cli.ts monero block 3000000
node src/cli.ts monero block <block-hash>
node src/cli.ts monero fees
node src/cli.ts monero mempool
node src/cli.ts monero peers
```

`--monero-url` overrides the daemon root for one command; a URL ending in
`/json_rpc` is accepted. The client only calls `get_info`, `get_block_count`,
`get_block_header_by_height`, `get_block`, `get_fee_estimate`,
`/get_transaction_pool_stats` and `/get_peer_list`. It never calls the Monero
wallet RPC and cannot spend, transfer, mine or change daemon settings.

## Dogecoin (read-only)

[Dogecoin](https://dogecoin.com/) is a separate network. This client does not
run dogecoind, hold a key, sign or submit transactions, mine, or join the
Dogecoin peer network. It reads public chain and mempool data only, and it is
not connected to the NIGHTOWL or EVM fee burn.

The default endpoint is Tatum's public Dogecoin mainnet gateway. It needs no
key today and allows about five requests per minute; each command makes one or
two calls. Set `DOGECOIN_RPC_URL` or pass `--dogecoin-url` for your own node.

```bash
export DOGECOIN_RPC_URL=https://dogecoin-mainnet.gateway.tatum.io  # default
node src/cli.ts dogecoin info
node src/cli.ts dogecoin height
node src/cli.ts dogecoin block 6491918
node src/cli.ts dogecoin block <64-character block hash>
node src/cli.ts dogecoin mempool
```

| Command | RPC method |
| --- | --- |
| `info` | `getblockchaininfo` |
| `height` | `getblockcount` |
| `block <height>` | `getblockhash`, then `getblock` (verbosity 1) |
| `block <hash>` | `getblock` (verbosity 1) |
| `mempool` | `getmempoolinfo` |

`--dogecoin-url` overrides the root for one command. The client sends only the
methods in the table and never a wallet, send or mining call.

## Unified data hub (read-only)

`hub` joins the optional read-only sources into one normalized snapshot. Each
source is captured independently, so a missing p2pool node does not suppress
Bisq, Monero or Blink data:

```bash
node src/cli.ts hub
node src/cli.ts hub --limit 10 --blocks 6
```

The snapshot includes the joined Bisq market overview, p2pool global
statistics, Monero daemon info and the public Blink BTC price. Every source
reports `ok`, `data` and `latencyMs`, or an isolated error code and message.

This is a read-only aggregation. It does not place offers, submit shares, sign,
broadcast or mutate a wallet. The later dashboard can serve the same shape from
D1 or web9999 without duplicating the source clients.

`hub-server` exposes the same snapshot over HTTP without running a chain node:

```bash
node src/cli.ts hub-server --host 127.0.0.1 --port 8700
```

- `GET /api/hub` returns the full `HubSnapshot`.
- `GET /api/hub/health` returns only `asOf`, `ok`, `latencyMs` and any source
  error, without source payload data.
- `GET /api/hub/health/:source` returns one source's health from the cached
  snapshot; add `?fresh=1` to capture that source live.
- `GET /api/hub/sources/:source` returns one source result from the cached
  snapshot; add `?fresh=1` to capture that source live.

Cached responses include `x-hub-snapshot-age-ms` and
`x-hub-snapshot-stale`. If a refresh fails after the five-second cache expires,
the last successful snapshot is served for up to another 30 seconds with
`x-hub-snapshot-stale: true`; after that the request returns 500. The extra
window is configurable as `snapshotStaleMs` on the server options. After a failed
refresh, stale reads continue for a short cooldown (one second by default,
configurable as `snapshotRetryCooldownMs`) without retrying the upstream
capture for every request.

A full capture is abandoned after 20 seconds by default, so one hung source
cannot hold both `/api/hub` and `/api/hub/health` indefinitely. A timed-out
capture is never cached, even if it resolves later. The limit is configurable
as `snapshotTimeoutMs`.

Successful aggregations return 200 even when individual sources fail; the
per-source error stays in the payload. Responses use `Cache-Control: no-store`
and never expose request headers or credentials. Unknown sources return 404 and
non-GET requests return 405.

Successful full captures can also be persisted through a `HubStore` supplied as
`store` to `startHubServer`. The standalone `hub-server` command uses
`MemoryStore`; an embedded server can pass `D1Store` with its D1 binding or
`MySqlStore` with a MySQL client. Writes are limited to one every fifteen
minutes by default (`storeIntervalMs`), because the HTTP cache refreshes every
few seconds and a write per refresh would grow the projection tables for no
benefit. Set it to `0` to persist every capture. A failed store write is logged
and retried on the next capture; it never turns a readable snapshot into a 500.
The implementations, including the source-health and Bisq market projections,
are in `hub-store.ts`.

## Upgrading the chain (advisory)

`upgrade plan` evaluates a local manifest against a height. It reports releases
that are ready, pending or blocked by a missing prerequisite and never downloads
or applies code:

```bash
node src/cli.ts upgrade plan --manifest upgrade-manifest.json --height 120000
node src/cli.ts upgrade plan --manifest upgrade-manifest.json --activated fees-v1
node src/cli.ts upgrade plan --manifest upgrade-manifest.json --height 120000 --fusion
```

```json
{
  "version": 1,
  "releases": [
    {
      "id": "fees-v2",
      "title": "Fee policy v2",
      "version": "0.2.0",
      "activationHeight": 100000,
      "requires": [],
      "steps": ["review the diff", "restart one node", "verify the fee policy"],
      "rollback": ["restore the previous config"]
    }
  ]
}
```

Omitting `--height` reads the running node's current height. A deployment still
has to be reviewed and performed by an operator; this command does not turn the
node into a self-modifying system.

`--fusion` turns the same plan into a small declarative Fusion policy instead of
JSON. The policy is generated deterministically from the validated manifest, not
from model output, and the node never interprets or executes it. Use `--out` to
write the policy to a file. A checked-in example lives at
`fusion/examples/upgrade_policy.fusion`; the Fusion tests parse it without
running it, and the chain test checks that the planner reproduces it exactly.

### Upgrade boundary

`GET /api/upgrade` is the read-only status route for the new node. It returns
the running node `version`, the current `height`, and `upgrade` with the planner
name and version, `autoApply: false`, `boundary.automatic: []`,
`boundary.requiresApproval`, and the planner note. It does not read a manifest,
change the node, or enable automatic updates; write requests are not routed.

No release is applied automatically. `upgrade plan` is a one-shot command that
reads the manifest and prints or writes the requested plan; it never changes the
node. No shipped timer, systemd unit or cron job reads the manifest or invokes
it. `activationHeight` is a readiness gate only: reaching it moves a release
from pending to ready (or leaves it blocked by a prerequisite). It does not
deploy code, edit config, restart the node or activate the release. The plan
carries this boundary as `boundary.automatic: []` and `boundary.requiresApproval`.

| Action | Automatic? | Requires |
| --- | --- | --- |
| Generate JSON or a Fusion policy | No; only when the command is run | Operator runs `upgrade plan` |
| Reach a release's `activationHeight` | No | Operator review; the release stays ready or blocked |
| Deploy or restart chain code | No | Operator review and `deploy-remote.sh`, or a manual pull and restart |
| Change configuration or environment values | No | Operator edit and restart |
| Activate a release from the manifest | No | Operator action after review |
| Apply database schema migrations | No | Operator runs the database `make upgrade` |
| Apply a fee policy already in running code | At its compiled activation height | That code was deployed by an operator earlier; the policy itself is not configurable |

That last row is not an upgrade: it is a rule already present in the deployed
code. Nothing in the upgrade path changes automatically. Installing the code,
changing its configuration, and activating a manifest release all require a
human.

## Fiat quotes (AUD)

The node can quote a trade instead of only serving chain data. One request is
priced against every venue it has: LI.FI for an executable on-chain route,
Velora as an independent same-chain executable fallback, and a live AUD book
merged from the venues in `fiat.venues` for a fiat reference, including
BTC. LI.FI is the only cross-chain provider; if it is unavailable, a
cross-chain request returns no executable route rather than pretending the
same-chain fallback can bridge. The rules are fixed and visible in the answer:

- **Base AUD.** Every price is AUD per unit; no FX lookup is hidden in a quote.
- **Sell at the bid, buy at the ask.** The side you could actually trade.
- **Independent, configurable fiat venues.** The shipped list has CoinSpot,
  Kraken, BTC Markets and a targeted Independent Reserve AVAX fallback; add,
  remove or replace entries in `fiat.venues` without touching code. BTC Markets
  adds the wider AUD altcoin list, including AVAX, and Independent Reserve keeps
  AVAX quotable if BTC Markets is down or rate-limited.
  Each venue is cached and fetched independently with a short failure backoff,
  one feed failing still leaves the others quoting with a `warnings` entry (or
  the last still-fresh book while it is inside `fiat.maxAgeMs`), and
  `priceSources` names the venues that actually priced the requested pair (or
  the USDT/USDC bridge used for a USD valuation). A venue more than
  `fiat.maxSourceDeviationBps` (1000 = 10%) from the median of three or more
  fresh quotes is treated as a bad print, ignored for best bid/ask selection,
  and named in `warnings`; set it to 0 to disable the guard.
- **0.5% desk spread** (`fiat.spreadBps`, 50 bps), applied to the output and
  floored in the destination's smallest unit.
- **Best of the venues.** Every answer is returned, `best` is the highest
  output, and `bestExecutable` is the best of the routes that can actually be
  sent. In the fiat book a sale takes the highest bid and a purchase the lowest
  ask across all configured venues. Nothing is averaged, and a worse venue
  never wins.
- **Fresh and two-sided only.** A price older than `fiat.maxAgeMs` (120 s), or
  one missing a bid or ask, is ignored. A feed gets `fiat.fetchTimeoutMs`
  (4000 ms) to answer; a failed refresh is backed off for five seconds. If
  nothing can quote, the answer is `ok: false` with the reasons -- never a
  made-up price.
- **No token or chain metadata is bundled.** On-chain quotes take the token
  address and decimals from the provider's route; `fromDecimals`/`toDecimals`
  are optional, and when supplied they must match the route. Fiat quotes still
  require decimals for every non-AUD side because the local book converts units
  itself. `fiat.assetDecimals` is an optional operator-provided map for fiat
  symbols, not a built-in token list. Amounts must fit in `uint256`.
- **Values say where they came from.** `valueInBasis`/`valueOutBasis` are a
  configured venue's `name` for a listed coin (whichever supplied the winning
  side), `lifi-usd` for a token none lists (LI.FI's USD price converted at the
  best USDT/AUD or USDC/AUD in the fiat book), or `aud` for the fiat side.
  `feesIncluded` is true for an aggregator output (its fees are already
  deducted) and false for the fiat reference, which is gross of exchange
  trading fees. `fxBridge` is `usdt` or `usdc` when a `lifi-usd` valuation used
  that bridge.
- **Quotes expire.** Every quote carries `expiresAt`, derived from the oldest
  source price that produced it plus `fiat.maxAgeMs` (the answer timestamp is
  used for an aggregator route), and the top-level success repeats the best
  quote's expiry. Refresh before execution; `swap` refuses an expired quote.
  A price that is 119 seconds old on a 120-second rule therefore gets one
  second of life, not a fresh two minutes.
- **Routes are checked, not trusted.** An executable route must spend exactly
  the requested amount, match both chain ids and decimals, identify the same
  tokens, and send output to the requested recipient (the sender by default).
  Chain keys come only from `fiat.chainKeys` (or `CHAIN_FIAT_CHAIN_KEYS`
  JSON); use a numeric chain id when no alias is configured. An unknown key or
  a non-numeric route cannot be checked and is refused. A route with a missing
  recipient or a guaranteed minimum above its expected output is refused.
- **One answer, one contract.** Fiat-only requests use the fiat book; on-chain
  requests use the aggregator chain (LI.FI first, then Velora by default).
  LI.FI is the only cross-chain provider: Velora is same-chain only, so a LI.FI
  outage leaves a cross-chain request with no executable route.
  `fiat.aggregatorUrls` adds up to five additional LI.FI-compatible quote
  endpoints; `FallbackAggregator` tries LI.FI, its configured mirrors, then
  Velora, preferring a later provider that returns a sendable transaction over
  a non-executable reference. Embedders can pass arbitrary `Aggregator`
  implementations instead. A provider outage is a warning if a fiat reference
  still answers, and a no-quote otherwise.
- **Disconnects stop the work.** Both HTTP surfaces listen for a closed
  response, abort the request signal, and pass it through the quote service,
  aggregator and price feeds; a caller that goes away does not leave an
  unbounded background quote running.

`quote` runs the desk without starting a node:

```bash
# One BTC into AUD at the best bid across the configured venues.
node src/cli.ts quote --from BTC --to AUD --amount 100000000 --from-decimals 8

# USDC is quoted by whatever configured venue carries an AUD line for it.
node src/cli.ts quote --from USDC --to AUD --amount 10000000 --from-decimals 6

# AVAX is quoted from BTC Markets, with Independent Reserve as a fallback.
node src/cli.ts quote --from AVAX --to AUD --amount 1000000000000000000 --from-decimals 18

# 10 USDC on Polygon into ETH on Ethereum through LI.FI.
# The provider supplies both token decimals; no token addresses are needed.
node src/cli.ts quote --from USDC --to ETH \
  --from-chain 137 --to-chain 1 \
  --amount 10000000 --from-address 0xYourAddress
```

`quote-server` runs the same desk as a standalone HTTP service, with no chain
node:

```bash
node src/cli.ts quote-server --host 127.0.0.1 --port 8600
curl 'http://127.0.0.1:8600/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8'
curl 'http://127.0.0.1:8600/metrics'
```

### Fee wallets

The NIGHTOWL protocol surcharge is a fixed amount of NIGHTOWL. EVM desk fees are a
**basis-point share of the source amount**, rounded down to the source asset's
smallest unit. The compiled EVM rate is `10` bps (0.10%) for every asset; there
are no per-asset overrides. Every asset has its own fee wallet and is burned in
place; nothing is converted between assets first.

```json
"fees": {
  "enabled": false,
  "dir": "./fee-wallets",
  "wallets": { "nightowl": "<NIGHTOWL address>", "usdc": "0x..." },
  "burnAddresses": { "nightowl": "<burn address>" }
}
```

The policy values are compiled, not configurable. The NIGHTOWL protocol fee is
`0.66` NIGHTOWL at compiled activation height `0`; the EVM desk rate is `10` bps for
every asset with no per-asset overrides. `fees.activationHeight`, `fees.perAsset`
and `fees.evm` are rejected in the config file, and
`CHAIN_FEES_ACTIVATION_HEIGHT`, `CHAIN_FEES_PER_ASSET`,
`CHAIN_FEES_EVM_DEFAULT_BPS` and `CHAIN_FEES_EVM_ASSET_BPS` are rejected in the
environment. Changing a rate requires a reviewed code change and a release.

Before the NIGHTOWL fee fork (block `172_800`), when `fees.enabled` is true and a
block reaches the compiled activation height, the NIGHTOWL state transition deducts
`0.66` NIGHTOWL from the sender **on top of the transaction's own network fee**
and credits it to `fees.wallets.nightowl`. The miner still receives the transaction
fee and block reward; only the surcharge goes to the fee wallet. This changes the
state root, so every node on the chain must run the same compiled fee policy.

### The NIGHTOWL fee fork

> **The three fork numbers are final.** `NIGHTOWL_FORK_HEIGHT` (`172_800`),
> `NIGHTOWL_MINIMUM_FEE` (`0.66` NIGHTOWL) and `NIGHTOWL_MINER_BPS` / `NIGHTOWL_TREASURY_BPS`
> (`2_000` / `8_000`) are the approved policy, pinned by the tripwire test in
> `test/nightowl-fork.test.ts`. Each is a consensus value, so once a block at the fork
> is mined, changing one is another fork, not a release note.

`src/nightowl-fork.ts` schedules one consensus change. From block
`NIGHTOWL_FORK_HEIGHT` a header must carry version `2` and the hash of the
split fee policy; before it, a header must carry version `1`. Both versions are
rejected at the wrong height, so the boundary is one block wide.

- **The height** decides when version 2 begins, and with it the treasury
  requirement, because a version-2 header commits to the treasury. `172_800`
  with the configured genesis `2026-12-12T12:00:00Z` and a 15 s block target is
  about 30 days of continuous mining -- mid-January 2027 at the earliest, later
  whenever blocks run slow -- and long before the supply cap could matter.
- **The minimum fee** is the floor on a version-2 fee; a transaction under it is
  refused (`fee_below_minimum`) and a header cannot claim the policy without it.
  `0.66` NIGHTOWL is the same amount version-1 blocks add on top of the network fee,
  so the fork folds that surcharge into the fee instead of increasing it.
- **The split** divides every version-2 fee: 20% to the block's miner, 80% to the
  treasury (`2_000` and `8_000` basis points; the treasury share is floored and
  the remainder never leaves the fee). Both bps and the treasury address are
  inside the policy hash, so a header commits to the exact rates it was mined
  under.
- **The treasury is a precondition.** At and after the fork the chain needs
  `fees.wallets.nightowl`, because the header commits to its address; without it the
  node refuses blocks with `missing_fee_treasury` instead of falling back to the
  surcharge. Enabling that wallet is part of shipping the fork.

The fork is inert on every chain this repository builds in a test -- reaching it
would take a month of mining -- so `test/nightowl-fork.test.ts` builds the boundary by
hand: version-1 history up to one block before the fork, then the fork block and
the block before it, each checked for the right version, the right policy hash,
and rejection of the other version. `scripts/rehearse-fee-switch.ts` lowers only
`NIGHTOWL_FORK_HEIGHT` through `setNightowlForkHeightForTests` to rehearse the
whole switch in seconds.

For EVM quotes and swaps, the quote carries a `serviceFee` object (`asset`,
integer `amount`, `wallet`, and the `bps` rate) when that asset has a configured
#### Before block 172,800

Check these items before the chain reaches the fork. Only the burn address below
would change `chain/chain.config.json`, and only with approval.

- **Treasury wallet (already set).** `fees.wallets.nightowl` is
  `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo` in the shipped config. It must stay set:
  the fork refuses blocks without it (`missing_fee_treasury`) even when
  `fees.enabled` is false, and every version-2 header commits to its address.
- **Burn address (not set).** The shipped config has `fees.burnAddresses: {}`.
  Set `fees.burnAddresses.nightowl` to a valid NIGHTOWL address before the fork
  if the monthly burn must reduce total supply; this needs approval, an updated
  config SHA-256 in the installer, watchdog, CI and docs, and the same file on
  every node. A blank or whitespace value counts as unset: `burn-all` skips
  NIGHTOWL and keeps its key, and a direct `burn` fails with
  `missing_burn_address`. A blank `--burn-address=` falls back to config; an
  invalid NIGHTOWL address fails before any RPC call and keeps the key.
- **Fee key and timer.** The NIGHTOWL key must exist in `fees.dir`
  (`CHAIN_FEES_DIR/nightowl.json` on Linux,
  `C:\\ProgramData\\loveriver-entangle\\fee-wallets\\nightowl.json` on Windows)
  where the monthly burn runs, with a backup. On Linux the bootstrap installs
  `loveriver-entangle-fee-burn.timer`; on Windows pass `-FeeBurnTask` to the
  installer. `CHAIN_FEE_BURN_EVM_RPC` is needed only when EVM fee wallets exist.
- **Release and config agreement.** Upgrade every node to a release with the
  compiled fork before block 172,800. Nodes on an old release reject version-2
  blocks from the fork, and nodes with a different config or treasury disagree
  on the policy hash.
- **Rehearse.** From `chain/`: `node scripts/rehearse-fee-switch.ts` runs the
  real node and CLI on throwaway test chains with temporary directories. It
  checks the pre-fork surcharge and burn, the 20/80 split at the fork, the
  below-minimum refusal, the missing-treasury refusal and the post-fork burn,
  and it does not change `chain/chain.config.json`.

Before block 172,800 a NIGHTOWL burn reduces total supply because the burn
address is not credited. From block 172,800 a split block credits every
transfer, including the burn address: the monthly burn pays the `0.66` NIGHTOWL
minimum fee (20% miner, 80% treasury), moves the rest to the burn address rather
than destroying it, and still deletes the fee key after confirmation. Total
supply then changes only by block rewards. If supply must keep falling after the
fork, that needs a consensus change before the fork, not a config edit.

wallet. The amount is `floor(fromAmount * bps / 10000)` in the source asset's
smallest unit; a zero result means no fee rather than a rounded-up fee. The fee
is requested from the route provider as an atomic distribution from the source
amount, so it settles in the same transaction as the swap or not at all. There
is no separate fee transaction and no fee is sent before the swap. A
fee-enabled swap refuses a quote whose route does not confirm the exact amount
and rate; if the provider cannot include it, the quote is not executable. A
quote without a configured wallet has no `serviceFee`, so existing desks are
unchanged. The EVM rate is compiled at `10` bps; config and environment cannot
override it.

Create one wallet per asset and keep the key file private:

```bash
node src/cli.ts fee-wallet new --asset NIGHTOWL
node src/cli.ts fee-wallet new --asset USDC --token 0xYourToken
node src/cli.ts fee-wallet list
node src/cli.ts fee-wallet show --asset NIGHTOWL
node src/cli.ts fee-wallet set-token --asset USDC --token 0xYourToken
```

For an EVM wallet created before token metadata existed, `set-token` records
or replaces the contract in place; it validates the address and leaves the
private key and wallet address unchanged.

For an EVM wallet, `--token` records the ERC-20 contract in the key file;
`fee-wallet burn` and `fee-wallet burn-all` then use that contract without a
second flag. Omit it for a native EVM asset. Add the resulting addresses to
`fees.wallets` (lowercase asset keys) and to
the deployed node's config. Before block 172,800, set `fees.burnAddresses.nightowl` to the same
address you burn to: the state transition leaves that address uncredited, so
the burn removes the coins from total supply. From block 172,800 a split block
credits every transfer, including the burn address, so the burn moves coins
there instead (see **Before block 172,800** above). A blank or whitespace burn
address counts as unset. To burn a wallet's whole balance and delete its key:

```bash
node src/cli.ts fee-wallet burn --asset NIGHTOWL --rpc http://127.0.0.1:8545
node src/cli.ts fee-wallet burn --asset USDC --evm-rpc https://your-evm-rpc \
  --burn-address 0x000000000000000000000000000000000000dEaD
```

The key is deleted only after the burn confirms. `--keep-key` retains it.
`--token` overrides the recorded contract for a single `burn`; `burn-all`
prefers each wallet's record and uses `--token` only as a fallback for wallets
created without one.

The VPS bootstrap installs `loveriver-entangle-fee-burn.service` and
`loveriver-entangle-fee-burn.timer`. The timer runs `fee-wallet burn-all` on
the first of each month at 03:00 server local time, with `Persistent=true` so a
run missed during downtime happens after the server returns. It burns every
local fee wallet, continues past a failed asset, and exits non-zero if any row
failed so monitoring can alert.

```bash
systemctl list-timers loveriver-entangle-fee-burn.timer
systemctl start loveriver-entangle-fee-burn.service   # run now
journalctl -u loveriver-entangle-fee-burn.service -n 80 --no-pager
systemctl disable --now loveriver-entangle-fee-burn.timer  # pause it
```

The timer runs as `loveriver-entangle`, so create fee wallets in
`CHAIN_FEES_DIR` (the bootstrap sets it to
`/var/lib/loveriver-entangle/fee-wallets`) as that user, or make the key files
readable by it:

```bash
sudo -u loveriver-entangle env \
  CHAIN_FEES_DIR=/var/lib/loveriver-entangle/fee-wallets \
  node /opt/loveriver-entangle/chain/src/cli.ts fee-wallet new --asset NIGHTOWL
```

Set `CHAIN_FEE_BURN_EVM_RPC` in `/etc/loveriver-entangle.env` when EVM fee
wallets exist; NIGHTOWL-only installs can leave it blank.

NIGHTOWL and EVM wallets can be created and burned by this project. BTC and AUD
cannot: there is no Bitcoin transaction signer and no fiat custody here. Their
fee addresses can still be configured for disclosure, but burning them needs
the operator's own wallet. In `burn-all`, a missing or blank NIGHTOWL burn
address skips that asset, keeps its key and still exits zero; a direct `burn`
fails with `missing_burn_address` and keeps the key.

### Provider support contract

LI.FI is the primary provider. Velora (formerly ParaSwap) is a real second
provider with its own price and transaction-building API, not another LI.FI
endpoint. It is enabled by default at `https://api.velora.xyz`, needs no API
key, and is used for same-chain requests when LI.FI fails or returns an
indicative route. Velora's Market API is same-chain only, so a LI.FI outage
removes cross-chain executable quotes; the independent fallback preserves the
common same-chain case only.

Velora uses its own mixed-case native-asset sentinel,
`0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`. The adapter translates the
zero-address native token to that value in both directions and restores the
original sentinel in normalized quotes. When the output recipient differs from
the sender, the swap request uses `includeContractMethods` set to
`simpleSwap,multiSwap,megaSwap`, because the receiver needs a method that
carries a beneficiary.

That is the full guarantee: there is no second bridge provider. A cross-chain
request with LI.FI down returns `ok: false` with both provider failures, not an
indicative or fabricated executable route.

A provider is usable only after its response is normalized to
`AggregatorQuote`, because `QuoteService` checks every executable route before
returning it: exact input amount, both chain ids and token decimals, token
identity, recipient, and a guaranteed minimum that does not exceed the expected
output. A vendor response that cannot supply those fields cannot be
safety-checked, so the desk must not present it as executable.

Another aggregator is supported through the `Aggregator` interface: write an
adapter that translates its request and response into `AggregatorRequest` and
`AggregatorQuote`, preserve the route fields above, then pass it to
`createQuoteService` (or wrap it in `FallbackAggregator`). Do not point
`fiat.aggregatorUrls` at a non-LI.FI API; those URLs must return the LI.FI
quote shape. Set `fiat.veloraUrl` to `null` (or `CHAIN_FIAT_VELORA_URL=off`) to
disable the independent fallback.

The node's RPC serves the same request at `GET /api/fiat/quote?...` when
`fiat.enabled` is on (or `CHAIN_FIAT_ENABLED=1`). It is off by default, so a
node that does not quote makes no outbound calls. `CHAIN_FIAT_SPREAD_BPS`,
`CHAIN_FIAT_MAX_AGE_MS`, `CHAIN_FIAT_AGGREGATOR_URL` and `CHAIN_FIAT_VENUES`
(JSON) override the rest. `LIFI_API_KEY` raises LI.FI's rate limit but is not
required. `LIFI_INTEGRATOR` is required for fee-bearing LI.FI quotes:
distribution fees are only settled for a verified integrator with an active fee
agreement.

The public quote surfaces accept only the documented query keys, once each.
Unknown or duplicated parameters are a 400 before any pricing. Both endpoints
share the same admission rules: `fiat.rateLimitPerMinute` (60) per client,
`fiat.maxConcurrentQuotes` (8), `fiat.requestTimeoutMs` (10,000) and
`fiat.maxUrlLength` (8,192). A busy or rate-limited caller gets 429; a deadline
is 504; both responses are `no-store`, carry an `x-request-id`, and the quote
servers terminate connections before waiting for shutdown. The corresponding
environment variables are `CHAIN_FIAT_RATE_LIMIT`, `CHAIN_FIAT_MAX_CONCURRENT`,
`CHAIN_FIAT_REQUEST_TIMEOUT_MS` and `CHAIN_FIAT_MAX_URL_LENGTH`.

Additional quote settings: `fiat.fetchTimeoutMs` (4000),
`fiat.maxSourceDeviationBps` (1000), `fiat.assetDecimals` (optional fiat symbol
to decimals; empty by default), `fiat.aggregatorUrls` (an array of additional
LI.FI-shaped endpoints), `fiat.veloraUrl` (the independent fallback root, or
`null` to disable it), `fiat.veloraPartner` (optional Velora project label),
and `fiat.chainKeys` (operator aliases to numeric chain ids; empty by default).
Environment overrides are
`CHAIN_FIAT_FETCH_TIMEOUT_MS`, `CHAIN_FIAT_MAX_DEVIATION_BPS`,
`CHAIN_FIAT_ASSET_DECIMALS`, `CHAIN_FIAT_AGGREGATOR_URLS`,
`CHAIN_FIAT_VELORA_URL`, `CHAIN_FIAT_VELORA_PARTNER`, and
`CHAIN_FIAT_CHAIN_KEYS` (JSON).

### Quote metrics

Both quote surfaces keep process-lifetime counters and expose them as JSON:
the standalone server at `GET /metrics`, and a `fiat.enabled` node at
`GET /api/fiat/metrics`. The snapshot has `counts` (for example
`quote_request`, `quote_success`, `quote_failure`, `fiat_cache_hit`,
`fiat_cache_miss`, `fiat_feed_success`, `fiat_feed_failure`,
`fiat_feed_backoff`, `fiat_feed_stale`, `fiat_all_failed`, `fiat_outlier`,
`lifi_cache_hit`, `lifi_cache_miss`, `lifi_single_flight`, `lifi_success`,
`lifi_failure`, `velora_request`, `velora_success`, `velora_failure`,
`price_failure`, `aggregator_failure`, `http_quote_ok` and
`http_quote_failure`) and `timings` for HTTP quote latency (`http_quote_ms`: count,
total, average and max). Counters are event names only, never symbols, routes or
request ids, so cardinality stays bounded. They reset when the process restarts;
they are not a persistent metrics store.

### Venue configuration

`fiat.venues` is the source of truth. Each entry has a unique `name` (the label
reported in `priceSources` and warnings), a `kind`, and a public ticker `url`.
The shipped list is:

```json
"venues": [
  { "name": "coinspot", "kind": "coinspot", "url": "https://www.coinspot.com.au/pubapi/v2/latest" },
  { "name": "kraken", "kind": "kraken", "url": "https://api.kraken.com/0/public" },
  { "name": "btcmarkets", "kind": "btcmarkets", "url": "https://api.btcmarkets.net" },
  {
    "name": "independentreserve",
    "kind": "independentreserve",
    "url": "https://api.independentreserve.com",
    "symbols": ["avax"]
  }
]
```

If your config already has an explicit `venues` list, add the BTC Markets and
Independent Reserve entries there too; the default only fills a missing or
empty list. `symbols` is required for `independentreserve` and keeps that API
to one request per listed pair; extend it with other lower-case codes if you
want the same fallback for more coins.

Swap any entry for another URL with the same shape, or add a JSON ticker
that exposes a price map or array with `kind: "generic"` and a mapping:

```json
{
  "name": "my-venue",
  "kind": "generic",
  "url": "https://prices.example/aud.json",
  "mapping": {
    "prices": "data.prices",
    "bid": "buy",
    "ask": "sell",
    "last": "last",
    "quotePrefix": "AUD/",
    "quoteSuffix": "/AUD",
    "aliases": { "XBT": "BTC" }
  }
}
```

`prices` is a dot path to an object map or an array; omit it when the response
root is the map (`"prices": ""` is the same). For an object map the key is the
code; for an array, `mapping.code` names the code field (default `code`). `bid`,
`ask` and `last` default to fields of those names, and `last` falls back to the
bid/ask midpoint. `quotePrefix` and `quoteSuffix` strip a quote side such as
`AUD/` from `AUD/BTC` or `/AUD` from `BTC/AUD`, and `aliases` renames raw
symbols (`XBT` to `BTC`) before the book lookup. Only two-sided entries with a
positive, ordered bid/ask are loaded; a missing side is never filled from the
last trade.

The generic adapter reads one unauthenticated `GET` returning a single JSON
document; a venue that needs an API key, a POST body or per-symbol requests still
needs a named adapter. Venue names must be unique, lowercase labels. `aud`,
`fiat` and `lifi-usd` are reserved because they already name a side or a
valuation basis in the answer.

Use `CHAIN_FIAT_VENUES` to set the list from the environment as JSON. The shipped
`chain.config.json` lists its venues directly. The legacy
`fiat.pricesUrl`/`fiat.krakenUrl` (and `CHAIN_FIAT_PRICES_URL`/`CHAIN_FIAT_KRAKEN_URL`)
remain as fallbacks for older configs when `venues` is empty, and BTC Markets
and Independent Reserve are still added as the third and fourth default venues;
when a venue list is present those fields are not read. The URL env vars also update the first matching
CoinSpot/Kraken adapter when a list is present. An empty list falls back to the
default venue list. `fiat.enabled` only gates the node's `/api/fiat/quote`
endpoint; the standalone `quote` and `quote-server` commands still run when it is
false.

Amounts are integer strings in the source asset's smallest unit: 100,000,000
sats for 1 BTC, 10,000,000 for 10 USDC. A fiat quote (BTC/AUD, AUD/BTC, ...)
needs no chain or address and returns `executable: false`: it is an indicative
AUD reference from one or more configured venues, not an on-chain route. Its
`venues` field says which ones priced its two legs. Omitting a chain treats that
side as a fiat-book symbol, so a symbol-only ERC-20 pair uses the same bid/ask,
spread, freshness and AUD valuation rules as BTC. For an on-chain quote, pass
both chains (numeric ids, or aliases configured in `fiat.chainKeys`), the token
addresses or tickers the provider knows, and a sender address. Decimals are
optional on-chain because the provider returns them; they are required for a
fiat quote. Unknown chain keys fail closed because the route cannot be checked
against them. Asset identity is chain plus the lowercase token address when an
address is supplied; fiat and ticker references use chain plus symbol. An address is
never matched to a ticker by symbol alone. The zero address is the explicit
native sentinel: all zero-address references on one chain are the same native
asset, while a ticker-only native is a separate representation and is not
guessed to be native.

Coverage and limits:

- LI.FI reaches its supported EVM chains (64 at the time of writing); a chain
  it does not support, or a token with no route, returns no quote.
- Fiat coverage is the union of the configured venues' AUD pairs. BTC Markets
  supplies AVAX/AUD and other altcoin AUD lines, and the default Independent
  Reserve entry repeats AVAX as a fallback. A pair none lists honestly returns
  no quote rather than an invented one.
- Native Bitcoin is not an EVM asset, so BTC is quoted from the configured AUD
  book, not swapped on-chain here. Moving BTC into an EVM token needs a
  Bitcoin-capable bridge, which this desk does not pretend to be.
- Best-of-venues means best of the answers available now, not a promise that a
  token always has one. A quote is never invented to fill a gap.
- The public endpoints bound request rate, concurrency, total wait and URL
  size. These are local protections, not a substitute for a reverse proxy or
  an account system in front of a busy deployment.
- The `swap` command executes EVM routes with a local key. A fiat reference
  still needs an account on each venue named in `venues` and is gross of their
  trading fees; native Bitcoin is still a quote, not a fill.

## Executing a swap

`swap` takes the same quote flags plus an EVM JSON-RPC endpoint and a key file.
It fetches a fresh quote, checks the best executable route, signs it, and stops
there. `--broadcast` is the only way it sends anything.

```bash
# Sign only; prints the raw transaction and hash.
node src/cli.ts swap --from USDC --to ETH \
  --from-chain 137 --to-chain 1 --from-decimals 6 --to-decimals 18 \
  --amount 10000000 --slippage 0.005 \
  --evm-rpc https://polygon-rpc.example \
  --evm-key ./keys/evm.json

# The same, sent and confirmed.
node src/cli.ts swap --from USDC --to ETH \
  --from-chain 137 --to-chain 1 --from-decimals 6 --to-decimals 18 \
  --amount 10000000 --slippage 0.005 \
  --evm-rpc https://polygon-rpc.example \
  --evm-key ./keys/evm.json --broadcast
```

`--evm-key` points at a file containing a 32-byte hex key, or JSON with a
`privateKey` field. The key is never accepted as a command-line argument; a
key-shaped value is refused and redacted from errors. The file must be
owner-only (`chmod 600`); group- or world-readable files are refused.
`--from-address` defaults to the key's address. `--wait`
(seconds, default 120) and `--poll` (ms, default 1500) control receipt waiting;
`--no-approve` refuses an ERC-20 approval instead of preparing one. The result
includes a `quote` summary (source, venue, symbols, recipient, amount in/out/min
and AUD valuations), so the signed transaction can be checked against its terms.

Before signing, the executor requires an executable route and checks the source
and destination chain ids, sender, recipient, input amount, both tokens, native
value, quote age (120 s), token balance and allowance. Both chain ids must be
numeric. The recipient must match `--to-address` or the key's address; the
router calldata itself cannot be generically verified. It verifies the hash the
RPC reports and the receipt against the locally signed transaction. Nonce, gas
and fees come from the RPC (EIP-1559 with a legacy fallback); the gas limit
includes a 20% buffer. An ERC-20 input is approved for
the exact amount first, with a reset-to-zero step for tokens that require it.
With `--broadcast`, the approval is confirmed before the swap is sent. A
reverted transaction is an error that includes its hash; an unconfirmed one is
returned as pending. A service fee is only accepted when the route confirms it
is included atomically; it is never sent as a separate pre-paid transaction.
Fee-bearing LI.FI quotes need `LIFI_INTEGRATOR` set to the desk's verified
integrator id, or the quote fails closed before the provider call.

This is a real transaction: you pay gas and the route can revert. Start with a
small amount, use a dedicated key, and verify the router and recipient. It only
executes EVM routes; fiat references and native Bitcoin remain quotes, not
fills.

## Running on a VPS

### Script (Debian 12, Ubuntu 22.04/24.04)

```bash
sudo REPO_URL=https://github.com/emeraldjewels4-rgb/fiatlord.git \
     BRANCH=main \
     PEERS=<known-peer-ip>:20100 \
     bash chain/deploy/bootstrap-vps.sh
```

It installs Node 24 and the chain's runtime dependencies, creates the
`loveriver-entangle` service user, clones the repo to
`/opt/loveriver-entangle`, generates a wallet in `/etc/loveriver-entangle/miner.json`,
creates the fee-wallet directory, writes `/etc/loveriver-entangle.env`,
installs and starts the node unit and the monthly fee-burn timer, opens
20100/tcp, and prints the node's address. Re-running it updates the code and
keeps the wallet, fee-wallet keys and chain data.

The API stays on loopback. To publish the explorer, put nginx or Caddy in front
of `127.0.0.1:8545`; never expose the unauthenticated API directly, especially
not with `CHAIN_RPC_MINE=1`.

### Deploying changes from your workstation

The bootstrap can be driven from your machine over SSH, so an update does not
need a login to the VPS:

```bash
./chain/deploy/deploy-remote.sh root@203.0.113.10
```

Run it from a clean checkout. It pushes the current branch to `origin`, checks
that the remote branch points at that exact commit, then streams the
`deploy/bootstrap-vps.sh` from that commit over SSH in update-only mode. The
server fetches the commit, reinstalls the node and fee-burn systemd units,
restarts the node, enables the monthly timer and waits for `/health`. The
wallet, existing fee-wallet keys, existing env values, chain data, service user
and firewall are left alone, so custom peers and ports survive a deploy. If an
older install has no `CHAIN_FEES_DIR` and still stores keys in
`/opt/loveriver-entangle/chain/fee-wallets`, the update moves that directory to
`/var/lib/loveriver-entangle/fee-wallets` and records it before enabling the
timer. If the unit install,
restart or health check fails, the bootstrap restores the previous commit and
units, restarts, and health-checks that instead. The first install still uses
the bootstrap command above.

Use `--branch NAME` to deploy another branch, `--identity FILE` and `--port` for
SSH, and `--no-sudo` when the SSH login is root. `--no-push` requires the branch
to already be on `origin`; `--dry-run` prints the remote command without
connecting. The script uses your ssh-agent/SSH config and normal Git
credentials; it stores no credentials in the repository. It refuses tracked
working-tree changes because those are not part of the commit being deployed.
The remote bootstrap runs non-interactively, so use root SSH or passwordless
`sudo`. The server's `origin` must contain the branch being pushed. This wrapper
assumes the standard install paths from the bootstrap above; a host installed
with custom `INSTALL_DIR`, `ENV_FILE` or `NODE_USER` should be updated manually
with the bootstrap's matching environment variables.

The install is deliberately split by ownership: the code in
`/opt/loveriver-entangle` is read-only to the service, `/etc/loveriver-entangle` is
`root:loveriver-entangle 0750` with the wallet at `0640` (the service can read its key but
not rewrite it), and only `/var/lib/loveriver-entangle` is writable. Fee-wallet
keys live in `/var/lib/loveriver-entangle/fee-wallets`, owned by the service so
the monthly timer can read them and delete each key after a confirmed burn. The
units enforce the same split with `ProtectSystem=strict` and `ReadWritePaths`.
If you change `CHAIN_DATA_DIR`, or place `CHAIN_FEES_DIR` outside it, change
both units' `ReadWritePaths` to match or the node and burn timer will fail to
access their files.

### Windows Server (scheduled task)

No Docker or WSL: an elevated PowerShell installs Node.js 24, downloads the
branch, creates the miner wallet, and runs the node as an at-startup scheduled
task. The API stays on loopback.

```powershell
$script = "$env:TEMP\nightowl-install.ps1"
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/main/chain/deploy/windows/install-service.ps1" -OutFile $script -UseBasicParsing
powershell -ExecutionPolicy Bypass -File $script -OpenFirewall
```

Options, logs, updates and uninstall steps:
[`deploy/windows/README.md`](deploy/windows/README.md).

### Docker

```bash
cd chain
mkdir -p deploy/keys
docker build -t loveriver-entangle:local .
docker run --rm -v "$PWD/deploy/keys:/keys" loveriver-entangle:local \
  wallet new --out /keys/node1.json
docker compose -f deploy/docker-compose.yml up -d
```

That brings up three nodes on one network: `node1` mines, `node2` and `node3`
validate and relay. The explorer is on ports 8545, 8546 and 8547.

The image is based on Debian 12 slim (`node:24-bookworm-slim`).

The key is bind-mounted read-only into the container, which runs as the image's
`loveriver-entangle` user, so the file has to be readable by that uid. Generating it with
the `docker run` command above does that; a key written by a host `node`
process is usually owned by your login and will fail with `wallet_unreadable`.
In that case read the uid and gid with `docker run --rm loveriver-entangle:local id`
and chown the key to them, for example `sudo chown 999:999 deploy/keys/node1.json`.
The ids depend on the image build, so use the printed values.

### Manual systemd install

```bash
sudo useradd --system --create-home loveriver-entangle
sudo git clone --depth 1 https://github.com/emeraldjewels4-rgb/fiatlord.git /opt/loveriver-entangle
sudo mkdir -p /var/lib/loveriver-entangle /etc/loveriver-entangle
sudo install -d -o loveriver-entangle -g loveriver-entangle -m 700 /var/lib/loveriver-entangle/fee-wallets
sudo node /opt/loveriver-entangle/chain/src/cli.ts wallet new --out /etc/loveriver-entangle/miner.json
sudo install -m 0644 /opt/loveriver-entangle/chain/deploy/loveriver-entangle.service /etc/systemd/system/
sudo install -m 0644 /opt/loveriver-entangle/chain/deploy/loveriver-entangle-fee-burn.service /etc/systemd/system/
sudo install -m 0644 /opt/loveriver-entangle/chain/deploy/loveriver-entangle-fee-burn.timer /etc/systemd/system/
sudo cp /opt/loveriver-entangle/chain/deploy/loveriver-entangle.env.example /etc/loveriver-entangle.env
sudo systemctl daemon-reload
sudo systemctl enable --now loveriver-entangle
sudo systemctl enable --now loveriver-entangle-fee-burn.timer
```

## Operating a node

```bash
systemctl status loveriver-entangle
journalctl -u loveriver-entangle -f
curl -s http://127.0.0.1:8545/api/status | jq
```

- **Backups.** Copy `/var/lib/loveriver-entangle` while stopped, or at least copy
  `blocks.jsonl`; the chain can always be re-synced from peers, so the wallet
  file matters most. Keep a copy of `/etc/loveriver-entangle/miner.json` off the
  server.
- **Upgrades.** From your workstation, run
  `chain/deploy/deploy-remote.sh user@host` (see above). Alternatively,
  `git -C /opt/loveriver-entangle pull && systemctl restart loveriver-entangle`.
  Data files are plain JSON and survive restarts; the node replays every block
  through the state machine on start.
- **Peers.** Add `CHAIN_P2P_PEERS=host:port,host:port` and restart. Inbound
  nodes connect on their own; no discovery protocol is implemented. To refuse a
  peer, list its node id or IP in `CHAIN_P2P_DENY` (or `p2p.deny` in the
  config): denied addresses are never dialled and denied node ids are dropped
  during the handshake. Node ids are self-claimed, so an IP entry is the
  stronger ban.
- **Monitoring.** `/health` for liveness, `/api/status` for height and peers.
  Alert when height stops advancing or `peers` is 0.
- **Logs.** One line per event on stderr; raise detail with
  `CHAIN_LOG_LEVEL=debug`.

## Limits worth knowing

- The whole chain is held in memory and replayed at startup; this is fine for a
  young chain and will need snapshots before it grows large.
- Mining is single-threaded JavaScript. One CPU per node is the practical shape.
- There is no peer discovery, no light client and no encrypted transport; run
  peers on a private network or tunnel them if that matters to you.
- Most API reads are public. `POST /api/mine`, `POST /api/liquidity/place`,
  `POST /api/liquidity/settle-fee`, and `POST /api/ai/advisor` have operator or
  rate-limit guards, but the API is meant to sit behind a reverse proxy, and
  only the transaction endpoint needs to be public.
- Reorgs replay state from the fork point, so a deep reorg is slow by design.

## Development

```bash
cd chain
npm install
npm run typecheck
npm test
bash deploy/smoke-test.sh     # real node, real blocks, real transfer
```

The smoke test starts a node on temporary ports, mines blocks, sends a transfer
with the wallet CLI and checks the recipient's balance, then stops the node.

The test suite runs real sockets and a real HTTP server on ephemeral ports:
consensus and state, mempool ordering, two-node sync and relay, reorgs, and the
API. CI runs the same commands plus a Docker build on every change under
`chain/`.

## AUD application fee assessment

Quotes disclose `audTradeFee` separately from existing route/network fees and
spread. The rate is 2.50% plus 0.6666%, 316.66 basis points (3.1666%), of
input market value in AUD for every asset, including BTC. Each asset keeps its
own observed price. A Bitcoin reference does not assign Bitcoin's price to NIGHTOWL.
Market value is floored to integer AUD cents; the fee is then floored to cents.
Half goes to NIGHTOWL and half to the Loveriver allocation, with any odd cent
assigned to Loveriver. Missing or unsafe AUD valuation returns a null assessment, never a
fabricated price. The integer fee calculator has no trade-size cap.

Quotes return `assessed-not-collected` amounts and executable route amounts are
unchanged; no wallet transfers are constructed. `POST /api/liquidity/settle-fee`
requires a payment reference, records the fee as collected in the persisted AUD
ledger, split into NIGHTOWL and Loveriver buckets, and returns
`fee.status: "collected"`. The node does not
custody or transfer external AUD; external payment remains an operator action.
AUD allocations are not BTC transfers. Protocol fees remain governed by the
existing chain policy. Invalid spreads are rejected explicitly instead of
silently clamped. Balance, fresh-price, slippage and public request-budget
checks remain enforced.
