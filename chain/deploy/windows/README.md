# Windows Server install

## Entangle only

The current Windows installer, watchdog and backup task support **only** the
Entangle profile (`loveriver-entangle-1`). They refuse Ember, Tide or any other
profile with a clear error before installing or changing anything. Use the
Linux profile templates and `chain/deploy/render-profile.sh` for Ember and Tide
until a profile-aware Windows release lands.

Run the NIGHTOWL node on Windows Server 2019, 2022 or 2025. The node runs as an
at-startup scheduled task under `SYSTEM`. No Docker and no WSL are needed.

## Requirements

- Windows Server with PowerShell 5.1 or newer.
- An administrator account.
- Internet access during install.
- TCP `20100` open in the VPS provider firewall. The script opens Windows
  Firewall only when you pass `-OpenFirewall`.

## Check before you install

`-Check` tests the server and the chain config: the installed config if it exists, otherwise the branch config. It checks the fixed SHA-256 and the figures above. It installs nothing and changes no task, firewall rule or file.

```powershell
powershell -ExecutionPolicy Bypass -File $script -Check
```

It checks:

- Administrator rights.
- Node.js 24. It does not install it.
- At least 1 GB free on the install drive and the system drive.
- TCP `20100` and `8545` are not in use. The installer itself stops with an error when either port is busy.
- `chain.config.json`: fixed SHA-256 `c1ccdc459df95cd0a9527855f4bff8025f579837c8b11e152765d93206294474`, chain id, 9,999 unique wallets at 9,999,999,990 NIGHTOWL each, total 99,989,999,900,010 NIGHTOWL, no supply cap (`maxSupply` is null), fees on and fee wallets for NIGHTOWL and ZPC.
- `tar.exe` when you also pass `-BackupTask`; Windows Server 2019 and newer ships it.

It reads `InstallDir\chain\chain.config.json` if that file exists. Otherwise it reads the config from the branch. The SHA-256 must match the fixed value before the installer copies the chain.

Each line prints `PASS` or `FAIL`. Exit code 0 means ready. Exit code 1 means a check failed; fix it and run again.

## Stop the old node first

The installer will not start while TCP `20100` or `8545` is in use. Stop the old node first, or the installer may see the old API and report a false success.

```powershell
Stop-ScheduledTask -TaskName LoveriverEntangle -ErrorAction SilentlyContinue
Get-NetTCPConnection -State Listen -LocalPort 20100,8545 -ErrorAction SilentlyContinue
```

The second command must print nothing before you continue. If it prints a PID, stop that process or ask the operator who owns it to stop it.

## Install

Open an elevated PowerShell window and run:

```powershell
$script = "$env:TEMP\nightowl-install.ps1"
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/main/chain/deploy/windows/install-service.ps1" -OutFile $script -UseBasicParsing
powershell -ExecutionPolicy Bypass -File $script -OpenFirewall
```

The script:

1. Installs Node.js 24 if it is missing.
2. Downloads branch `main` and checks the fixed SHA-256 of `chain.config.json`.
3. Copies the chain code to `C:\loveriver-entangle\chain` and checks the installed config SHA-256 again.
4. Creates the data folder `C:\ProgramData\loveriver-entangle`.
5. Installs the chain dependencies with `npm ci`.
6. Creates the miner wallet at `C:\ProgramData\loveriver-entangle\miner.json`.
7. Writes `chain\start-node.cmd` with the node settings.
8. Starts the node once and checks the API. If it fails, no task is registered.
9. Registers the task `LoveriverEntangle`, the watchdog task
   `LoveriverEntangleWatchdog`, turns off sleep on AC power, and starts the node
   task.
10. Waits for the API and prints the chain id, height, genesis hash and miner
   address.
11. Adds the monthly fee-burn task when you pass `-FeeBurnTask`.
12. Adds the daily encrypted backup task and restore check when you pass
    `-BackupTask`, with a masked passphrase prompt.

### Packaged Install.exe options

Run `Install.exe` from Command Prompt or PowerShell in the unzipped folder to pass options:

