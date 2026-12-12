# NIGHTOWL launch notes

- Chain id: `loveriver-entangle-1`
- Genesis hash: `000008d9b9a17556651bb97d3cd726029a070c5b8b929a2f75c9bfe6bd306494`
- Seed peer: **Pending.** The bootstrap has not run. Do not join a closed port.
- Miner address: **Pending.** The bootstrap prints it. Do not copy a placeholder.
- Block time: 15 seconds
- Block reward: 1 NIGHTOWL, no halving
- Max supply: unlimited, no cap
- Starting supply: 0. No premine.
- Fee wallet: `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`
- Protocol fee: none before block 172,800; 0.66 NIGHTOWL from block 172,800
- Genesis time: 2026-12-01 00:00:00 UTC

## No premine

The first block creates no coins. The first NIGHTOWL comes from mining: 1 per block, no cap.

The 9,999 generated wallets are not in the public genesis. They hold 0 on this chain. Their funded local chain stays at `chain/keys/generated/chain-max` and is separate from the public chain.

The 9,999 keys still exist. They can receive coins later, by mining or by a transfer.

Every node must use this `chain.config.json`. A different file makes a different first block.

## Ports

| Port | Use | Access |
| --- | --- | --- |
| 20100/tcp | Peer connections | Public |
| 8545/tcp | API and explorer | Loopback only |
| 8546/tcp | EVM JSON-RPC | Off |

## Fee wallet

The fee wallet address is set in `chain.config.json`, but the protocol fee is off until block 172,800. Before that height a transfer pays only the network fee, 0.001 NIGHTOWL by default.

From block 172,800 the fee is 0.66 NIGHTOWL. It splits 20% to the miner and 80% to this wallet. The address must stay set, because the fork needs it.

The private key is at `chain/fee-wallets/nightowl.json` on the deploy machine. A copy is outside the repo at `~/nightowl-backups/2026-12-12/nightowl-fee-wallet.json`. Copy it to the server if the monthly burn should run.

## Install on Windows

Run in an elevated PowerShell on a Windows Server VPS:

```powershell
$script = "$env:TEMP\nightowl-install.ps1"
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/freebuff/50facd1f52b532d47537db79/chain/deploy/windows/install-service.ps1" -OutFile $script -UseBasicParsing
powershell -ExecutionPolicy Bypass -File $script -OpenFirewall
```

The script installs Node.js 24, creates the miner wallet, opens TCP `20100` in
Windows Firewall, and starts the node as the task `LoveriverEntangle`. The API
stays on `127.0.0.1:8545`.

Pass `-Peers <seed-host>:20100` after the seed peer is live. Full steps are in
`chain/deploy/windows/README.md`.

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
