# Loveriver Entangle chain

A complete, self-contained proof-of-work blockchain node: consensus, peer
network, HTTP API, block explorer, wallet CLI, and the files to run it on a VPS.
It has **no runtime dependencies** — Node.js 24 runs the TypeScript sources
directly — so deploying it is `git clone` plus a service.

> **Status: experimental.** This is a working chain, not an audited one. It has
> no economic security budget, no light clients and no exchange integrations.
> Do not treat its coins as valuable.

## What is here

| Layer | What it does | Source |
| --- | --- | --- |
| Consensus | SHA-256 proof of work, 15s target, difficulty retarget every 20 blocks (4x clamp), halving every 2,000,000 blocks | `src/block.ts` |
| Transactions | ed25519 signatures, account model with per-sender nonces, fees, 8 decimals | `src/tx.ts` |
| State | Balances and nonces, deterministic state root over the sorted account list | `src/state.ts` |
| Chain | Genesis bootstrap, append-only store, heaviest-work reorg with full validation, restart replay | `src/chain.ts`, `src/store.ts` |
| Mempool | Fee ordering, nonce sequencing, replacement by higher fee | `src/mempool.ts` |
| Miner | Builds from the mempool, searches nonces, submits and broadcasts | `src/miner.ts` |
| P2P | TCP, newline-delimited JSON, handshake on chain id + genesis, locator sync, relay | `src/p2p.ts` |
| API | JSON endpoints plus a self-contained explorer page at `/` | `src/rpc.ts`, `src/explorer.ts` |
| CLI | Run a node, mine, create wallets, send transfers, read status | `src/cli.ts` |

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

## Quickstart

Requires Node.js 22.6 or newer (24 recommended).

```bash
cd chain
npm install                    # only needed for typecheck/tests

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
  wall-clock time the window took, clamped to 4x either way, floored at
  `genesis.minDifficulty`.
- **Timestamps.** A block must be later than the median of the previous 11 and
  no more than two minutes in the future.
- **State.** Transactions execute in order; each must carry the sender's next
  nonce and cover `amount + fee`. The miner receives the subsidy plus fees. The
  state root in the header must match the state those transactions produce.
- **Reorgs.** A branch is adopted only when it carries strictly more cumulative
  work; every block in it is revalidated, state is replayed from the fork point,
  and the block file is rewritten atomically.

Rewards start at 50 LVR and halve every 2,000,000 blocks. One LVR is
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
| GET | `/api/account/:address` | Balance and nonce |
| GET | `/api/accounts?limit=50` | Richest accounts |
| GET | `/api/mempool` | Pending transactions |
| GET | `/api/peers` | Connected peers |
| POST | `/api/tx` | Submit a signed transaction |
| POST | `/api/mine` | Mine one block (requires `rpc.mineEnabled`) |

`POST /api/tx` takes the same JSON the wallet signs:

```json
{
  "version": 1, "from": "fl…", "to": "fl…",
  "amount": "150000000", "fee": "100000",
  "nonce": 3, "timestamp": 1764547200000,
  "publicKey": "…", "signature": "…"
}
```

## Running on a VPS

### Script (Ubuntu 22.04/24.04, Debian 12)

```bash
sudo REPO_URL=https://github.com/emeraldjewels4-rgb/fiatlord.git \
     BRANCH=main \
     PEERS=<known-peer-ip>:20100 \
     bash chain/deploy/bootstrap-vps.sh
```

It installs Node 24, creates the `loveriver-entangle` service user, clones the repo to
`/opt/loveriver-entangle`, generates a wallet in `/etc/loveriver-entangle/miner.json`,
writes `/etc/loveriver-entangle.env`, installs and starts the systemd unit, opens
20100/tcp, and prints the node's address. Re-running it updates the code and
keeps the wallet and chain data.

The API stays on loopback. To publish the explorer, put nginx or Caddy in front
of `127.0.0.1:8545`; never expose the unauthenticated API directly, especially
not with `CHAIN_RPC_MINE=1`.

The install is deliberately split by ownership: the code in
`/opt/loveriver-entangle` is read-only to the service, `/etc/loveriver-entangle` is
`root:loveriver-entangle 0750` with the wallet at `0640` (the service can read its key but
not rewrite it), and only `/var/lib/loveriver-entangle` is writable. The unit
enforces the same split with `ProtectSystem=strict` and `ReadWritePaths`. If you
change `CHAIN_DATA_DIR`, change `ReadWritePaths` to match or the node will fail
to start.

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

The key is bind-mounted read-only into the container, which runs as the image's
`loveriver-entangle` user, so the file has to be readable by that uid. Generating it with
the `docker run` command above does that; a key written by a host `node`
process is usually owned by your login and will fail with `wallet_unreadable`.
In that case run `sudo chown 100:101 deploy/keys/node1.json` (check the image's
ids with `docker run --rm loveriver-entangle:local id`).

### Manual systemd install

```bash
sudo useradd --system --create-home loveriver-entangle
sudo git clone --depth 1 https://github.com/emeraldjewels4-rgb/fiatlord.git /opt/loveriver-entangle
sudo mkdir -p /var/lib/loveriver-entangle /etc/loveriver-entangle
sudo node /opt/loveriver-entangle/chain/src/cli.ts wallet new --out /etc/loveriver-entangle/miner.json
sudo install -m 0644 /opt/loveriver-entangle/chain/deploy/loveriver-entangle.service /etc/systemd/system/
sudo cp /opt/loveriver-entangle/chain/deploy/loveriver-entangle.env.example /etc/loveriver-entangle.env
sudo systemctl daemon-reload && sudo systemctl enable --now loveriver-entangle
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
- **Upgrades.** `git -C /opt/loveriver-entangle pull && systemctl restart loveriver-entangle`.
  Data files are plain JSON and survive restarts; the node replays every block
  through the state machine on start.
- **Peers.** Add `CHAIN_P2P_PEERS=host:port,host:port` and restart. Inbound
  nodes connect on their own; no discovery protocol is implemented.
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