```powershell
.\Install.exe --peers 93.127.143.110:20100
.\Install.exe --fee-burn-task
.\Install.exe --fee-wallet-key C:\keys\nightowl.json --fee-burn-task
.\Install.exe --peers 93.127.143.110:20100,203.0.113.5:20100 --fee-wallet-key C:\keys\nightowl.json --fee-burn-task
.\Install.exe --backup-task --backup-dir D:\nightowl-backups --backup-keep 14
.\Install.exe --fee-wallet-key C:\keys\nightowl.json --fee-burn-task --backup-task
.\Install.exe --no-mine --peers 93.127.143.110:20100
```

`--peers` passes comma-separated `host:port` seed peers to `-Peers` in
`install-service.ps1`. `--fee-wallet-key` passes a path to `nightowl.json` as
`-FeeWalletKey`; the script copies it to
`C:\ProgramData\loveriver-entangle\fee-wallets\nightowl.json` and checks that
its address matches the fee wallet in `chain.config.json`. `--fee-burn-task`
passes `-FeeBurnTask`. `--backup-task` passes `-BackupTask`; the installer asks
for the backup passphrase in a masked prompt. `--backup-dir` passes
`-BackupDir` (default `C:\ProgramData\loveriver-entangle-backups`) and
`--backup-keep` passes `-BackupKeep` (1-3650, default 14). There is no
passphrase option: it is never accepted as an argument. `--no-mine` passes
`-NoMine` for a node that follows the chain and does not mine. The launcher
also always passes `-OpenFirewall` and uses the packaged local chain source.

## Options

| Option | Default | Use |
| --- | --- | --- |
| `-Branch` | `main` | Branch to install when no local source is present |
| `-SourceRoot` | auto | Parent folder of `chain`; the packaged installer sets this |
| `-InstallDir` | `C:\loveriver-entangle` | Code folder |
| `-DataDir` | `C:\ProgramData\loveriver-entangle` | Data and keys |
| `-P2PPort` | `20100` | Public peer port |
| `-RpcPort` | `8545` | Loopback API port |
| `-NoMine` | off | Follow only, do not mine |
| `-OpenFirewall` | off | Add the Windows Firewall rule |
| `-Peers` | empty | Comma-separated `host:port` seed peers |
| `-FeeWalletKey` | empty | Path to `nightowl.json` for the fee wallet |
| `-FeeBurnTask` | off | Add the monthly fee-wallet burn task |
| `-FeeBurnEvmRpc` | `https://robinhood-mainnet.gateway.tatum.io` | EVM JSON-RPC endpoint for EVM fee-wallet burns |
| `-BackupTask` | off | Add the daily encrypted backup task and restore check |
| `-BackupDir` | `C:\ProgramData\loveriver-entangle-backups` | Folder for encrypted backups; must be outside `-DataDir` |
| `-BackupKeep` | `14` | Number of daily backups to keep (1-3650) |
| `-BackupPassphraseStdin` | off | Read the backup passphrase from redirected stdin for automation; used only with `-BackupTask` |
| `-Force` | off | Replace the code folder, keep data and keys |
| `-Check` | off | Run the checks and exit; changes nothing |

Example with a seed peer:

```powershell
powershell -ExecutionPolicy Bypass -File $script -OpenFirewall -Peers 93.127.143.110:8443
```

## Check the node

```powershell
Invoke-RestMethod http://127.0.0.1:8545/api/status
Get-ScheduledTaskInfo -TaskName LoveriverEntangle
Get-Content C:\ProgramData\loveriver-entangle\logs\node.log -Tail 50
```

The API is on loopback only. To read it from another machine, use an SSH tunnel
or a firewall rule for `127.0.0.1`. Do not expose port `8545` to the internet.

## Publish the explorer, wallet RPC and hub over HTTPS

The installer keeps the chain API on `127.0.0.1:8545`. It does not start the
hub server and does not turn on the wallet (EVM) JSON-RPC. Do not expose ports
`8545`, `8546` or `8700` to the internet. Publish each service through one TLS
reverse proxy on port `443`.

You need:

- One DNS name for each public service, for example `explorer.example.com`,
  `rpc.example.com` and `hub.example.com`. Each A record must point at the
  server's public IP address.
- TCP `80` and `443` open in Windows Firewall and in the VPS provider
  firewall. The proxy uses port `80` to get and renew TLS certificates.

### Start the hub server

The hub server is a read-only HTTP service. It serves the unified data hub
snapshot. It does not need the chain node, and it cannot sign, send or change
anything. Create `C:\loveriver-entangle\chain\start-hub.cmd`:

```bat
@echo off
cd /d "C:\loveriver-entangle\chain"
"C:\Program Files\nodejs\node.exe" src\cli.ts hub-server --host 127.0.0.1 --port 8700 >> "C:\ProgramData\loveriver-entangle\logs\hub.log" 2>&1
```

Register it as an at-startup task under `SYSTEM`, in an elevated PowerShell:

```powershell
$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"C:\loveriver-entangle\chain\start-hub.cmd`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
Register-ScheduledTask -TaskName LoveriverEntangleHub -Action $action -Trigger $trigger -Principal $principal -Settings $settings
Start-ScheduledTask -TaskName LoveriverEntangleHub
Invoke-RestMethod http://127.0.0.1:8700/api/hub/health
```

The hub routes are:

- `GET /api/hub`: the full snapshot.
- `GET /api/hub/health`: health and latency per source, without source data.
- `GET /api/hub/markets`: Bisq markets from the cached snapshot.
- `GET /api/hub/health/:source` and `GET /api/hub/sources/:source`: one source.
  Add `?fresh=1` to capture that source live.

Set `HUB_API_URL` to the public origin, for example `https://hub.example.com`,
with no path. Set it in `wrangler.jsonc` or in the site Variables. The
dashboard reads `${HUB_API_URL}/api/hub` from that origin.

### Turn on the wallet (EVM) JSON-RPC

The wallet JSON-RPC endpoint is off in `chain.config.json` (`evm.enabled` is
false), and the installer does not add it to `start-node.cmd`. Edit
`C:\loveriver-entangle\chain\start-node.cmd` and add these lines before the
`node.exe` line:

```bat
set "CHAIN_EVM_RPC_ENABLED=1"
set "CHAIN_EVM_RPC_HOST=127.0.0.1"
set "CHAIN_EVM_RPC_PORT=8546"
```

Leave `CHAIN_RPC_HOST` at `127.0.0.1` and `CHAIN_RPC_MINE` at `0`. The chain ID
is `7712` (`evm.chainId` in `chain.config.json`). Set `CHAIN_EVM_CHAIN_ID`
only before you publish the endpoint. Do not change the ID after wallets have
added the network. Then restart the node task:

```powershell
Stop-ScheduledTask -TaskName LoveriverEntangle
Start-ScheduledTask -TaskName LoveriverEntangle
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8546 -ContentType application/json -Body '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}'
```

The last command must print `result: 0x1e20` (7712). The endpoint reads
balances, nonces, blocks, transactions and receipts at any time. It accepts a
plain NIGHTOWL transfer from the version-3 height (`345,600`).

An update with `-Force` rewrites `start-node.cmd`. Add the three `CHAIN_EVM_*`
lines again after an update.

### Put the TLS reverse proxy in front

The steps below use Caddy. IIS with Application Request Routing works too.
Download the Windows amd64 build from <https://caddyserver.com/download> and
put `caddy.exe` at `C:\caddy\caddy.exe`.

Create `C:\caddy\Caddyfile` with one site per service:

```text
explorer.example.com {
	reverse_proxy 127.0.0.1:8545
}

rpc.example.com {
	reverse_proxy 127.0.0.1:8546
}

hub.example.com {
	reverse_proxy 127.0.0.1:8700
}
```

Replace the example host names with your DNS names. Open the proxy ports in
Windows Firewall, check the file, and register the proxy as a task:

```powershell
New-NetFirewallRule -DisplayName "HTTPS 443" -Direction Inbound -Protocol TCP -LocalPort 443 -Action Allow
New-NetFirewallRule -DisplayName "HTTP 80" -Direction Inbound -Protocol TCP -LocalPort 80 -Action Allow
C:\caddy\caddy.exe validate --config C:\caddy\Caddyfile --adapter caddyfile
$action = New-ScheduledTaskAction -Execute "C:\caddy\caddy.exe" -Argument "run --config C:\caddy\Caddyfile --adapter caddyfile" -WorkingDirectory "C:\caddy"
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0)
Register-ScheduledTask -TaskName LoveriverEntangleProxy -Action $action -Trigger $trigger -Principal $principal -Settings $settings
Start-ScheduledTask -TaskName LoveriverEntangleProxy
```

Caddy gets and renews the TLS certificates by itself. It needs the DNS records
and port `80` and `443` open before the first run.

