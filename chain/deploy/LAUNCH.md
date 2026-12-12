# NIGHTOWL launch notes

- Chain id: `loveriver-entangle-1`
- Genesis hash: `000008d9b9a17556651bb97d3cd726029a070c5b8b929a2f75c9bfe6bd306494`
- Seed peer: **Pending.** The bootstrap has not run. Do not join a closed port.
- Miner address: **Pending.** The bootstrap prints it. Do not copy a placeholder.
- Block time: 15 seconds
- Block reward: 1 NIGHTOWL, no halving
- Max supply: unlimited, no cap
- Fee wallet: `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`
- Transaction fee: 0.66 NIGHTOWL to the fee wallet
- Genesis time: 2026-12-01 00:00:00 UTC

## Ports

| Port | Use | Access |
| --- | --- | --- |
| 20100/tcp | Peer connections | Public |
| 8545/tcp | API and explorer | Loopback only |
| 8546/tcp | EVM JSON-RPC | Off |

## Fee wallet

The fee wallet is enabled in `chain.config.json`. Every NIGHTOWL transfer pays 0.66 NIGHTOWL to it. At block 172,800 the fee splits: 20% to the miner and 80% to this wallet.

The private key is not in the repo. It is at `chain/fee-wallets/nightowl.json` on the deploy machine. Copy it to `/var/lib/loveriver-entangle/fee-wallets/nightowl.json` on the server owned by `loveriver-entangle`, or the monthly burn cannot sign.

Set `fees.burnAddresses.nightowl` if you want the monthly burn to run. With no burn address, fees stay in the wallet.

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
