# NIGHTOWL launch notes

- Chain id: `loveriver-entangle-1`
- Genesis hash: `00000068fa191006eb7d83d2c3076bb74d261958737a1f6bb73a4e6b352ebb4a`
- Seed peer: `93.127.143.110:8443` (alternate `93.127.143.110:20100`). Both ports reach the same seed node.
- Miner address: `flVKtZaNsNpP6KYb2p1t5gd8brAwocRguTzY` (from `/api/mining`).
- Block time: 15 seconds
- Genesis difficulty: 4,000,000
- Block reward: 1 NIGHTOWL, no halving
- NIGHTOWL max supply: unlimited, no cap
- Starting supply: 99,989,999,900,010 NIGHTOWL: 9,999 wallets hold 9,999,999,990 NIGHTOWL each
- ZPC supply: 705,005,658 ZPC: 733 wallets hold the ZipCoin (ZPC) genesis allocations
- ZPC details: 0 decimals (one unit is one ZPC), max supply `1000000000` ZPC, no mining reward
- NIGHTOWL fee wallet: `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`
- ZPC fee wallet: `flVDRxtnQBehp3CtM4rewwfaUna317fZjDSX`
- Protocol fee: on. Before block 172,800 each transfer pays the network fee (0.001 NIGHTOWL by default) plus a 0.66 NIGHTOWL surcharge to the NIGHTOWL fee wallet. From block 172,800 each transfer pays in its own coin: the coin minimum (`0.66 NIGHTOWL` or `ceil(0.66 * 10^decimals)` of the coin) goes to the NIGHTOWL fee wallet, and the excess goes to that coin's fee wallet.
- Genesis time: 2026-12-12 12:00:00 UTC

## CI status

Main CI failed in the Tatum tests. Fixed in v0.1.1.
The chain tests and Windows installer checks pass when run directly.

## Starting balances

The first block credits 9,999 addresses with 9,999,999,990 NIGHTOWL each. The total is 99,989,999,900,010 NIGHTOWL.

The first block also credits 733 addresses with ZPC (ZipCoin). The total is 705,005,658 ZPC. ZPC has 0 decimals, so one unit is one whole ZPC. Its `maxSupply` is `1000000000` ZPC. Mining pays NIGHTOWL only; no ZPC is minted after genesis.

The NIGHTOWL addresses are in `chain.config.json`. The private keys are in `chain/keys/generated/users/` on the deploy machine. They are not in git. The ZPC allocations are in the same file under `genesis.coins`. Imported ZPC owners hold their own 0x keys; see `chain/docs/imported-zpc-transfer.md` and `chain/docs/zpc-supply.md`.

Back up the keys. Anyone with a key controls that balance.

These coins are part of the genesis. Do not remove the allocations and do not replace `chain.config.json` after the first block. A different file makes a different first block and leaves these balances behind.

Mining adds 1 NIGHTOWL per block. There is no cap.

Every node must use this `chain.config.json`.

## Ports

| Port | Use | Access |
| --- | --- | --- |
| 20100/tcp | Peer connections (default node port) | Public |
| 8443/tcp | Peer connections (host port mapped to node 20100) | Public |
| 8545/tcp | API and explorer | Loopback only |
| 8546/tcp | EVM JSON-RPC | Off |

The live seed accepts peers on both TCP `8443` and TCP `20100`. Use `8443`
on networks that allow only common web ports. The node still listens on TCP
`20100` inside the container.

## Live seed check

On 2026-12-25, `node chain/deploy/check-node-version.mjs https://loveriver.93-127-143-110.sslip.io/explorer` passed: version `0.3.0`, chain id `loveriver-entangle-1`, matching genesis hash and a rising height (5636 at the check; 167,164 blocks to the fork). The public read-only status is `https://loveriver.93-127-143-110.sslip.io/explorer/api/status`.

## Seed host commands (release v0.3.0)

Do not run the start command until the preflight passes. Do not start a public
node on a host without an inbound TCP `20100` route. The live Docker seed maps
public TCP `8443` and TCP `20100` to node TCP `20100`. The bare-host steps below
listen directly on `20100`.