### Check the public endpoints

```powershell
Invoke-RestMethod https://explorer.example.com/api/status
Invoke-RestMethod https://hub.example.com/api/hub/health
Invoke-RestMethod -Method Post -Uri https://rpc.example.com -ContentType application/json -Body '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}'
```

The explorer must show the chain id `loveriver-entangle-1`. The hub health
must answer with `asOf` and one entry per source. The RPC must print
`result: 0x1e20`.

The API, the wallet JSON-RPC and the hub are unauthenticated. Put
authentication, an IP allowlist or rate limiting at the proxy for any route
that should not be open to everyone. Do not add inbound firewall rules for
ports `8545`, `8546` or `8700`.

### Add the network to a wallet

| Wallet field | Value |
| --- | --- |
| Network name | Lover River Entangle |
| RPC URL | `https://rpc.example.com` |
| Chain ID | `7712` (`evm.chainId`; change it only before you publish) |
| Symbol | NIGHTOWL |
| Decimals | 18 (wallet display; the chain stores 8) |
| Explorer | `https://explorer.example.com/` |

## Watchdog and always-on settings

The installer turns off sleep and hibernate on AC power and registers the task
`LoveriverEntangleWatchdog`. It runs every 5 minutes as `SYSTEM`, has a 4-minute
time limit and does not start a second copy while one is still running. It
writes to `C:\ProgramData\loveriver-entangle\logs\watchdog.log` and keeps its
timer and restart history in
`C:\ProgramData\loveriver-entangle\watchdog-state.json`.

Exit code 0 means the node is healthy or a restart was handled. Exit code 1
means a fault needs attention. Read `logs\watchdog.log` and
`Get-ScheduledTaskInfo -TaskName LoveriverEntangleWatchdog` when you check the
node.

### What each run checks

- **Chain config.** The installed `C:\loveriver-entangle\chain\chain.config.json`
  must have SHA-256
  `c1ccdc459df95cd0a9527855f4bff8025f579837c8b11e152765d93206294474`. That hash
  pins the file and its genesis hash, including the 9,999 starting wallets at
  9,999,999,990 NIGHTOWL each and `genesis.maxSupply: null`. A missing file logs
  `ALERT chain config check failed`; a different hash logs
  `ALERT chain config mismatch`. Both exit 1 and do not restart the node.
- **Chain identity.** `/api/status` must report chain id
  `loveriver-entangle-1` and genesis hash
  `00000068fa191006eb7d83d2c3076bb74d261958737a1f6bb73a4e6b352ebb4a`. A mismatch
  logs `ALERT chain mismatch` and exits 1. The watchdog does not restart a node
  on the wrong chain, because a restart cannot fix it.
- **API.** `http://127.0.0.1:8545/api/status` must answer in 5 seconds with a
  valid height. No answer or no valid height triggers a restart.
- **Stall, with peers and mining.** The watchdog reads `/api/peers` and
  `/api/mining` too. If a peer reports a higher height than this node, the node
  is behind and must catch up: 15 minutes at the same height triggers a
  restart, even when the local miner is running. If no peer is ahead and the
  local miner is running, height may stay flat for up to 60 minutes while the
  miner works; the watchdog logs a waiting line after 15 minutes and restarts
  after 60. If no peer is ahead and mining is off, flat height is not a node
  fault: after 15 minutes it logs `OK no stall`, resets the timer and does not
  restart. When there are also no peers, it logs `ALERT isolated` and exits 1
  instead.
- **Disk space.** The watchdog checks free space on the drive that holds the
  data folder. Less than 1 GB free logs `ALERT low disk space` and exits 1. A
  check that cannot read the drive logs a warning and does not restart the
  node.

### Restart cleanup

Before the watchdog restarts the node task it:

1. Stops `LoveriverEntangle` and waits 2 seconds.
2. Stops leftover `node.exe` processes whose command line runs `src\cli.ts node`.
3. Waits up to 10 seconds for TCP `8545` and TCP `20100` to be free. A node
   process still holding a port is stopped. A port held by any other program
   aborts the restart with `ALERT restart aborted` and exit 1; the watchdog
   never stops another program.
