# Upgrade miners and RPC nodes before block 172,800

Status: Runbook. Run it before block 172,800.

## What must happen

Release `0.3.0` contains the own-currency fee rule. From block 172,800:

- A transfer pays its fee in the coin it transfers. ZPC pays in ZPC; each other
  genesis coin pays in that coin; native NIGHTOWL pays in NIGHTOWL.
- The minimum is `ceil(0.66 * 10^decimals)` of the coin (1 ZPC, 0.66 NIGHTOWL).
  The minimum goes to `fees.wallets.nightowl` in that coin.
- The excess above the minimum goes to the coin's own fee wallet in that coin.
  Native NIGHTOWL and EVM fees go in full to the NIGHTOWL fee wallet.
- The miner gets the block reward only. No address is exempt.

Every miner and every RPC node must run `0.3.0` before block 172,800. Upgrade
any other node that validates or relays blocks too. An old node (`0.2.0`) rejects
a version-2 block that carries a coin fee or the new policy hash. It can stop
following the chain.

Do not change the fork height. Config load requires `fees.wallets.nightowl` and
a fee wallet for every genesis coin, including `fees.wallets.zpc`
(`flVDRxtnQBehp3CtM4rewwfaUna317fZjDSX`), even when `fees.enabled` is false.
Fee-wallet keys are lowercased, and duplicate keys that differ only by case are
rejected. `CHAIN_FEES_WALLETS` merges its JSON entries into the file wallets by
lowercase asset code: matching entries are overridden and the other file wallets
stay in place. The policy hash changes with these fields.

The running node reports its version in `GET /api/status`. A node on `0.3.0`
reports `"version": "0.3.0"`. An old node reports `"version": "0.2.0"`.

## Timing and checkpoints

Read the height from a trusted node:

```bash
curl -fsS http://127.0.0.1:8545/api/status \
  | jq '{height, version, chainId, genesisHash}'
```

Blocks left = `172800 - height`. At the 15-second block target, 5,760 blocks is
about one day. Count down by height, not by the calendar. A slow block rate
gives more time. A fast block rate gives less time.

Baseline on 2026-12-24 14:12 UTC: height `654`, about 30 days to the fork.

| Height | Action |
| --- | --- |
| Before 160,000 | Merge the release. Fill the inventory. Upgrade one RPC node and one miner as canaries. |
| By 165,000 | Upgrade the remaining RPC nodes and non-mining nodes. |
| By 168,000 | Upgrade every miner. Run the full version check. This leaves about 20 hours of buffer. |
| 170,000 | Run the full check again. Stop code and config changes. |
| 172,800 | The fork starts. Watch every node follow the new version-2 blocks. |

If the height is already above 168,000, start now. Upgrade miners first.

## 1. Build the node inventory

List every host before you touch any server. Keep private host names out of git.

| Node name | Role | Platform and install | SSH target or API URL | Version and height before | Owner | Upgraded (UTC) | Check |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `<miner-1>` | Miner | Linux systemd | `ssh://deploy@<host>` | `0.2.0`, `<height>` | `<name>` | `<time>` | `<PASS/FAIL>` |
| `<miner-2>` | Miner | Windows task | `http://127.0.0.1:8545` on host | `0.2.0`, `<height>` | `<name>` | `<time>` | `<PASS/FAIL>` |
| `<rpc-1>` | RPC | Linux systemd | `ssh://deploy@<host>` | `0.2.0`, `<height>` | `<name>` | `<time>` | `<PASS/FAIL>` |
| `<rpc-2>` | RPC | Docker Compose | `http://127.0.0.1:8546` on host | `0.2.0`, `<height>` | `<name>` | `<time>` | `<PASS/FAIL>` |

For each node, record:

```bash
curl -fsS http://127.0.0.1:8545/api/status \
  | jq '{version, height, chainId, genesisHash}'
curl -fsS http://127.0.0.1:8545/api/mining | jq '.miner'
```

A miner shows `"running": true`. A follow-only RPC node shows
`"configured": false` and does not mine. Include every host that serves chain
RPC or produces blocks. Do not skip a node because it is not the seed.

## 2. Release gate

Do this once before the rollout:

1. Merge the own-currency fee change to `main`. The version must be `0.3.0`.
   Record the release commit as `<release-commit>`.
2. Check the chain config fee wallets:

   ```bash
   node -e 'const c=require("./chain/chain.config.json"); console.log(c.fees.wallets)'
   ```

   `nightowl` and `zpc` must both be valid `fl…` addresses. The other genesis
   coins need their own fee wallets before their transfers are valid after the
   fork. The version-2 policy hash commits to these addresses.