### 1. Clean checkout

```bash
git clone https://github.com/emeraldjewels4-rgb/fiatlord.git
cd fiatlord
git checkout main
git pull --ff-only
cd chain
npm ci --omit=dev --no-audit --no-fund
node --version   # must be 24 or newer
```

### 2. Firewall

```bash
sudo ufw default deny incoming
sudo ufw allow 22/tcp
sudo ufw allow 20100/tcp
sudo ufw deny 8545/tcp
sudo ufw --force enable
sudo ufw status
```

Open TCP `20100` in the VPS provider firewall. Do not open TCP `8545`. If
the host uses nftables or iptables instead of ufw, add the same TCP `20100`
allow rule there and leave `8545` closed.

### 3. Miner

```bash
sudo install -d -m 0750 -o loveriver-entangle -g loveriver-entangle /etc/loveriver-entangle /var/lib/loveriver-entangle
sudo -u loveriver-entangle node /opt/loveriver-entangle/chain/src/cli.ts wallet new \
  --out /etc/loveriver-entangle/miner.json --label seed
sudo chmod 600 /etc/loveriver-entangle/miner.json
sudo -u loveriver-entangle node /opt/loveriver-entangle/chain/src/cli.ts wallet show \
  --key /etc/loveriver-entangle/miner.json
```

Back up the miner key. Do not commit it. The address printed here is the value
for the `Miner address` line after the node starts.

### 4. Preflight (no node start, no API check)

```bash
sudo MINER_KEY=/etc/loveriver-entangle/miner.json \
  bash /opt/loveriver-entangle/chain/deploy/seed-preflight.sh
```

It checks that the chain files report version `0.3.0`, the 12:00 genesis hash,
Node.js 24, the miner key, free ports and firewall visibility. Run it from this
checkout; do not copy it into an older checkout. It does not check a running
API. It fails if TCP `20100` or `8545` is in use, so stop any old node first. A
pass covers the host only; the node is not started or checked. Fix every `FAIL`
line. The cloud firewall must be checked separately.

### 5. Start the seed

```bash
sudo -u loveriver-entangle env \
  CHAIN_DATA_DIR=/var/lib/loveriver-entangle \
  CHAIN_RPC_HOST=127.0.0.1 \
  CHAIN_MINE=1 \
  CHAIN_MINER_KEY=/etc/loveriver-entangle/miner.json \
  /usr/bin/node /opt/loveriver-entangle/chain/src/cli.ts mine \
  --key /etc/loveriver-entangle/miner.json
```

This command listens on public TCP `20100`. The API stays on
`127.0.0.1:8545`. Do not start it until the preflight passes.

### 6. API and mining check (post-start)

Run this only after step 5 starts the node from this checkout. This is the
only mode that reads the running API and mining state.

```bash
sudo MINER_KEY=/etc/loveriver-entangle/miner.json \
  bash /opt/loveriver-entangle/chain/deploy/seed-preflight.sh --post-start
```

Expected: chain id `loveriver-entangle-1`, genesis hash `00000068…`, a rising
height and `miner.running: true`. You can also inspect the raw responses:

```bash
curl -fsS http://127.0.0.1:8545/api/status | jq '{chainId,height,genesisHash,peers}'
curl -fsS http://127.0.0.1:8545/api/mining | jq '{miner,chain}'
```

Fill the seed peer as `<public-ip>:8443` (or `<public-ip>:20100` if that port is
open), the miner address from `/api/mining`,
and the API result in this file only after these commands answer.

## Fee wallet

The shipped `chain.config.json` turns the protocol fee on (`fees.enabled: true`) and sets the NIGHTOWL and ZPC fee wallets. Before block 172,800 each transfer pays the network fee (0.001 NIGHTOWL by default) to the miner plus a 0.66 NIGHTOWL surcharge to the NIGHTOWL fee wallet. A transfer in another genesis coin pays the network fee and surcharge in NIGHTOWL, and the amount in that coin.