4. Rotates `node.log` if it is at least 20 MB.
5. Starts `LoveriverEntangle` and waits up to 30 seconds for `/api/status` to
   answer with the expected chain id and genesis hash. A timeout or a wrong
   chain logs an alert and exits 1.

### Restart limits and backoff

The watchdog makes at most 3 restart attempts in any rolling 60 minutes. Every
attempt counts, including one aborted by a foreign port owner. After the first,
second and third attempt in the window, the next attempt waits 10, 20 and 30
minutes. While a restart waits for backoff, it logs an alert and exits 0. When
the limit is reached, it logs `ALERT restart limit reached`, exits 1 and does
not restart until the oldest attempt leaves the 60-minute window.

### Log rotation

When a log reaches its size limit, it becomes `.1`, older files move up to `.3`,
and the oldest `.4` is deleted. Three backups are kept.

- `watchdog.log` rotates at 1 MB on each run.
- `fee-burn.log` rotates at 5 MB on each run.
- `node.log` rotates at 20 MB during restart cleanup, while the node is stopped.
  Windows does not let the watchdog rename `node.log` while the node keeps it
  open, so a busy log waits for the next restart.

The tests for this logic are in `chain/deploy/windows/watchdog.tests.ps1`; the
Windows installer workflow runs them on every change to this folder.
`backup.log` rotates at 1 MB on each backup run.

## External monitoring

In the node data folder (default `C:\ProgramData\loveriver-entangle`), create
`watchdog-monitoring.json` with either or both settings:

```json
{
  "heartbeatUrl": "https://heartbeat.example.com/replace-with-your-ping-token",
  "alertWebhookUrl": "https://alerts.example.com/replace-with-your-webhook-token"
}
```

The watchdog reads this file on each run. Omit a setting to turn it off. Both
URLs must use HTTPS, accept POST requests, and respond with a `2xx` status
without a redirect. Give only `SYSTEM` and Administrators access to the file.
Do not let other accounts write to the data folder. Treat the URLs as secrets:
do not put the file in Git or share it. Encrypted node backups include this file.

- **Dead-man heartbeat:** Set up a heartbeat monitor outside the Windows host.
  Set its expected interval to 5 minutes and its grace period to at least 5
  minutes. The watchdog sends an empty POST after each completed check, even
  if it finds a node fault. A missed heartbeat can mean the host, watchdog, or
  outbound connection is down. It does not check node health.
- **Alert webhook:** The watchdog sends one JSON POST per run when it finds
  faults. The body has `node`, `chainId`, a UTC `timestamp`, and an `events`
  array. Each event has a `code`: `api_failure` for no status response or an
  invalid height, `height_stall` at the existing restart thresholds,
  `zero_peers` when the peer count is known to be zero, or `low_disk` below
  1 GB on the data drive. Set up the receiver to group repeated events by node
  and code. There are no recovery messages. Delivery failures are logged in
  `logs\watchdog.log` and do not change the watchdog's restart decisions or
  exit code.

Start `LoveriverEntangleWatchdog` once from Task Scheduler and confirm the
heartbeat arrives. Allow outbound HTTPS to your monitoring services.

For a separate uptime check, use a monitor on another host or network. Set up a
TCP check to the node's public host name or IP address on port `20100` (or the
configured `-P2PPort`). From another Windows host you can test it with
`Test-NetConnection <public-host> -Port 20100`. A successful connection shows
that the peer port is reachable, not that blocks are advancing. Keep the API
on `127.0.0.1`; do not expose port `8545` for monitoring.

## Scheduled encrypted backups and restore check

The node data, miner key and fee wallet key live in
`C:\ProgramData\loveriver-entangle`. `chain\scripts\backup.mjs` makes one
AES-256-GCM encrypted file of that folder. Copy the backup files off the
machine too, for example to a network share or a cloud-synced folder.

Pass `-BackupTask` (or `--backup-task` to `Install.exe`) to register the daily
task `LoveriverEntangleBackup`. By default it writes
`C:\ProgramData\loveriver-entangle-backups\nightowl-YYYYMMDD-HHMMSS.bak`,
keeps the newest 14 backups, and logs to
`C:\ProgramData\loveriver-entangle\logs\backup.log`. `-BackupDir` changes the
folder and `-BackupKeep` changes the keep count (1-3650). The backup folder must
be outside `-DataDir` so backups do not include themselves.

