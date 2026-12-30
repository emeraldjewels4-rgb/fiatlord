# Running more than one node

A second node follows the chain by connecting to a peer on TCP `8443` or TCP
`20100`. Nodes are static: there is no discovery protocol, so each node dials
the peers listed in `CHAIN_P2P_PEERS`. Inbound peers are accepted until
`p2p.maxPeers` (32).

All nodes must use the same `chain.config.json`. The handshake checks the chain
id and the genesis hash; a node with a different genesis is refused.

## Ports

| Port | Use | Exposure |
| --- | --- | --- |
| `20100/tcp` | Peer connections (default `CHAIN_P2P_PORT`) | Public; open it in the firewall |
| `8443/tcp` | Peer connections on the live seed (host port mapped to node `20100`) | Public |
| `8545/tcp` | API and explorer (`CHAIN_RPC_PORT`) | Loopback only |
| `8546/tcp` | EVM JSON-RPC for wallets (`CHAIN_EVM_RPC_PORT`) | Loopback only |

Do not open `8545` or `8546` directly. Both APIs are unauthenticated. Publish
only what users need through a reverse proxy, as shown below.

The live seed is `93.127.143.110:8443` (alternate `93.127.143.110:20100`). Both
ports reach the same seed node. Use `8443` for the seed address. Replace
`<seed-host>` in the examples with the seed address.

## Add a follower on a VPS

On a fresh Debian 12 or Ubuntu 22.04/24.04 host, with the seed peer already
reachable:

```bash
sudo REPO_URL=https://github.com/emeraldjewels4-rgb/fiatlord.git \
     BRANCH=main \
     MINER=0 \
     PEERS=<seed-host>:8443 \
     bash chain/deploy/bootstrap-vps.sh
```

`bootstrap-vps.sh` installs Node 24 and the dependencies, creates the service
user `loveriver-entangle`, clones to `/opt/loveriver-entangle`, writes
`/etc/loveriver-entangle.env`, creates a wallet at
`/etc/loveriver-entangle/miner.json`, opens `20100/tcp` in UFW, starts the
`loveriver-entangle` systemd unit and prints the node address. With `MINER=0`
the node follows and does not mine.

The env file is created once. To change peers, mining or the EVM endpoint later,
edit `/etc/loveriver-entangle.env` and restart:

```bash
sudo systemctl restart loveriver-entangle
sudo systemctl status loveriver-entangle
journalctl -u loveriver-entangle -f
```

Useful lines in `/etc/loveriver-entangle.env` (the example is
`chain/deploy/loveriver-entangle.env.example`):

```ini
CHAIN_P2P_HOST=0.0.0.0
CHAIN_P2P_PORT=20100
CHAIN_P2P_PEERS=<seed-host>:8443,<other-host>:20100
CHAIN_P2P_DENY=
CHAIN_RPC_HOST=127.0.0.1
CHAIN_RPC_PORT=8545
CHAIN_RPC_MINE=0
CHAIN_EVM_RPC_ENABLED=1
CHAIN_EVM_RPC_HOST=127.0.0.1
CHAIN_EVM_RPC_PORT=8546
CHAIN_MINE=0
CHAIN_MINER_KEY=/etc/loveriver-entangle/miner.json
```

`CHAIN_RPC_MINE=0` keeps `POST /api/mine` off. `CHAIN_MINE=1` plus a miner key
makes this node mine; a follower can still keep its miner key for
`POST /api/faucet` refills while `CHAIN_MINE=0` stops continuous mining.
`CHAIN_MINE_SMART=1` makes a mining node skip blocks with an empty mempool.

## Run a second node from source

From the `chain/` directory, with the same `chain.config.json`:

```bash
node src/cli.ts wallet new --out keys/node2.json

CHAIN_CONFIG=./chain.config.json \
CHAIN_DATA_DIR=./data2 \
CHAIN_P2P_HOST=0.0.0.0 \
CHAIN_P2P_PORT=20100 \
CHAIN_P2P_PEERS=<seed-host>:8443 \
CHAIN_RPC_HOST=127.0.0.1 \
CHAIN_RPC_PORT=8545 \
CHAIN_EVM_RPC_ENABLED=1 \
CHAIN_EVM_RPC_HOST=127.0.0.1 \
CHAIN_EVM_RPC_PORT=8546 \
CHAIN_MINE=0 \
node src/cli.ts node
```

On one machine, give each node its own `CHAIN_DATA_DIR`, P2P port, RPC port
and EVM RPC port. Set `CHAIN_RPC_HOST=127.0.0.1` explicitly: the built-in
default for `rpc.host` is `0.0.0.0`.

`deploy/docker-compose.yml` has a three-node Compose example (`node1`, `node2`,
`node3`) where each service lists the other two in `CHAIN_P2P_PEERS`.