Config load always requires `fees.wallets.nightowl` and a fee wallet for every genesis coin, including `fees.wallets.zpc`, even when the legacy fee switch is off. Fee-wallet keys are lowercased, and duplicate keys that differ only by case are rejected. `CHAIN_FEES_WALLETS` merges its JSON entries into the wallets from `chain.config.json` by lowercase asset code: matching entries are overridden and the other file wallets stay in place. Setting `fees.enabled` to false or `CHAIN_FEES_ENABLED=0` turns the legacy surcharge off before the fork, but the required wallets must still be present.

From block 172,800 each transfer pays its fee in the coin it transfers. Native NIGHTOWL has a 0.66 NIGHTOWL minimum; ZPC has a 1 ZPC minimum (ZPC has 0 decimals); every other genesis coin uses `ceil(0.66 * 10^decimals)` of that coin. The minimum goes to the NIGHTOWL fee wallet in that coin. The excess above the minimum goes to the coin's own fee wallet in that coin. For example, a 3 ZPC fee sends 1 ZPC to the NIGHTOWL fee wallet and 2 ZPC to the ZPC fee wallet. Native and EVM fees go in full to the NIGHTOWL fee wallet. No address is exempt, and the miner gets the block reward only.

Both `fees.wallets.nightowl` and `fees.wallets.zpc` must stay set, because the fork policy commits to them, even when fees are disabled before the fork.

Every miner and RPC node must run release `0.3.0` before block 172,800. See `chain/docs/zpc-fee-fork-upgrade.md` for the upgrade steps and the per-node version check.

Rehearse the fee rules from `chain/` with `node scripts/rehearse-fee-switch.ts`. It uses throwaway test chains and fee wallets and leaves `chain/chain.config.json` unchanged.

The private key is at `chain/fee-wallets/nightowl.json` on the deploy machine. A copy is outside the repo at `~/nightowl-backups/2026-12-12/nightowl-fee-wallet.json`. Copy it to the server if the monthly burn should run.

On Windows, pass `-FeeBurnTask` to add the monthly task. The burn deletes the fee key after a confirmed transfer.

## Install on Windows

Stop the old node first. The installer refuses to start when TCP `20100` or `8545` is already in use, so an old process cannot make the launch look ready.

```powershell
Stop-ScheduledTask -TaskName LoveriverEntangle -ErrorAction SilentlyContinue
Get-NetTCPConnection -State Listen -LocalPort 20100,8545 -ErrorAction SilentlyContinue
```

The second command must print nothing. If it prints a PID, stop that process before you continue.

Run in an elevated PowerShell on a Windows Server VPS:

```powershell
$script = "$env:TEMP\nightowl-install.ps1"
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/main/chain/deploy/windows/install-service.ps1" -OutFile $script -UseBasicParsing
powershell -ExecutionPolicy Bypass -File $script -OpenFirewall
```

To check the server first, add `-Check`. It changes nothing, fails when TCP `20100` or `8545` is in use, and exits 0 only when the host is ready.

The script installs Node.js 24, creates the miner wallet, opens TCP `20100` in
Windows Firewall, and starts the node as the task `LoveriverEntangle`. The API
stays on `127.0.0.1:8545`.

Pass `-Peers <seed-host>:8443` after the seed peer is live. Full steps are in
`chain/deploy/windows/README.md`.

## Join

The seed peer is `93.127.143.110:8443` (alternate `93.127.143.110:20100`). Both ports reach the seed node. Replace `<seed-host>` with the seed address.

```bash
curl -fsSL https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/main/chain/deploy/bootstrap-vps.sh | REPO_URL=https://github.com/emeraldjewels4-rgb/fiatlord.git BRANCH=main MINER=0 PEERS=<seed-host>:8443 bash
```

From source:

```bash
cd chain
CHAIN_P2P_PEERS=<seed-host>:8443 CHAIN_MINE=0 npx tsx src/cli.ts node
```

## Check a node

The API stays on loopback. Run this on the seed host, or use an SSH tunnel to loopback port 8545.

```bash
curl -s http://127.0.0.1:8545/api/status
```
