# NIGHTOWL launch notes

- Chain id: `loveriver-entangle-1`
- Genesis hash: `000008d9b9a17556651bb97d3cd726029a070c5b8b929a2f75c9bfe6bd306494`
- Seed peer: **Pending.** The bootstrap has not run. Do not join a closed port.
- Miner address: **Pending.** The bootstrap prints it. Do not copy a placeholder.
- Block time: 15 seconds
- Block reward: 1 NIGHTOWL, no halving
- Max supply: unlimited, no cap
- Genesis time: 2026-12-01 00:00:00 UTC

## Ports

| Port | Use | Access |
| --- | --- | --- |
| 20100/tcp | Peer connections | Public |
| 8545/tcp | API and explorer | Loopback only |
| 8546/tcp | EVM JSON-RPC | Off |

## Before block 172,800

The chain needs a NIGHTOWL fee wallet from block 172,800. Set `fees.wallets.nightowl` before that height, or the chain refuses new blocks. At 15 seconds per block this is about 30 days after the first block. Create one with:

```bash
cd /opt/loveriver-entangle/chain
sudo -u loveriver-entangle node src/cli.ts fee-wallet new --asset nightowl
```

Then put the printed address in `CHAIN_FEES_WALLETS` in `/etc/loveriver-entangle.env` and restart the node.

## Join

**Pending.** Wait until the seed peer line above gives a live address. Replace `<seed-host>` with that address.

```bash
curl -fsSL https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/freebuff/50facd1f52b532d47537db79/chain/deploy/bootstrap-vps.sh | REPO_URL=https://github.com/emeraldjewels4-rgb/fiatlord.git BRANCH=freebuff/50facd1f52b532d47537db79 MINER=0 PEERS=<seed-host>:20100 bash
```

From source:

```bash
cd chain
CHAIN_P2P_PEERS=<seed-host>:20100 CHAIN_MINE=0 npx tsx src/cli.ts node
```

## Check a node

**Pending.** The API answers after the bootstrap runs.

```bash
curl -s http://127.0.0.1:8545/api/status
```
