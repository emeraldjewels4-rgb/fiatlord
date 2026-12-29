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
- `bitcoin.ts` — `BitcoinClient`, `createBitcoinClient` (read-only Bitcoin JSON-RPC, CLI only)
- `electrs.ts` — `ElectrumClient`, `createElectrumClient` (read-only Bitcoin Electrum protocol over the Electrs gateway; module only)
- `data-hub.ts` — `DataHub`, `createDataHub` (isolated read-only snapshot across Bisq, p2pool, Monero and Blink; CLI only)
- `hub-server.ts` — `startHubServer` (read-only HTTP adapter for the unified snapshot)
- `btc-desk.ts` — `BtcDesk`, `MockBtcWatcher`, `readOperatorSecret`, `signPayoutAuthorization` (NIGHTOWL BTC desk prototype)
- `bitcoin-watch-only.ts` — `WatchOnlyAddressGenerator`, `createWatchOnlyAddressProvider` (fresh native SegWit addresses from a watch-only xpub or zpub)
- `bitcoin-watch-only-smoke.ts` — `checkWatchOnlyAddress`, `createWatchOnlySmokeClient` (read-only xpub address and scripthash smoke check)
- `bitcoin-payment-watcher.ts` — `BitcoinPaymentWatcher`, `createBitcoinPaymentWatcher` (read-only Electrum payment watcher)
- `btc-desk-server.ts` — `startBtcDeskServer` (loopback HTTP routes for quote, order status and operator HMAC payout)
- `hub-store.ts` — optional Memory, D1 and MySQL projections of successful hub captures
- `upgrade-planner.ts` — `parseUpgradeManifest`, `planUpgrades`, `renderFusionPolicy`, `UPGRADE_BOUNDARY` (height-gated schedule and empty automatic-update boundary; never applies)
- `swap.ts` — `executeSwap`, `readEvmKeyFile` (EVM signing and broadcast; loaded only by `swap`)
- `abort.ts` — `raceWithSignal` (one waiter's cancellation does not cancel a shared fetch)
- `fiat.ts` — `FiatPrice`, `FiatPriceBook`, `quoteFiatSwap`, freshness/bid/ask, outlier and spread helpers
- `prices.ts` — `fiatPriceSource`, per-venue sources and `mergePriceBooks`
- `generic-venue.ts` — `fetchGenericPrices` (config-mapped JSON AUD ticker)
- `btcmarkets.ts` — `fetchBtcMarketsPrices` (BTC Markets AUD market list and bulk tickers)
- `independentreserve.ts` — `fetchIndependentReservePrices` (targeted Independent Reserve AUD summaries)
- `lifi.ts` — `LifiClient`, aggregator request/quote types, single-flight and short quote cache
- `velora.ts` — `VeloraClient` (formerly ParaSwap Market API), independent same-chain route provider
- `quickswap.ts` — `QuickSwapClient`, same-chain QuickSwap V2 quotes from on-chain reserves on Polygon and Base
- `aggregators.ts` — `FanoutAggregator` that queries every configured route provider in parallel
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

## Consensus rules

- **Genesis.** Block 0 is derived from `chain.config.json`: chain id, timestamp
  (ISO-8601 or epoch milliseconds), difficulty, reward schedule and allocations.
  Every node must share it byte for byte; a node refuses to start against a data
  directory from another genesis.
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

Read endpoints are public and `no-store`. Writes are a signed transaction and,
when the operator allows it, one mining round.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/` | Explorer page |
| GET | `/health` | Liveness probe |
| GET | `/api/status` | Height, tip, difficulty, supply, peers, mempool |
| GET | `/api/blocks?limit=20&from=N` | Recent blocks, or ascending from a height |
| GET | `/api/block/:heightOrHash` | One block with its transactions |
| GET | `/api/tx/:hash` | A confirmed or pending transaction |
| GET | `/api/transactions?limit=20` | Latest transactions |
| GET | `/api/search?q=...` | Find a height, block/tx hash or address (`fl…`/`0x…`) |
| GET | `/api/address/:address/transactions?limit=20&before=<ms>` | Indexed transaction history for an address |
| GET | `/api/account/:address` | Balance and nonce |
| GET | `/api/accounts?limit=50` | Richest accounts |
| GET | `/api/fiat/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8` | AUD/on-chain quote (requires `fiat.enabled`, on in the shipped config) |
| GET | `/api/fiat/metrics` | quote/cache/feed counters (requires `fiat.enabled`, on in the shipped config) |
| GET | `/api/mempool` | Pending transactions |
| GET | `/api/mining` | Local miner state, chain head, mempool size and difficulty |
| GET | `/api/peers` | Connected peers |
| GET | `/api/liquidity/wallets` | Public trade-liquidity wallet list (no keys) |
| POST | `/api/tx` | Submit a signed transaction |
| POST | `/api/mine` | Mine one block (requires `rpc.mineEnabled`) |

The list endpoints clamp nothing: `limit` accepts any positive integer and
returns as many rows as exist.

### Trade-liquidity wallet list

`GET /api/liquidity/wallets` reads `keys/generated/drughub-9999/liquidity-wallets.json`
by default. That path is ignored by git, so a fresh clone has no list. Make the
file from the tracked sample:

```bash
mkdir -p keys/generated/drughub-9999
cp config/liquidity-wallets.sample.json keys/generated/drughub-9999/liquidity-wallets.json
```

Edit the copy with your own public addresses. Keep `publicAddressesOnly` set to
`true` and do not add private keys. To use another path, set
`CHAIN_LIQUIDITY_WALLETS_PATH`. The loader copies only the public fields, so an
extra field in the file is never returned. If the file is missing, the route
answers HTTP 404 with code `liquidity_wallets_unavailable` and names the path.

The Polygon QuickSwap launch script can add liquidity from these wallets with
`--liquidity-wallet-dir`; see [`contracts/README.md`](../contracts/README.md).

### Fund the native liquidity addresses

`scripts/fund-liquidity-wallets.mjs` sends 999,999,999 NIGHTOWL from each of
the five genesis wallets (`wallet-00001.json` through `wallet-00005.json`) to
one of the five `nightowlAddress` entries in the liquidity wallet list. Each
source pays its own network fee, so it must hold the amount plus fees. The
public explorer API is read-only; point `--node` at a writable node API for a
broadcast, and use the public API only with `--verify`.

Dry run is the default. It checks the files and prints the plan without
contacting a node or writing a record:

```bash
node scripts/fund-liquidity-wallets.mjs
```

Check the five live balances without sending anything (works against the
public read-only explorer):

```bash
node scripts/fund-liquidity-wallets.mjs --verify \
  --node https://loveriver.93-127-143-110.sslip.io/explorer
```

Broadcast through a writable node. This needs `CONFIRM_FUNDING=1` in the
environment and a **new** `--record` path. Keep secrets out of shell history
and files; the record contains public addresses, hashes and balances only.

```bash
CONFIRM_FUNDING=1 node scripts/fund-liquidity-wallets.mjs \
  --broadcast --record /tmp/nightowl-liquidity-funding.json \
  --node http://127.0.0.1:8545
```

The script refuses to broadcast when the node chain id differs from the
config, when any target already has a nonzero NIGHTOWL balance, when a source
cannot cover the amount plus fees, when a source wallet is not a genesis
allocation or is readable by group/others, when the record already exists, or
when the node rejects writes (such as the public explorer's HTML 404). It signs
one transfer per source wallet, waits for confirmation (default 120 seconds),
then checks every target balance and source debit before it reports success.

### EVM JSON-RPC (wallets)

A separate port speaks the subset of EVM JSON-RPC that a wallet needs to add
the network, show balances, nonces, blocks, transactions and receipts, and send
a plain NIGHTOWL transfer. A send is accepted from the version-3 height
(`345,600`); the miner writes it into the next version-3 block, applies it to
state and sends its fee in full to the NIGHTOWL fee wallet. The miner gets the
block reward only. The endpoint cannot sign, create an EVM key, call a
contract or run a filter. Keep it off or on loopback.

```bash
CHAIN_EVM_RPC_ENABLED=1 CHAIN_EVM_RPC_PORT=8546 node src/cli.ts node
```

| Wallet field | Value |
| --- | --- |
| Network name | Lover River Entangle |
| RPC URL | `http://127.0.0.1:8546` (or `https://<host>/evm-rpc` behind an HTTPS nginx proxy; MetaMask rejects HTTP RPC URLs) |
| Chain ID | `7712` (`evm.chainId`; pick an unused id before you publish it) |
| Symbol | `NIGHT` (wallets accept 1-6 characters; the chain currency is NIGHTOWL) |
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

The endpoint is unauthenticated and has per-IP rate limits: reads default to
300 requests/minute (`CHAIN_EVM_RPC_RATE_LIMIT`) and `eth_sendRawTransaction`
to 20/minute (`CHAIN_EVM_RPC_SEND_RATE_LIMIT`). A limited call gets HTTP 429,
`Retry-After` and JSON-RPC error `-32005`. Behind nginx the limiter keys on the
last `X-Forwarded-For` entry, which nginx appends, so clients do not share one
loopback bucket. The proxy is trusted when it connects from loopback or from an
address in `CHAIN_TRUSTED_PROXIES` (comma-separated; use the Docker bridge
gateway such as `172.18.0.1` when nginx reaches a container through a published
port). Publish it through a reverse proxy such as nginx at
`/evm-rpc -> http://127.0.0.1:8546` (see [`deploy/MULTI-NODE.md`](deploy/MULTI-NODE.md)).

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

## Bitcoin (read-only)

[Bitcoin](https://bitcoin.org/) is a separate network. This client does not run
bitcoind, hold a key, sign or submit transactions, mine, or join the Bitcoin
peer network. It reads public chain and mempool data only, and it is not
connected to NIGHTOWL or the EVM fee burn.

The default endpoint is Tatum's Bitcoin mainnet gateway. If the gateway asks
for a key, set `BITCOIN_RPC_API_KEY`; the client sends it as `x-api-key`. Set
`BITCOIN_RPC_URL` or pass `--bitcoin-url` for your own node or another network.

| Network | JSON-RPC root |
| --- | --- |
| Mainnet (default) | `https://bitcoin-mainnet.gateway.tatum.io` |
| Testnet | `https://bitcoin-testnet.gateway.tatum.io` |
| Testnet4 | `https://bitcoin-testnet4.gateway.tatum.io` |
| Signet | `https://bitcoin-signet.gateway.tatum.io` |

```bash
export BITCOIN_RPC_API_KEY=...  # only if the gateway asks for a key
node src/cli.ts bitcoin info
node src/cli.ts bitcoin height
node src/cli.ts bitcoin block 870000
node src/cli.ts bitcoin block <64-character block hash>
node src/cli.ts bitcoin mempool

# Testnet, testnet4 or signet: set the URL from the table.
export BITCOIN_RPC_URL=https://bitcoin-testnet.gateway.tatum.io
node src/cli.ts bitcoin height
```

| Command | RPC method |
| --- | --- |
| `info` | `getblockchaininfo` |
| `height` | `getblockcount` |
| `block <height>` | `getblockhash`, then `getblock` (verbosity 1) |
| `block <hash>` | `getblock` (verbosity 1) |
| `mempool` | `getmempoolinfo` |

`--bitcoin-url` overrides the root for one command. The client sends only the
methods in the table. It uses the Bitcoin JSON-RPC root; the REST and Electrs
endpoints do not answer these methods.

The separate Electrum client in `src/electrs.ts` speaks Electrum methods, not
Bitcoin JSON-RPC. Its default endpoint is
`https://bitcoin-mainnet-electrs.gateway.tatum.io`. The
`https://bitcoin-mainnet.gateway.tatum.io` endpoint is for the Bitcoin Core
JSON-RPC client only.

`BITCOIN_RPC_URL` is shared by both Bitcoin clients: the Bitcoin JSON-RPC client
and the Electrum client in `src/electrs.ts`. Point it to an endpoint that matches
the client in use. The clients use different request formats, so an endpoint for
one client can fail for the other.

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
priced against every venue it has: every configured swap provider (LI.FI, its
configured mirrors, and Velora) for an executable on-chain route, and a live
AUD book merged from the venues in `fiat.venues` for a fiat reference,
including BTC. Each provider is queried together and every route is returned.
LI.FI is the only cross-chain provider; if it is unavailable, a cross-chain
request returns no executable route rather than pretending the same-chain
providers can bridge. The rules are fixed and visible in the answer:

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
  requests query every configured swap provider together (LI.FI, its configured
  mirrors, Velora and, when enabled, QuickSwap V2), return every route, and
  rank them. LI.FI is the only cross-chain provider: Velora and QuickSwap V2
  are same-chain only, so a LI.FI outage leaves a cross-chain request with no
  executable route. `fiat.aggregatorUrls` adds up to five additional
  LI.FI-compatible quote endpoints; `FanoutAggregator` asks LI.FI, its
  configured mirrors, Velora and QuickSwap V2 in parallel and keeps every
  route, with executable routes ranked ahead of references on equal output.
  Embedders can pass arbitrary `Aggregator` implementations instead. A
  provider outage is a warning if another route still answers, and a no-quote
  otherwise.
- **QuickSwap V2 is opt-in.** Set `fiat.quickSwapRpcUrls` (or
  `CHAIN_FIAT_QUICKSWAP_RPC_URLS`) to an EVM RPC URL for chain `137` (Polygon) or
  `8453` (Base) to add the on-chain QuickSwap V2 provider. It reads the factory
  pair reserves and builds executable V2 router calldata. `fiat.quickSwapTokens`
  (or `CHAIN_FIAT_QUICKSWAP_TOKENS`) maps `chainId:SYMBOL` to a token address so
  symbol requests such as NIGHTOWL can quote without the address. The V2 router
  cannot settle a service fee atomically, so a fee-bearing desk keeps a
  QuickSwap answer as a non-executable reference.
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

# One NIGHTOWL into USDC on Polygon through QuickSwap V2, after setting
# fiat.quickSwapRpcUrls and fiat.quickSwapTokens for chain 137.
node src/cli.ts quote --from NIGHTOWL --to USDC \
  --from-chain 137 --to-chain 137 \
  --amount 1000000000000000000 \
  --from-address 0xYourAddress --to-address 0xYourAddress
```

`quote-server` runs the same desk as a standalone HTTP service, with no chain
node:

```bash
node src/cli.ts quote-server --host 127.0.0.1 --port 8600
curl 'http://127.0.0.1:8600/quote?from=BTC&to=AUD&amount=100000000&fromDecimals=8'
curl 'http://127.0.0.1:8600/metrics'
```

`btc-desk-server` starts the NIGHTOWL BTC desk with a
read-only Electrum payment watcher and a mock payout by default. Set
`NIGHTOWL_BTC_DESK_OPERATOR_SECRET` in the environment to at least 32
characters; do not commit it. Set `--btc-xpub <xpub>` or
`NIGHTOWL_BTC_DESK_BTC_XPUB` to a watch-only native SegWit account key (`xpub`
or `zpub`) to derive a fresh mainnet address for each order. The server refuses
to start without the secret and one address source. It binds to `127.0.0.1` by
default and uses mock price 100,000 sats per NIGHTOWL with a 1,000,000 sat
order cap.

```bash
export NIGHTOWL_BTC_DESK_OPERATOR_SECRET=...  # at least 32 characters
export NIGHTOWL_BTC_DESK_BTC_XPUB=zpub...     # watch-only account key, no private key
node src/cli.ts btc-desk-server --host 127.0.0.1 --port 8610
```

The xpub mode derives native SegWit addresses (`bc1q...`) on the external
chain `/0/index`, starting at index 0. New orders skip every address already
stored in the order file, and the CLI also saves the next index beside the
state file (`<state>.addresses.json`, or `--address-index`). If the order file
is lost, the saved index still prevents address reuse; the
`scanWatchOnlyGap` helper can scan for used addresses when both files are
missing. Only public
keys are accepted: `xprv`/`yprv`/`zprv`, testnet keys and script-wrapped `ypub`
keys are rejected. The legacy `--btc-address <addr>` or
`NIGHTOWL_BTC_DESK_BTC_ADDRESS` mode fixes one address and allows one order;
a second order is refused with `duplicate_btc_address`.

Before taking real orders, run the read-only smoke check:

```bash
node src/cli.ts btc-desk-smoke --btc-xpub zpub... --index 0
```

The smoke check derives the address at the external index (default 0), computes
its Electrum scripthash, and queries the live endpoint in `BITCOIN_RPC_URL`
for the tip height and the unspent outputs of that exact scripthash. It calls
only `blockchain.headers.subscribe` and
`blockchain.scripthash.listunspent`, never signs or broadcasts, and exits
non-zero on a bad key, a bad index or a malformed response. Success prints the
address, scripthash, tip height, UTXO count and confirmed/unconfirmed sats. The
check confirms that the endpoint is reachable and answers the same lookup the
watcher uses; it does not prove ownership or funds. `--btc-xpub` can be replaced
by `NIGHTOWL_BTC_DESK_BTC_XPUB`.

Add `--smoke-check` to `btc-desk-server` to run the same read-only smoke check
at index 0 before the server listens:

```bash
node src/cli.ts btc-desk-server --host 127.0.0.1 --port 8610 \\
  --btc-xpub zpub... --smoke-check
```

If the endpoint check fails, the server exits with an error and does not bind
the port. `--smoke-check` needs xpub mode; it is refused with a fixed
`--btc-address`.

The watcher uses the Electrum client in `src/electrs.ts`. It reads only the
tip height and the unspent outputs for the exact order address scripthash. It
never signs or broadcasts. An order becomes `paid` only when the observation
has the exact order address, the exact satoshi amount and at least the required
confirmations. Multiple UTXOs are summed, with the lowest confirmation count;
partial or extra payments go to `review_required`. A wrong-amount payment goes
to `review_required`. The same BTC transaction cannot mark two orders paid; the
second order goes to `review_required`. A paid order is checked again on each
status read. If a Bitcoin reorg drops it below the required confirmations, it
moves to `review_required`, payout is blocked, and it returns to `paid` only
after it reconfirms. This reorg hold survives a restart. Payout also refreshes
the payment from the watcher before it sends NIGHTOWL, so a reorg after the
last status check still blocks payout. Programmatic callers can pass
`watchOnlyXpub` or a custom `newBtcAddress` provider to `startBtcDeskServer`.

`BITCOIN_RPC_URL` points the watcher at another Electrum endpoint (default
`https://bitcoin-mainnet-electrs.gateway.tatum.io`); `BITCOIN_RPC_URLS` lists failover
endpoints in order. The watcher retries with a timeout and fails closed with
`watcher_unavailable` (HTTP 503); payout refresh then sends nothing.
`TATUM_API_KEY` or `BITCOIN_API_KEY` is sent as `x-api-key` when set. Keep all
keys in the environment, never in the repo or the order file.

Hardening controls:
- State writes use a lock file (`state_locked`), a unique temp file, fsync and a
  `.bak` copy. The lock is released on server stop.
- Payout saves a pending attempt with the node height before sending NIGHTOWL.
  A crash leaves the order in `review_required` with `payoutAttemptId`; the
  operator resolves it by `confirm_payout` or `retry_payout` instead of paying
  twice.
- Real payouts require a broadcast lookup. Before `retry_payout`, and at
  startup for recovered holds, the desk scans every block from the saved start
  height to the head plus the mempool. A found memo blocks with
  `payout_broadcast_found`; a scan without full proof blocks with
  `payout_lookup_uncovered`.
- Startup also checks the treasury balance against pending hold units and
  fails closed on failure or a short balance.
- Fresh-auth nonces are locked and saved with an update time. A clock rollback
  fails with `clock_rollback`.
- Optional payout limits: `--allowed-nightowl-addresses` or
  `NIGHTOWL_BTC_DESK_ALLOWED_NIGHTOWL_ADDRESSES`,
  `--max-payout-units` or `NIGHTOWL_BTC_DESK_MAX_PAYOUT_UNITS`, and
  `--payout-window-ms` or `NIGHTOWL_BTC_DESK_PAYOUT_WINDOW_MS`.
- Manual review actions are `approve_payment`, `reject`, `refund`,
  `confirm_payout` and `retry_payout`. Refunds and confirmations record a
  transaction id in the order state.
- When a transaction lookup is configured, `confirm_payout` checks the
  NIGHTOWL transaction on the node. It must be 64 hex, confirmed at least once,
  native NIGHTOWL, pay the order address the exact units and carry the expected
  payout memo. A mismatch fails with `transaction_verification_failed` (409);
  a node read failure fails with `transaction_lookup_failed` (503).
- `POST /quote` accepts an optional `buyerBtcRefundAddress`: a valid mainnet
  Bitcoin address that differs from the order address. The order view and saved
  state keep it, and old state files load it as `null`.
- The Bitcoin refund check reads the transaction from Electrum. It must be 64
  hex, confirmed at least once and spend the order's recorded BTC payment
  output. When the order stores `buyerBtcRefundAddress`, a positive output must
  pay that address (`wrong_refund_destination` otherwise). Without a stored
  address, at least one output must be outside the order address. Wrong-amount
  payments save the observed BTC transaction id and sats on the order for this
  check. Mock desks without a lookup keep the old behavior.
- Real payout mode requires both transaction lookups at startup. The CLI builds
  them from `NIGHTOWL_RPC_URL` and the Bitcoin Electrum environment.
- `POST /payouts/pause` and `POST /payouts/resume` control all payouts; the
  state survives restarts. `pauseOnReorg` also pauses automatically on a reorg
  hold. `payoutDelayMs` waits after confirmation before payout.
- A treasury balance reader and in-flight unit reservation block payouts when
  the treasury is too low (`treasury_balance_low`).
- Audit events append to `<state>.audit.jsonl` by default in the CLI, and
  `NIGHTOWL_BTC_DESK_ALERT_WEBHOOK` receives event JSON. New events carry `seq`
  and an HMAC `mac` chained from the previous event; the key is derived from
  the operator secret and old secrets verify during rotation. `GET /audit/verify`
  checks the chain and returns the current head; keep an outside copy of the
  head to detect deleted tail events. Old unhashed events are accepted only
  before the first keyed event. `GET /reconciliation` returns order, BTC,
  NIGHTOWL, refund and reorg totals. `GET /reconciliation/export?format=csv`
  returns CSV with total checks and fails with `reconciliation_mismatch` (409)
  if rows and report disagree. `GET /holds` lists review and reorg holds with
  the expected payout memo and suggested recovery actions.
- Optional dead-man heartbeat: set `NIGHTOWL_BTC_DESK_HEARTBEAT_URL` (or
  `--heartbeat-url`) and `NIGHTOWL_BTC_DESK_HEARTBEAT_INTERVAL_MS` (default
  30000). The desk POSTs counts and the audit head (`seq`, `mac`, `auditOk`) on
  each interval. A failed send records `heartbeat_failed` with a generic
  message. The outside monitor keeps the last accepted head away from the desk
  host, starting from a valid `GET /audit/verify` result or operator
  confirmation, so a deleted tail event alerts as a lower `seq`.
- Operator requests for payout, review, pause, resume and report require
  `x-operator-timestamp` and `x-operator-nonce` plus a fresh signature by
  default; legacy static payout signatures are rejected. Used nonces are saved
  to `<state>.nonces.json` and survive restarts through the replay window. Tests
  can opt out with `allowLegacyAuthForTests: true`. `NIGHTOWL_BTC_DESK_OPERATOR_SECRET_PREVIOUS`
  accepts old secrets during rotation. Quote, order and operator routes are rate
  limited (HTTP 429 with `retry-after`).
- A background monitor runs every 30 seconds in the CLI by default (set
  `NIGHTOWL_BTC_DESK_MONITOR_INTERVAL_MS` to override, `0` to disable). It
  alerts once per attempt when a payout attempt stays `pending` for 5 minutes
  (set `NIGHTOWL_BTC_DESK_PENDING_PAYOUT_ALERT_MS` to override, `0` to disable).
- Set `NIGHTOWL_BTC_DESK_PAYOUT_KEY` and `NIGHTOWL_TREASURY_ADDRESS` (and
  optionally `NIGHTOWL_RPC_URL`) to use the real `wallet send` payout adapter;
  without the key the payout stays mock. Real payouts require a treasury
  balance check; startup fails if it is missing.

Routes: `POST /quote`, `GET /orders/:orderId`,
`POST /orders/:orderId/payout`, `POST /orders/:orderId/review`,
`POST /payouts/pause`, `POST /payouts/resume`, `GET /payouts/status`,
`GET /reconciliation`, `GET /reconciliation/export`, `GET /audit/verify`,
`GET /holds` and `GET /health`. Operator routes use
`x-operator-signature`, `x-operator-timestamp` and `x-operator-nonce`. Orders
are saved to `./data/btc-desk-orders.json` by default; use
`--state <path>` to choose another file. The file holds public order fields
only, with no operator secret or signature. Payout idempotency survives a
restart. A crash between the NIGHTOWL send and the final state write becomes a
manual review hold on restart; it is not auto-retried.

Operators can use the small CLI instead of hand-signing HTTP requests. It reads
`NIGHTOWL_BTC_DESK_OPERATOR_SECRET`, targets `--desk <url>` (default
`http://127.0.0.1:8610` or `NIGHTOWL_BTC_DESK_URL`), and signs every request
with a fresh timestamp and nonce:

```bash
node src/cli.ts btc-desk-operator payout <orderId>
node src/cli.ts btc-desk-operator review <orderId> --action reject --reason "wrong amount"
node src/cli.ts btc-desk-operator refund <orderId> --reason "buyer underpaid" --txid <btcTxid>
node src/cli.ts btc-desk-operator pause --reason "maintenance"
node src/cli.ts btc-desk-operator resume
node src/cli.ts btc-desk-operator holds
node src/cli.ts btc-desk-operator recover <orderId> --action confirm_payout --reason "matched broadcast memo" --txid <nightowlTxid>
node src/cli.ts btc-desk-operator recover <orderId> --action retry_payout --reason "not broadcast"
node src/cli.ts btc-desk-operator verify-audit
node src/cli.ts btc-desk-operator reconciliation
node src/cli.ts btc-desk-operator reconciliation --format csv --out reconciliation.csv
```

### Fee wallets

The NIGHTOWL protocol surcharge is a fixed amount of NIGHTOWL. EVM desk fees are a
**basis-point share of the source amount**, rounded down to the source asset's
smallest unit. The compiled EVM rate is `10` bps (0.10%) for every asset; there
are no per-asset overrides. Every asset has its own fee wallet and is burned in
place; nothing is converted between assets first. The shipped `chain.config.json`
turns the fee on (`fees.enabled: true`).

```json
"fees": {
  "enabled": true,
  "dir": "./fee-wallets",
  "wallets": { "nightowl": "<NIGHTOWL address>", "zpc": "<ZPC address>", "usdc": "0x..." },
  "burnAddresses": { "nightowl": "<burn address>" }
}
```

Config load requires `fees.wallets.nightowl` and a fee wallet for every entry in
`genesis.coins` (for example, `fees.wallets.zpc`), even when `fees.enabled` is
false. Fee-wallet keys are lowercased, and duplicate keys that differ only by
case are rejected. `CHAIN_FEES_WALLETS` is a JSON object that merges into the
file wallets by lowercase asset code: it overrides matching entries and leaves
the other file wallets in place.

The policy values are compiled, not configurable. The NIGHTOWL protocol fee is
`0.66` NIGHTOWL at compiled activation height `0`; the EVM desk rate is `10` bps for
every asset with no per-asset overrides. `fees.activationHeight`, `fees.perAsset`
and `fees.evm` are rejected in the config file, and
`CHAIN_FEES_ACTIVATION_HEIGHT`, `CHAIN_FEES_PER_ASSET`,
`CHAIN_FEES_EVM_DEFAULT_BPS` and `CHAIN_FEES_EVM_ASSET_BPS` are rejected in the
environment. Changing a rate requires a reviewed code change and a release.

When `fees.enabled` is true and a block reaches the compiled activation height,
the NIGHTOWL state transition deducts `0.66` NIGHTOWL from the sender **on top of the
transaction's own network fee** and credits it to `fees.wallets.nightowl`. The miner
still receives the transaction fee and the block reward; only the surcharge goes to
the fee wallet. The shipped config keeps this legacy surcharge on from block 1
through block 172,799. This changes the state root, so every node on the chain must
run the same compiled fee policy.

### The NIGHTOWL fee fork

> **The three fork numbers are final.** `NIGHTOWL_FORK_HEIGHT` (`172_800`),
> `NIGHTOWL_MINIMUM_FEE` (`0.66` NIGHTOWL) and `NIGHTOWL_MINER_BPS` / `NIGHTOWL_TREASURY_BPS`
> (`0` / `10_000`) are the approved policy, pinned by the tripwire test in
> `test/nightowl-fork.test.ts`. Each is a consensus value, so once a block at the fork
> is mined, changing one is another fork, not a release note.

`src/nightowl-fork.ts` schedules one consensus change. From block
`NIGHTOWL_FORK_HEIGHT` a header must carry version `2` and the hash of the
split fee policy; before it, a header must carry version `1`. Both versions are
rejected at the wrong height, so the boundary is one block wide.

- **The height** decides when version 2 begins, and with it the treasury
  requirement, because a version-2 header commits to the treasury. `172_800`
  with the configured genesis `2026-12-01T00:00:00Z` and a 15 s block target is
  about 30 days of continuous mining -- late December 2026 at the earliest, later
  whenever blocks run slow -- and long before the supply cap could matter.
- **The minimum fee** is the floor on a version-2 fee; a transaction under it is
  refused (`fee_below_minimum`) and a header cannot claim the policy without it.
  `0.66` NIGHTOWL is the same amount version-1 blocks add on top of the network fee,
  so the fork folds that surcharge into the fee instead of increasing it.
- **The split** sends every version-2 fee to the fee wallets: 0% to the block's
  miner and 100% to the fee wallets (`0` and `10_000` basis points, so the miner
  gets only the block reward). For a native NIGHTOWL transfer the whole fee goes
  to the NIGHTOWL fee wallet; for a genesis coin transfer the minimum goes to
  the NIGHTOWL fee wallet and the excess goes to that coin's own fee wallet.
  Both bps and the fee-wallet addresses are inside the policy hash, so a header
  commits to the exact rates and wallets it was mined under.
- **The treasury is a precondition.** Config load requires
  `fees.wallets.nightowl` and a fee wallet for every genesis coin even before the
  fork. At and after the fork the header commits to the NIGHTOWL fee wallet;
  without it the node refuses blocks with `missing_fee_treasury` instead of
  falling back to the surcharge.

The fork is inert on every chain this repository builds in a test -- reaching it
would take a month of mining -- so `test/nightowl-fork.test.ts` builds the boundary by
hand: version-1 history up to one block before the fork, then the fork block and
the block before it, each checked for the right version, the right policy hash,
and rejection of the other version.

For EVM quotes and swaps, the quote carries a `serviceFee` object (`asset`,
integer `amount`, `wallet`, and the `bps` rate) when that asset has a configured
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
the deployed node's config. For NIGHTOWL, set `fees.burnAddresses.nightowl` to the same
address you burn to: the state transition leaves that address uncredited, so
the burn actually removes the coins from total supply. Transfers to any other
address are credited normally. To burn a wallet's whole balance and delete its
key:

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

Set `CHAIN_FEE_BURN_EVM_RPC` in `/etc/loveriver-entangle.env` to an EVM JSON-RPC
endpoint when EVM fee wallets exist. The bootstrap and env example default to
the Robinhood EVM gateway, `https://robinhood-mainnet.gateway.tatum.io`.
NIGHTOWL-only installs can leave it blank. Do not use the Bitcoin JSON-RPC
gateway here: it does not accept EVM calls.

NIGHTOWL and EVM wallets can be created and burned by this project. BTC and AUD
cannot: there is no Bitcoin transaction signer and no fiat custody here. Their
fee addresses can still be configured for disclosure, but burning them needs
the operator's own wallet. A missing burn address fails that asset's burn and
leaves its key in place.

### Provider support contract

LI.FI is the primary provider. Velora (formerly ParaSwap) is a real second
provider with its own price and transaction-building API, not another LI.FI
endpoint. It is enabled by default at `https://api.velora.xyz`, needs no API
key, and is queried alongside LI.FI and its configured mirrors for same-chain
requests. Every route that answers is returned and ranked. Velora's Market API
is same-chain only, so a LI.FI outage removes cross-chain executable quotes;
the independent second provider preserves the common same-chain case only.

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
`createQuoteService` (it is queried alongside the others; `FanoutAggregator`
queries a provider list in parallel). Do not point `fiat.aggregatorUrls` at a
non-LI.FI API; those URLs must return the LI.FI quote shape. Set `fiat.veloraUrl`
to `null` (or `CHAIN_FIAT_VELORA_URL=off`) to disable the independent provider.

The node's RPC serves the same request at `GET /api/fiat/quote?...` when
`fiat.enabled` is on (or `CHAIN_FIAT_ENABLED=1`). The shipped
`chain.config.json` sets `fiat.enabled: true`, so fiat quotes are on. Set
`fiat.enabled: false` (or `CHAIN_FIAT_ENABLED=0`) to turn them off; a node that
does not quote makes no outbound calls. `CHAIN_FIAT_SPREAD_BPS`,
`CHAIN_FIAT_MAX_AGE_MS`, `CHAIN_FIAT_AGGREGATOR_URL` and `CHAIN_FIAT_VENUES`
(JSON) override the rest. `LIFI_API_KEY` raises LI.FI's rate limit but is not
required. Fee-bearing LI.FI quotes need `LIFI_INTEGRATOR` set to a verified
integrator id with an active fee agreement; without it the quote fails closed
with `lifi_integrator_missing` before the provider call. The shipped config
sets `fees.enabled: true`, so on-chain quotes from a fee-wallet asset carry the
service fee and are fee-bearing. When fiat quotes and fees are both on and
`LIFI_INTEGRATOR` is unset, the node logs a warning at startup and records
`lifi_integrator_missing` in `/api/fiat/metrics`. Operators see the
misconfiguration before any quote fails. Set `LIFI_INTEGRATOR` to a verified
integrator id to clear it.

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
LI.FI-shaped endpoints), `fiat.veloraUrl` (the independent Velora provider
root, or `null` to disable it), `fiat.veloraPartner` (optional Velora project label),
and `fiat.chainKeys` (operator aliases to numeric chain ids; empty by default).
Environment overrides are
`CHAIN_FIAT_FETCH_TIMEOUT_MS`, `CHAIN_FIAT_MAX_DEVIATION_BPS`,
`CHAIN_FIAT_ASSET_DECIMALS`, `CHAIN_FIAT_AGGREGATOR_URLS`,
`CHAIN_FIAT_VELORA_URL`, `CHAIN_FIAT_VELORA_PARTNER`, and
`CHAIN_FIAT_CHAIN_KEYS` (JSON).

### Rate limits and trusted proxies

Write, faucet and quote endpoints key on the real client IP. Behind a reverse
proxy, the limiter uses the last `X-Forwarded-For` entry, which nginx appends,
so a client-supplied prefix cannot choose another bucket. The proxy is trusted
when it connects from loopback or from an address in `CHAIN_TRUSTED_PROXIES`
(comma-separated; use the Docker bridge gateway such as `172.18.0.1` when nginx
reaches a container through a published port). `clientIp` reads this variable on
every request, so changing it needs no rebuild. A limited response carries
`Retry-After: 60`, `X-RateLimit-Limit`, `X-RateLimit-Remaining` and
`X-RateLimit-Reset`, and records a `rate_limited` counter in the quote metrics.
Quote-guard buckets are persisted to `quote-guard-state.json` under the data
directory, and a 429 can trigger `ALERT_WEBHOOK_URL` with a five-minute
cooldown.

When more than one node serves the API, set `CHAIN_RATE_LIMIT_REDIS_URL` to
one shared Redis on every node (for example `redis://:password@host:6379/0`, or
`rediss://...` for TLS). Quote, write and faucet limits then use atomic Redis
fixed-window counters, so one total bucket covers all nodes. `CHAIN_RATE_LIMIT_REDIS_PREFIX`
changes the key prefix (`loveriver:ratelimit` by default). If Redis is
unreachable, each node logs a warning and enforces its local limits instead.
The multi-node Compose example includes a Redis service and sets this variable
on every node.

### Quote metrics

Both quote surfaces keep process-lifetime counters and expose them as JSON:
the standalone server at `GET /metrics`, and a `fiat.enabled` node at
`GET /api/fiat/metrics`. The snapshot has `counts` (for example
`quote_request`, `quote_success`, `quote_failure`, `fiat_cache_hit`,
`fiat_cache_miss`, `fiat_feed_success`, `fiat_feed_failure`,
`fiat_feed_backoff`, `fiat_feed_stale`, `fiat_all_failed`, `fiat_outlier`,
`lifi_cache_hit`, `lifi_cache_miss`, `lifi_single_flight`, `lifi_success`,
`lifi_failure`, `velora_request`, `velora_success`, `velora_failure`,
`price_failure`, `aggregator_failure`, `lifi_integrator_missing`,
`http_quote_ok`, `http_quote_failure` and `rate_limited`) and `timings` for HTTP quote latency (`http_quote_ms`: count,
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
integrator id, or the quote fails closed with `lifi_integrator_missing` before
the provider call. The shipped config sets `fees.enabled: true`, so on-chain
quotes from a fee-wallet asset are fee-bearing.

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
installs and starts the node unit and the monthly fee-burn timer, installs the
Fusion runner, opens 20100/tcp, and prints the node's address. Re-running it
updates the code and keeps the wallet, fee-wallet keys and chain data.

Use `PROFILE=ember` or `PROFILE=tide` (or `--profile`) to install another
profile on its own paths, ports, user and units. Ember and Tide do not touch
the Entangle service. They require an existing miner key at their config path
before a full install, and they never generate one. Preview a plan with:

```bash
bash chain/deploy/bootstrap-vps.sh --profile ember --dry-run
```

### Fusion on the node

The bootstrap puts the [Fusion](../fusion/README.md) interpreter that ships in
this checkout on the node, behind one fixed command:

```bash
loveriver-fusion script.fusion
loveriver-fusion -e 'let x = 6; print(x * 7)'
```

`/usr/local/bin/loveriver-fusion` changes to the checkout and runs
`python3 -m fusion`, so the interpreter is always the one from the deployed
commit. The bootstrap installs `python3`, writes the runner, and stops with an
error if `python3 -m fusion -e 'print("fusion ok")'` does not run. Set
`FUSION_BIN` to choose another path for the runner.

Fusion is separate from the chain: nothing in `chain/src` imports it, it never
signs or broadcasts a transaction, and it cannot reach the wallet, the data
directory or the env file. It runs as root only if you call it as root.

The API stays on loopback. To publish the explorer, put nginx or Caddy in front
of `127.0.0.1:8545`; never expose the unauthenticated API directly, especially
not with `CHAIN_RPC_MINE=1`.

### Deploying changes from your workstation

The bootstrap can be driven from your machine over SSH, so an update does not
need a login to the VPS:

```bash
./chain/deploy/deploy-remote.sh root@203.0.113.10
./chain/deploy/deploy-remote.sh --profile ember root@203.0.113.10
```

Run it from a clean checkout. It pushes the current branch to `origin`, checks
that the remote branch points at that exact commit, then streams the
`deploy/bootstrap-vps.sh` from that commit over SSH in update-only mode. The
server fetches the commit, reinstalls the node and fee-burn systemd units,
restarts the selected profile's node, enables its monthly timer and waits for
`/health`. The wallet, existing fee-wallet keys, existing env values, chain
data, service user and firewall are left alone, so custom peers and ports
survive a deploy. Pass `--profile ember` or `--profile tide` to update that
profile only; it does not touch Entangle. If an older Entangle install has no
`CHAIN_FEES_DIR` and still stores keys in
`/opt/loveriver-entangle/chain/fee-wallets`, the update moves that directory to
`/var/lib/loveriver-entangle/fee-wallets` and records it before enabling the
timer. If the unit install, restart or health check fails, the bootstrap
restores the selected profile's previous commit and units, restarts it, and
health-checks that instead. The first install still uses the bootstrap command
above.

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
- The API has no authentication or rate limiting. It is meant to sit behind a
  reverse proxy, and only the transaction endpoint needs to be public.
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
spread. The rate is 69.9991 basis points (0.699991%) of input market value in AUD for every asset, including BTC. Each asset keeps its
own observed price. A Bitcoin reference does not assign Bitcoin's price to NIGHTOWL.
Market value is floored to integer AUD cents; the fee is then floored to cents.
Half goes to the Loveriver allocation, with any odd cent assigned to the Bitcoin
allocation. Missing or unsafe AUD valuation returns a null assessment, never a
fabricated price. The integer fee calculator has no trade-size cap.

These are `assessed-not-collected` amounts: quote output and executable route
amounts are unchanged, and no wallet transfers are constructed. Actual collection
needs configured destinations and a settlement implementation; AUD allocations
are not BTC transfers. Protocol fees remain governed by the existing chain policy.
Invalid spreads are rejected explicitly instead of silently clamped. Balance,
fresh-price, slippage and public request-budget checks remain enforced.

## Faucet setup

The `POST /api/faucet` endpoint sends a small NIGHTOWL amount to any address.
It signs the transfer from a faucet wallet whose private key comes from
`rpc.faucetPrivateKey` in the chain config (a base58 private key, or a path to
a wallet JSON file), which defaults to unset and can also be set via the
`FAUCET_PRIVATE_KEY` environment variable. The faucet wallet must hold funds before it can dispense.

On a VPS the easiest way to fund it is to make the faucet wallet also the
miner wallet: set `CHAIN_MINE=1` and `CHAIN_MINER_KEY` to the same key, then
the mining rewards fund the faucet. In `database/deploy/single-server/compose.yaml`
these are passed through from `secrets.env`:

```
CHAIN_MINE=1
CHAIN_MINER_KEY=<faucet private key>
FAUCET_PRIVATE_KEY=<faucet private key>
```

Generate a key with `node --experimental-strip-types -e "import('./src/crypto.ts').then(m=>console.log(m.generateKeyPair().privateKey))"`.
If `FAUCET_PRIVATE_KEY` is unset, `/api/faucet` returns `faucet_disabled`.

The faucet refills itself with at most ONE mined block per request. When its
balance is short it mines one reward block, so a funded miner/faucet wallet can
serve requests. Abuse protection:

- 60 requests per minute per IP and a 60 second cooldown per recipient address.
- Refill limits: 5 refills per hour per IP, 20 per hour globally, a 30 second
  per-IP refill cooldown and a 10 second global refill cooldown.
- Daily dispense limits: 3 per recipient address (`FAUCET_RECIPIENT_DAILY_MAX`)
  and 5000 globally (`FAUCET_GLOBAL_DAILY_MAX`).
- `POST /api/faucet` accepts `idempotencyKey` in the body or an
  `Idempotency-Key` header. A retry with the same key and recipient/amount
  returns the original hash and does not dispense again; a different payload
  with the same key returns 409 `idempotency_conflict`.
- Cooldowns, refill windows and idempotency records persist in
  `<dataDir>/faucet-state.json`, so a restart does not reset them.
- Every dispense is appended to `<dataDir>/faucet-audit.log` as one JSON line.

Other faucet settings: `FAUCET_COOLDOWN_MS` and `FAUCET_IDEMPOTENCY_TTL_MS`.

## Config hot-reload

The node reloads local-only settings while running: `rpc.faucetPrivateKey`,
`mining.enabled` and `mining.minerKey`. Consensus and network fields (chain id,
genesis, ports, peers) are refused and logged as ignored; they still need a
restart. Send `SIGHUP` to reload at once, for example
`docker kill -s HUP loveriver-local-loveriver-1` or `systemctl reload` when
running under systemd. The config file is also polled for changes.

## Monitoring and backup

- Health check: `node chain/scripts/monitor.mjs` (exits 0 when healthy). It can
  also check block age, peers, faucet balance, data-dir free space and EVM RPC,
  and POST a JSON alert to `ALERT_WEBHOOK_URL` on failure. See
  `chain/scripts/systemd/loveriver-monitor.timer`. The systemd unit sets
  `STARTUP_WAIT_SECONDS=300`, so a run that starts during the roughly
  three-minute chain replay waits up to five minutes for `/health` instead of
  failing.
- Chain snapshot: `node chain/scripts/snapshot.mjs create <dataDir> <outDir>`,
  then `verify` or `restore <snapshotDir> <dataDir>`. Pass `--config <path>` to
  verify chain ID and genesis before restore. Restore refuses non-empty data
  unless `--force` is given and never copies `meta/identity.json`. A new
  follower can use `SNAPSHOT_DIR=<snapshotDir>` with `bootstrap-vps.sh`.
- Backup: `chain/scripts/backup.sh` archives a verified snapshot, the faucet
  audit log and faucet state with a `.sha256` file, keeps the newest 7 by
  default (`--keep N`), and is scheduled in `chain/scripts/crontab.example`.
- Wallet recovery: `node chain/scripts/wallet-recovery.mjs --help`. Supports
  BIP39 `new`/`import` and password-protected keystore `encrypt`/`decrypt`. A
  mnemonic recovers only keys derived from that mnemonic, not arbitrary
  existing keys.
- Multi-node setup and the nginx `/evm-rpc` proxy: [`deploy/MULTI-NODE.md`](deploy/MULTI-NODE.md).
- Wallet fill: `node chain/scripts/fill-wallets.mjs --per-wallet 0.1 --batch 50`.

## Secrets rotation

1. Generate a new faucet/miner key.
2. Update `FAUCET_PRIVATE_KEY` and `CHAIN_MINER_KEY` in `secrets.env`.
3. Reload the node (`SIGHUP`) or restart the container; the old key stops dispensing.
4. Keep the old key until all in-flight transactions confirm.