The task runs as `SYSTEM` daily at 03:30 server local time with a random delay
of up to 15 minutes and catches up after downtime. Each run:

1. Creates one encrypted backup.
2. Runs the restore check: `scripts\backup.mjs check --in <file> --source
   <DataDir> --require miner.json --require data --match miner.json --match
   fee-wallets --passphrase-stdin` decrypts and unpacks the new backup into a
   temporary folder, checks the required entries, checks that `miner.json` and
   the `fee-wallets` files match the current data, and deletes the temporary
   folder. Mutable `data` and logs are checked for presence and archive
   integrity, not matched against the live folder. If the check fails, it
   deletes the new backup, writes `ERROR` to `logs\backup.log` and exits 1.
3. Removes backups older than the keep count.

### Passphrase handling

The backup passphrase is never written to a file and never put on a command
line or in an environment variable. With `-BackupTask`, the installer asks for
it twice in a masked prompt. For automation, `-BackupPassphraseStdin` (used
only with `-BackupTask`) reads one line from redirected standard input, for
example from a pipe. The installer stores only a Windows DPAPI-encrypted blob
in `HKLM\SOFTWARE\LoveriverEntangle` value `BackupPassphrase`; access to that
registry key is limited to `SYSTEM` and `Administrators`. Each backup run
decrypts the passphrase in memory and sends it to Node.js over standard input.

Use 12 to 256 printable ASCII characters (letters, digits, spaces or symbols).
Keep the passphrase somewhere safe off the server, such as a password manager:
without it the backup cannot be opened. Changing the passphrase on a later
install run does not re-encrypt old backups; keep the old passphrase until old
backups expire.

### Manual backup, restore check and restore

Run this from an elevated PowerShell. To run the scheduled backup logic by
hand, using the stored secret:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\loveriver-entangle\backup.ps1
```

To store a new passphrase with a masked prompt:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\loveriver-entangle\backup.ps1 -SetPassphrase
```

For a manual backup that does not use the stored secret, read the passphrase
with a masked prompt and pipe it to `--passphrase-stdin`. Do not put it in a
file, an environment variable, or the command line:

```powershell
cd C:\loveriver-entangle\chain
$secure = Read-Host -AsSecureString "Backup passphrase"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$pass = [Runtime.InteropServices.Marshal]::PtrToStringUni($bstr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
$pass | & "C:\Program Files\nodejs\node.exe" scripts\backup.mjs create --source C:\ProgramData\loveriver-entangle --out D:\nightowl-backups\nightowl-manual.bak --passphrase-stdin
$pass | & "C:\Program Files\nodejs\node.exe" scripts\backup.mjs check --in D:\nightowl-backups\nightowl-manual.bak --source C:\ProgramData\loveriver-entangle --require miner.json --require data --match miner.json --match fee-wallets --passphrase-stdin
Remove-Variable pass
```

`check` decrypts and unpacks the file into a temporary folder, checks the
required entries, and deletes the temporary folder. With `--source
C:\ProgramData\loveriver-entangle`, add `--match miner.json --match
fee-wallets` to compare only those key files with the source, as the scheduled
check does; omit `--match` to compare every restored file, and stop the node
first for that exact comparison. `check` never changes the backup file.

Restore into an empty folder while the node task is stopped:

```powershell
Stop-ScheduledTask -TaskName LoveriverEntangle -ErrorAction SilentlyContinue
cd C:\loveriver-entangle\chain
$secure = Read-Host -AsSecureString "Backup passphrase"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$pass = [Runtime.InteropServices.Marshal]::PtrToStringUni($bstr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
$pass | & "C:\Program Files\nodejs\node.exe" scripts\backup.mjs restore --in D:\nightowl-backups\nightowl-YYYYMMDD-HHMMSS.bak --dest C:\restore-test --passphrase-stdin
Remove-Variable pass
Compare-Object (Get-FileHash C:\restore-test\miner.json) (Get-FileHash C:\ProgramData\loveriver-entangle\miner.json) -Property Hash
```

The restored folder holds `miner.json`, `fee-wallets`, `data` and logs. To
recover, copy those back to `C:\ProgramData\loveriver-entangle` while
`LoveriverEntangle` is stopped, start the task, and check `/api/status`.