## Shared rate limits across nodes

Each node keeps local quote, write and faucet limits by default. That means a
client that reaches two nodes gets the full limit from each one. To make the
limits count across all nodes, point every node at the same Redis:

```ini
CHAIN_RATE_LIMIT_REDIS_URL=redis://127.0.0.1:6379/0
```

Use `rediss://` or an AUTH password in the URL when Redis is not on a private
network. Keep Redis on loopback, a private network or behind TLS; do not
publish an unauthenticated Redis port. `CHAIN_RATE_LIMIT_REDIS_PREFIX` changes
the key prefix (`loveriver:ratelimit` by default); nodes on different chains
should also use different prefixes.

The quote, write and faucet limiters use atomic fixed-window counters in Redis,
keyed by limiter name and client IP. The fixed-window reset time and
`X-RateLimit-*` headers come from Redis. If Redis is unreachable, each node
logs a warning and enforces its own local limits until Redis comes back, so
requests are still bounded during an outage.

The three-node `deploy/docker-compose.yml` example includes a private Redis
service and sets `CHAIN_RATE_LIMIT_REDIS_URL` on `node1`, `node2` and `node3`.
For a standalone quote server, set the same variable on every quote-server
process.

## Peers and bans

- Add `CHAIN_P2P_PEERS=host:port,host:port` and restart. One live peer is
  enough to sync; list two so the node survives one outage.
- To refuse a peer, list its node id or IP in `CHAIN_P2P_DENY` (or `p2p.deny`
  in the config). Denied addresses are never dialled, and denied node ids are
  dropped during the handshake. Node ids are self-claimed, so an IP entry is
  the stronger ban.
- Each peer is dialled and retried independently. Failed dials back off from
  15 seconds up to 5 minutes; a successful handshake resets that peer's backoff.
  `GET /api/peers` lists connected peers, and the follower monitor reports
  peer churn when `/api/peers` changes between checks.
- Check connections with `GET /api/peers` and peer count in `GET /api/status`.

## Follower stability and recovery

Ember and Tide followers have scheduled monitor, self-heal, encrypted backup and
weekly restore drill units. A full `bootstrap-vps.sh` install and every
`deploy-remote.sh` update install or refresh the follower and those units and
enable their timers automatically. Full operator steps and escalation rules are
in [`RECOVERY.md`](RECOVERY.md). Quick checks:

```bash
# Health, sync lag, peers, restarts, peer churn, backup age and disk:
bash /opt/loveriver-ember/chain/scripts/follower-status.sh --chain ember

# Preview the self-heal watchdog without restarting anything:
node /opt/loveriver-ember/chain/scripts/follower-heal.mjs --chain ember --dry-run

# Restore the newest verified backup with one command (keeps the old data dir
# as follower.pre-restore-<stamp> and rolls back if the follower does not start):
sudo bash /opt/loveriver-ember/chain/scripts/follower-recover.sh --chain ember --latest

# Run the restore-and-sync drill now:
node /opt/loveriver-ember/chain/scripts/recovery-drill.mjs --chain ember
```

The heal watchdog restarts a down, peerless or badly lagging follower with
exponential backoff, then stops after repeated failures and writes
`/var/lib/loveriver-<chain>/HEAL_STOPPED` instead of crash-looping. The weekly
restore timer now runs `recovery-drill.mjs`: it restores the newest backup into
a temporary directory, syncs a temporary follower to the seed and compares the
head hash, total work, supply, account count and top balances. It never touches
live data. For encrypted offsite copies, configure
`CHAIN_BACKUP_PASSPHRASE` and `CHAIN_OFFSITE_BACKUP_DIR` in the root-only
`/etc/default/loveriver-<chain>-backup` file as described in `RECOVERY.md`.

Update followers in batches with a pause on bad health or restart jumps:

```bash
bash chain/deploy/rollout-followers.sh --profile ember \
  --hosts-file followers.txt --batch-size 1 --pause-seconds 30
```

## Fast sync with a snapshot

A new node can start from a snapshot of a synced node instead of downloading
every block from peers. The same commands work for Entangle, Ember and Tide;
use that profile's paths. See `chain/scripts/snapshot.mjs`.

On the synced node (stop the node first for an exact cut):

```bash
cd /opt/loveriver-ember/chain
node scripts/snapshot.mjs create /var/lib/loveriver-ember /tmp/loveriver-ember-snapshot
node scripts/snapshot.mjs verify /tmp/loveriver-ember-snapshot \
  --config /opt/loveriver-ember/chain/ember.config.json
```

Copy the snapshot directory to the new host (for example to
`/tmp/loveriver-ember-snapshot`). For a new follower, pass it to the full
bootstrap install. The script verifies the snapshot against that profile's
config before it restores, and refuses a snapshot from another chain or with a
different genesis:

```bash
sudo PROFILE=ember PEERS=<seed-ip>:20110 \
  SNAPSHOT_DIR=/tmp/loveriver-ember-snapshot \
  bash chain/deploy/bootstrap-vps.sh
```

For an existing node, stop it and restore by hand:

```bash
sudo systemctl stop loveriver-ember
sudo node /opt/loveriver-ember/chain/scripts/snapshot.mjs restore \
  /tmp/loveriver-ember-snapshot /var/lib/loveriver-ember \
  --config /opt/loveriver-ember/chain/ember.config.json --force
sudo chown -R loveriver-ember:loveriver-ember /var/lib/loveriver-ember
sudo systemctl start loveriver-ember
```

Restore replaces `blocks.jsonl` and `meta/` in the data directory, but it never
copies `meta/identity.json`; each node keeps its own peer identity. It refuses a
non-empty target unless `--force` is given (full bootstrap uses
`SNAPSHOT_FORCE=1` for that). Keep the target node's wallet file and
configuration unchanged. Pass `--config` to verify the snapshot chain ID and
genesis before writing any data. The node still replays blocks through the
state machine at startup; the snapshot removes the network download, not the
replay. Followers also append validated sync batches to disk in one write and
apply them to the current tip state instead of replaying from genesis, so live
catch-up stays fast after the restore.

## Publish the explorer and EVM RPC with nginx

Point DNS or an IP at nginx, keep the chain ports on loopback, and add locations
such as these to the server block:

```nginx
# Read-only explorer, under /explorer/.
location ~ ^/explorer/api/(?:status|coins|blocks|transactions|accounts|search|(?:block|tx|account)/[^/]+|address/[^/]+/transactions)/?$ {
    limit_except GET HEAD { deny all; }
    rewrite ^/explorer/api/(.*)$ /api/$1 break;
    proxy_pass http://127.0.0.1:8545;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}

location = /explorer/ {
    limit_except GET HEAD { deny all; }
    proxy_pass http://127.0.0.1:8545/;
    proxy_set_header Host $host;
    proxy_set_header Accept-Encoding "";
    sub_filter_once off;
    sub_filter '"/api/' '"/explorer/api/';
}

# EVM JSON-RPC for MetaMask and other wallets, under /evm-rpc.
location = /evm-rpc {
    limit_except POST OPTIONS { deny all; }
    proxy_pass http://127.0.0.1:8546;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 30s;
}
```

Serve both the explorer and `/evm-rpc` over trusted TLS (`https://`). MetaMask
rejects an HTTP RPC URL in `wallet_addEthereumChain`, and an HTTPS page cannot
call an HTTP RPC URL. Redirect HTTP requests for `/explorer/` and `/evm-rpc` to
the HTTPS host, and use `https://<host>/evm-rpc` as the wallet RPC URL. For a
host without a domain, a wildcard DNS name such as
`loveriver.93-127-143-110.sslip.io` resolves to the IP and can get a Let's
Encrypt certificate. Add `limit_req` on `/evm-rpc` as well; the node also
rate-limits EVM RPC calls per client IP.

MetaMask fields:

| Field | Value |
| --- | --- |
| Network name | Lover River Entangle |
| RPC URL | `https://<host>/evm-rpc` (direct loopback alternative: SSH tunnel to `127.0.0.1:8546`) |
| Chain ID | `7712` (`0x1e20`) |
| Symbol | `NIGHT` (wallets accept 1-6 characters; the chain currency is NIGHTOWL) |
| Decimals | 18 (wallet display; the chain stores 8) |
| Explorer | `https://<host>/explorer/` |

Without a proxy, use an SSH tunnel:

```bash
ssh -N -L 8546:127.0.0.1:8546 user@node-host
# RPC URL: http://127.0.0.1:8546
```

## Verify the follower

```bash
curl -s http://127.0.0.1:8545/api/status     # height, tip, peers, mempool
curl -s http://127.0.0.1:8545/api/peers      # connected peers
curl -s -X POST http://127.0.0.1:8546 \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
# {"jsonrpc":"2.0","id":1,"result":"0x1e20"}
```

The follower is synced when its height matches the seed within one block time
(15 seconds, or the configured `genesis.blockTimeMs`) and `peers` is at least 1.
Alert when the height stops advancing; `chain/scripts/chain-monitor.mjs` checks the
local node health.

## Limits

- P2P is plaintext, newline-delimited JSON with no encrypted transport. Run
  peers on a private network or tunnel them if that matters.
- There is no peer discovery and no light client. Every node holds the whole
  chain in memory and replays it at startup.
- `8545` and `8546` are unauthenticated; keep them on loopback or behind a
  reverse proxy that adds TLS, authentication or rate limits.
