# NIGHTOWL launch notes

- Chain id: `loveriver-entangle-1`
- Genesis hash: `000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942`
- Seed peer: **Pending.** This host is behind NAT; public TCP 20100 is not reachable. Run [Check the public peer port](#check-the-public-peer-port) from another host before you mark the seed live.
- Miner address: `flVCYn9kyxoysyZJZyWcjMYcjsin9fVzvrre`
- Block time: 15 seconds
- Genesis difficulty: 4,000,000
- Block reward: 1 NIGHTOWL, no halving
- Max supply: unlimited, no cap
- Starting supply: 99,989,999,900,010 NIGHTOWL: 9,999 wallets hold 9,999,999,990 NIGHTOWL each
- Fee wallet: `flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`
- Protocol fee: none before block 172,800; 0.66 NIGHTOWL from block 172,800
- Genesis time: 2026-12-12 12:00:00 UTC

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

## Check the public peer port

Run this check on a host that is not the seed. Use the public host name or IP that you will put in the Seed peer line.

```bash
export SEED_HOST="<seed-host>"
nc -vz -w 10 "$SEED_HOST" 20100
```

Expected result: `succeeded` or `Connected to <seed-host> 20100`.

If `nc` is not installed:

```bash
timeout 10 bash -c "</dev/tcp/$SEED_HOST/20100" && echo 'TCP 20100 is open'
```

On Windows:

```powershell
$SeedHost = "<seed-host>"
Test-NetConnection $SeedHost -Port 20100
```

Look for `TcpTestSucceeded : True`.

The seed peer is live only when this check passes from another host. If it times out, do not fill the Seed peer line and do not remove **Blocked** from Join. Check the host firewall, the provider firewall, and the NAT or tunnel.

## Fee wallet

The fee wallet address is set in `chain.config.json`, but the protocol fee is off until block 172,800. Before that height a transfer pays only the network fee, 0.001 NIGHTOWL by default.

From block 172,800 the fee is 0.66 NIGHTOWL. It splits 20% to the miner and 80% to this wallet. The address must stay set, because the fork needs it.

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

## Seed check

Checked from the clean main checkout at `6acca9a` on 2026-12-12 09:36 UTC.

```bash
curl -fsS http://127.0.0.1:8545/api/status
```

The API returned chain id `loveriver-entangle-1`, height `0`, genesis hash `000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942`, 9,999 accounts and 0 peers. `GET /api/mining` showed `"running": true` and the miner address above.

The node listens on `0.0.0.0:20100`. The host has no public inbound TCP route: an external TCP check to `15.204.250.114:20100` timed out.

## Join

**Blocked.** This host cannot accept public peers. Run the seed on a host with inbound TCP `20100`. The public peer check above must pass from another host before you replace this line with `<seed-host>:20100`.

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