3. From a clean checkout of `<release-commit>`, run the release checks:

   ```bash
   cd chain
   npm ci --no-audit --no-fund
   node src/cli.ts version
   npm run typecheck
   node --test --test-concurrency=1 \
     test/nightowl-fork.test.ts \
     test/nightowl-fork-consecutive.test.ts \
     test/zpc.test.ts \
     test/coins.test.ts \
     test/coins-rpc.test.ts \
     test/mempool.test.ts \
     test/p2p.test.ts \
     test/rpc.test.ts \
     test/cli-send-fee.test.ts
   ```

   `node src/cli.ts version` must print `0.3.0`. All checks must pass.

4. Put `<release-commit>` on `origin/main`. Servers fetch `main` during the
   update.

## 3. Upgrade a Linux systemd node

Run this from a clean checkout on your workstation. It must be on `main` at
`<release-commit>`.

```bash
git fetch origin
git checkout main
git pull --ff-only
git rev-parse HEAD
./chain/deploy/deploy-remote.sh --branch main --no-push <user>@<host>
```

`--no-push` makes sure the command does not push anything. If your SSH key is
not in ssh-agent, add `--identity <key-file>`. Add `--port <port>` when SSH is
not on port 22. Add `--no-sudo` when you log in as root.

The update does these steps on the server:

- Fetches `origin/main` and checks it matches `<release-commit>`.
- Replaces the code and installs runtime packages.
- Keeps the wallet, data, env file and firewall rules.
- Restarts `loveriver-entangle`.
- Waits for `/health`.
- Restores the previous checkout if the health check fails.

If the workstation cannot reach the host, stream the release bootstrap instead:

```bash
git show <release-commit>:chain/deploy/bootstrap-vps.sh \
  | ssh <user>@<host> \
    "sudo env UPDATE_ONLY=1 BRANCH=main EXPECTED_COMMIT=<release-commit> bash -s"
```

Check the running version:

```bash
node chain/deploy/check-node-version.mjs ssh://<user>@<host>
```

If it fails, inspect the node:

```bash
ssh <user>@<host> 'systemctl is-active loveriver-entangle'
ssh <user>@<host> 'journalctl -u loveriver-entangle -n 80 --no-pager'
ssh <user>@<host> 'curl -fsS http://127.0.0.1:8545/api/status'
```

If the checkout is `0.3.0` but `/api/status` still reports `0.2.0`, the old
process is still running. Restart it and check again:

```bash
ssh <user>@<host> 'sudo systemctl restart loveriver-entangle'
node chain/deploy/check-node-version.mjs ssh://<user>@<host>
```

## 4. Upgrade a Windows node

The Windows update replaces `chain\start-node.cmd`. Read the old file first and
keep the same launch options.

```powershell
Get-Content C:\loveriver-entangle\chain\start-node.cmd
```

Record the peer list, the port numbers and whether the node mines. Then stop
the old node and confirm both ports are free:

```powershell
Stop-ScheduledTask -TaskName LoveriverEntangle -ErrorAction SilentlyContinue
Get-NetTCPConnection -State Listen -LocalPort 20100,8545 -ErrorAction SilentlyContinue
```

The second command must print nothing. If it prints a PID, stop that process
before you continue.

Run the installer from an elevated PowerShell on the node. It downloads
`main`, so `origin/main` must already contain `<release-commit>`.

```powershell
$script = "$env:TEMP\nightowl-install.ps1"
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/main/chain/deploy/windows/install-service.ps1" -OutFile $script -UseBasicParsing
powershell -ExecutionPolicy Bypass -File $script -Force <same options as before>
```

Pass the same options the node used before. The live seed is
`93.127.143.110:8443` (alternate `93.127.143.110:20100`). Both ports reach the
same seed node. Replace `<seed-host>` with the seed address. Examples:

- Miner with the seed peer: `-Force -Peers <seed-host>:8443`
- RPC-only node: `-Force -NoMine -Peers <seed-host>:8443`
- Custom ports: add `-P2PPort <n> -RpcPort <n>`
- Monthly fee burn task: add `-FeeBurnTask`

`-Force` keeps the data, miner key and fee key. It does not keep the old
`start-node.cmd`, so you must pass the same options again.

Check the running version on the node:

```powershell
Set-Location C:\loveriver-entangle\chain
node deploy\check-node-version.mjs http://127.0.0.1:8545
```

For a custom API port, use `http://127.0.0.1:<port>`. If SSH is available, you
can also check it from the rollout host with `ssh://<user>@<host>`. Run the
check on the node itself when SSH is closed.

## 5. Upgrade Docker Compose nodes

On the Docker host, update the checkout to `<release-commit>`, then rebuild and
recreate the services:

```bash
cd <checkout>
git fetch origin
git checkout main
git pull --ff-only
git rev-parse HEAD
docker compose -f chain/deploy/docker-compose.yml build --pull
docker compose -f chain/deploy/docker-compose.yml up -d
docker compose -f chain/deploy/docker-compose.yml ps
```

To avoid stopping every node at once, recreate and check one service at a time:

```bash
docker compose -f chain/deploy/docker-compose.yml up -d --no-deps node1
node chain/deploy/check-node-version.mjs http://127.0.0.1:8545
docker compose -f chain/deploy/docker-compose.yml up -d --no-deps node2
node chain/deploy/check-node-version.mjs http://127.0.0.1:8546
```

Use the service names and API ports from your inventory. For the example
Compose file, node1, node2 and node3 answer on ports 8545, 8546 and 8547 on
the host. If the Compose file is in another location, use that file and its
mapped ports.

## 6. Upgrade other installs

For a node that uses a custom unit, script or process manager:

1. Update its checkout to `<release-commit>`.
2. Run `npm ci --omit=dev --no-audit --no-fund` in `chain/`.
3. Restart only that node process.
4. Run the version check. Do not touch its wallet, data directory or config.

Do not wipe or resync the chain data for this upgrade. Do not copy another
node's `chain.config.json` or keys.

## 7. Check every node runs 0.3.0

Use `chain/deploy/check-node-version.mjs` on the rollout host. It reads
`/api/status` from each target and exits `0` only when every node passes.

- Use `http://...` for a local API or an SSH-forwarded API.
- Use `ssh://user@host` for a Linux node. It runs `curl` on the host against
  `http://127.0.0.1:8545`.
- Use `ssh://user@host:2222` for a custom SSH port.
- Use `--remote-url` if the SSH node's API is on another loopback port.
- Use `--expected-version` only when checking a later release.

Check all targets from the inventory:

```bash
set -o pipefail
node chain/deploy/check-node-version.mjs \
  http://127.0.0.1:8545 \
  ssh://deploy@<miner-2> \
  ssh://deploy@<miner-3> \
  ssh://deploy@<rpc-1> \
  ssh://deploy@<rpc-2> \
  | tee zpc-fork-version-check.txt
```

Expected lines look like this:

```text
PASS  ssh://deploy@<miner-2>  version=0.3.0  height=654  blocks_to_fork=172146
PASS  ssh://deploy@<rpc-1>    version=0.3.0  height=654  blocks_to_fork=172146

2/2 node(s) run version 0.3.0.
```

The check fails when a node:

- Does not answer.
- Reports a version other than `0.3.0`, including the old `0.2.0`.
- Reports a different chain id.
- Reports a different genesis hash.
- Does not report a block height.

A `FAIL` line is a blocker. Fix the node and run the check again. Keep the
output with the date and height as the upgrade record.

Also confirm the node roles:

```bash
curl -fsS http://127.0.0.1:8545/api/mining | jq '.miner'
```

Every miner must show `"running": true`. Every follow-only RPC node must show
`"configured": false`.

## 8. Watch the fork

At height 170,000, run the full version check again. Compare the heights. All
nodes must be at or near the same tip and must show connected peers.

At and after block 172,800:

- Every node must cross height 172,800 and keep advancing.
- Watch the logs for `invalid block`, `bad version` or `fee_below_minimum`.
- An old miner can build a version-1 block at the fork height. Other nodes
  reject it. Upgrade that miner immediately.
- A stalled RPC node below 172,800 is not ready. Stop it from serving RPC until
  it runs `0.3.0` and follows the chain again.

## Rollback rule

Before block 172,800, old and new code agree on version-1 blocks. A failed
health check can restore the previous checkout. Fix the node and finish the
upgrade before the fork.

After block 172,800, do not roll a node back to `0.2.0`. It will reject valid
version-2 blocks. Stop the node and restore `0.3.0` instead.

## Completion checklist

- [ ] Inventory lists every miner and every RPC node.
- [ ] Release `0.3.0` is on `origin/main` at `<release-commit>`.
- [ ] `chain.config.json` is unchanged.
- [ ] Release typecheck and fork tests pass.
- [ ] One canary RPC node and one canary miner pass the version check.
- [ ] Every Linux systemd node is updated and passes.
- [ ] Every Windows node is updated and passes.
- [ ] Every Docker Compose node is updated and passes.
- [ ] Every miner shows `miner.running: true`.
- [ ] Full check output shows `PASS` for every target, with the date and height saved.
- [ ] Full check is repeated at height 170,000 and after block 172,800.
- [ ] No miner or RPC node runs `0.2.0` at block 172,800.