The archive uses AES-256-GCM with a key from scrypt. A wrong passphrase or a
changed file stops the restore before any file is written. The archive needs
`tar.exe`, which ships with Windows Server 2019 and newer. Keep the passphrase
somewhere safe: without it the backup cannot be opened.

The explorer is at `http://127.0.0.1:8545/` on the server.

## Keys

- Miner key: `C:\ProgramData\loveriver-entangle\miner.json`. Back it up. It is
  the only copy of the node key.
- Fee wallet key: `C:\ProgramData\loveriver-entangle\fee-wallets\nightowl.json`.
  Install it with `-FeeWalletKey`. Without it the node still receives fees, but
  the burn cannot sign. The burn deletes this file after a confirmed transfer.
  Keep a backup.

The install applies `icacls` so only `SYSTEM` and `Administrators` can read the keys. `SYSTEM` has full control of the fee key because the burn deletes it. The miner key is read-only to `SYSTEM`.

## Update

Run the installer again with `-Force`. It replaces the code and keeps the data,
the miner key and the fee key. Add `-BackupTask` again to update the backup
script and task; the installer asks for the backup passphrase again.

```powershell
powershell -ExecutionPolicy Bypass -File $script -Force
```

## Monthly fee burn

The Linux install enables a timer for day 1 of each month at 03:00 server local time. It catches up after downtime and stops after 30 minutes.

Windows does not add this timer by default. Pass `-FeeBurnTask` to add the matching task:

```powershell
powershell -ExecutionPolicy Bypass -File $script -FeeBurnTask -FeeWalletKey C:\path\nightowl.json
```

The task `LoveriverEntangleFeeBurn` runs as `SYSTEM` on day 1 at 03:00 server local time. It catches up after downtime, waits up to 30 minutes, and adds a random delay of up to 15 minutes, like the Linux timer.

The burn sends the whole fee-wallet balance to the configured burn address. **After the transfer confirms, it deletes the fee-wallet key file.** Back up the key before the first run. If there is no burn address, or the configured value is blank or whitespace, the run skips that asset and keeps the key.

Fee wallets at config load: `fees.wallets.nightowl` (`flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`) and a fee wallet for every genesis coin, including `fees.wallets.zpc` (`flVDRxtnQBehp3CtM4rewwfaUna317fZjDSX`), are required even when fees are off. Fee-wallet keys are lowercased, and duplicate keys that differ only by case are rejected. `CHAIN_FEES_WALLETS` merges its JSON entries into the wallets from `chain.config.json` by lowercase asset code: matching entries are overridden and the other file wallets stay in place. NIGHTOWL fee rules around block 172,800: the shipped config has `fees.enabled: true` and keeps `fees.wallets.nightowl` set (`flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`) - the fork refuses blocks without it (`missing_fee_treasury`). Before block 172,800 every transfer pays the network fee (0.001 NIGHTOWL by default) plus a 0.66 NIGHTOWL surcharge to the NIGHTOWL fee wallet. From block 172,800 every transfer pays its fee in its own coin: the coin minimum (0.66 NIGHTOWL, or 1 ZPC) goes to the NIGHTOWL fee wallet and the excess goes to that coin's own fee wallet. Native NIGHTOWL and EVM fees go in full to the NIGHTOWL fee wallet, the miner gets the block reward only, and no address is exempt. `fees.burnAddresses.nightowl` is not set in the shipped config; set it, with approval and updated pins, if the monthly burn must reduce supply. If it is set, a pre-fork transfer to that address is not credited and pays no surcharge, so a NIGHTOWL burn lowers supply before the fork. From block 172,800 every transfer, including one to the burn address, is credited: the monthly burn pays the fee, moves the rest to the burn address, keeps working and deletes the key, but total supply then changes only by block rewards. Upgrade every node to a fork-capable release before block 172,800. Rehearse the fee rules from `C:\loveriver-entangle\chain` (or the repo `chain` folder) with `node scripts/rehearse-fee-switch.ts`; it uses temporary test chains and fee wallets and does not change `chain.config.json`. The fee tests are in `test/config.test.ts`, `test/fees.test.ts`, `test/nightowl-fork.test.ts`, `test/cli-burn-fee.test.ts` and `test/zpc.test.ts`.

The task writes to `C:\ProgramData\loveriver-entangle\logs\fee-burn.log`.

To burn manually:

```powershell
cd C:\loveriver-entangle\chain
node src\cli.ts fee-wallet burn-all --rpc=http://127.0.0.1:8545
```

The manual command also deletes the fee key after a confirmed transfer. Keep the backup.

## Uninstall

```powershell
Stop-ScheduledTask -TaskName LoveriverEntangle
Unregister-ScheduledTask -TaskName LoveriverEntangle -Confirm:$false
Unregister-ScheduledTask -TaskName LoveriverEntangleWatchdog -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName LoveriverEntangleFeeBurn -Confirm:$false -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName LoveriverEntangleBackup -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName LoveriverEntangleBackup -Confirm:$false -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName LoveriverEntangleHub -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName LoveriverEntangleHub -Confirm:$false -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName LoveriverEntangleProxy -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName LoveriverEntangleProxy -Confirm:$false -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "NIGHTOWL peer 20100"
Remove-NetFirewallRule -DisplayName "HTTPS 443" -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "HTTP 80" -ErrorAction SilentlyContinue
Remove-Item -Path HKLM:\SOFTWARE\LoveriverEntangle -Recurse -Force -ErrorAction SilentlyContinue
```

Remove `C:\loveriver-entangle` and `C:\ProgramData\loveriver-entangle` by hand
after you back up the keys.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Task runs, API does not answer | `logs\node.log` and `Get-ScheduledTaskInfo` |
| `EADDRINUSE` | Another process uses port `20100` or `8545` |
| Peers cannot connect | TCP `20100` in Windows Firewall and the provider firewall |
| `wallet_unreadable` | The miner key ACL or path in `start-node.cmd` |
| Wrong chain | `logs\watchdog.log` shows `ALERT chain mismatch`; the `genesis` hash must be `00000068fa191006eb7d83d2c3076bb74d261958737a1f6bb73a4e6b352ebb4a` |
| `ALERT chain config` | The installed `C:\loveriver-entangle\chain\chain.config.json` is missing or has the wrong SHA-256; it must be `c1ccdc459df95cd0a9527855f4bff8025f579837c8b11e152765d93206294474`; reinstall the shipped config |
| Fee burn fails | `logs\fee-burn.log`; the fee key must be in `fee-wallets`; the API must answer on `8545` |
| Backup task fails | `logs\backup.log` shows `ERROR backup failed`; check `Get-ScheduledTaskInfo -TaskName LoveriverEntangleBackup`; `tar.exe` and `miner.json` must exist; run `backup.ps1` by hand for the full message |
| Backup passphrase missing or wrong | Run `backup.ps1 -SetPassphrase` (masked prompt), or reinstall with `-Force -BackupTask`; old backups still need the old passphrase |
| Restore check fails | The new backup is deleted and the task exits 1; read `logs\backup.log`; check free space, `miner.json`, `data` and `tar.exe` |
| Node stops or height stalls | `logs\watchdog.log` shows restarts, stall details and alerts; `Get-ScheduledTaskInfo LoveriverEntangleWatchdog` shows the last exit code |
| `ALERT restart limit reached` | The watchdog made 3 attempts in 60 minutes; fix the cause and wait for the window to clear |
| `ALERT restart aborted` | Another program holds TCP `8545` or `20100`; stop it. The watchdog does not stop foreign processes |
| `ALERT low disk space` | Free space on the data drive until at least 1 GB is free |
| `ALERT isolated` | No peers and mining is off; check `-Peers` and `-NoMine` |
| Logs grow | `watchdog.log` and `fee-burn.log` rotate on a watchdog run; `node.log` rotates on the next restart cleanup |
| Old data after a genesis change | Stop the task and move `C:\ProgramData\loveriver-entangle\data` aside |
| Hub does not answer | `logs\hub.log`; check port `8700` is free and `Get-ScheduledTaskInfo -TaskName LoveriverEntangleHub` |
| Wallet cannot connect | The `CHAIN_EVM_*` lines are in `start-node.cmd`; the node is restarted; the proxy points at `127.0.0.1:8546`; `eth_chainId` answers `0x1e20` |
| TLS certificate fails | Each DNS A record points at this server; TCP `80` and `443` are open at Windows and the VPS provider; check the Caddy log |
| `-Force` update lost wallet RPC | The installer rewrote `start-node.cmd`; add the `CHAIN_EVM_*` lines again and restart the node |
