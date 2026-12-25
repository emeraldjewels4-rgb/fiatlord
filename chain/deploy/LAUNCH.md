# NIGHTOWL launch notes

- Chain id: `loveriver-entangle-1`
- Genesis hash: `0000011237b8472ff38448c6a3527f18f6aa2a2d16ccd005a1c274a109eed491`
- Seed peer: **Pending.** The bootstrap has not run. Do not join a closed port.
- Miner address: **Pending.** The bootstrap prints it. Do not copy a placeholder.
- Block time: 15 seconds
- Genesis difficulty: 4,000,000
- Block reward: 1 NIGHTOWL, no halving
- Max supply: unlimited, no cap
- Starting supply: 99,989,999,900,010 NIGHTOWL: 9,999 wallets hold 9,999,999,990 NIGHTOWL each
- Fee wallet: `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`
- Protocol fee: 0.66 NIGHTOWL surcharge before block 172,800 when enabled; from block 172,800, at least 0.66 NIGHTOWL split 20% miner / 80% fee wallet
- Genesis time: 2026-12-12 12:00:00 UTC

## CI status

Main CI failed in the Tatum tests. Fixed in v0.1.1.
The chain tests and Windows installer checks pass when run directly.

## Starting balances

The first block credits 9,999 addresses with 9,999,999,990 NIGHTOWL each. The total is 99,989,999,900,010 NIGHTOWL.

The addresses are in `chain.config.json`. The private keys are in `chain/keys/generated/users/` on the deploy machine. They are not in git.

Back up the keys. Anyone with a key controls that balance.

These coins are part of the genesis. Do not remove the allocations and do not replace `chain.config.json` after the first block. A different file makes a different first block and leaves these balances behind.

Mining adds 1 NIGHTOWL per block. There is no cap.

Every node must use this `chain.config.json`.

## Ports

| Port | Use | Access |
| --- | --- | --- |
| 20100/tcp | Peer connections | Public |
| 8545/tcp | API and explorer | Loopback only |
| 8546/tcp | EVM JSON-RPC | Off |

## Seed host commands (current main)

Do not run the start command until the preflight passes. Do not start a public
node on a host without an inbound TCP `20100` route.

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

It checks that the checkout is on `main`, the 12:00 genesis hash, Node.js 24,
the miner key, free ports and firewall visibility. Run it from this checkout;
do not copy it into an older checkout. It does not check a running API. It
fails if TCP `20100` or `8545` is in use, so stop any old node first. A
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

Expected: chain id `loveriver-entangle-1`, genesis hash `000002b0…`, a rising
height and `miner.running: true`. You can also inspect the raw responses:

```bash
curl -fsS http://127.0.0.1:8545/api/status | jq '{chainId,height,genesisHash,peers}'
curl -fsS http://127.0.0.1:8545/api/mining | jq '{miner,chain}'
```

Fill the seed peer as `<public-ip>:20100`, the miner address from `/api/mining`,
and the API result in this file only after these commands answer.

## Fee wallet

The fee wallet address is set in `chain.config.json` and fees are on. Before block 172,800 a transfer pays the network fee, 0.001 NIGHTOWL by default, plus the 0.66 NIGHTOWL protocol surcharge to this wallet.

From block 172,800 the transaction fee must be at least 0.66 NIGHTOWL. It splits 20% to the miner and 80% to this wallet, with the treasury share floored and the miner taking the remainder. The address must stay set, because the fork needs it.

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

Pass `-Peers <seed-host>:20100` after the seed peer is live. Full steps are in
`chain/deploy/windows/README.md`.

## Join

**Pending.** Wait until the seed peer line above gives a live address. Replace `<seed-host>` with that address.

```bash
curl -fsSL https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/main/chain/deploy/bootstrap-vps.sh | REPO_URL=https://github.com/emeraldjewels4-rgb/fiatlord.git BRANCH=main MINER=0 PEERS=<seed-host>:20100 bash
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
