# Windows Server install

Run the NIGHTOWL node on Windows Server 2019, 2022 or 2025. The node runs as an
at-startup scheduled task under `SYSTEM`. No Docker and no WSL are needed.

## Requirements

- Windows Server with PowerShell 5.1 or newer.
- An administrator account.
- Internet access during install.
- TCP `20100` open in the VPS provider firewall. The script opens Windows
  Firewall only when you pass `-OpenFirewall`.

## Check before you install

`-Check` tests the server and the branch config. It installs nothing and changes no task, firewall rule or file.

```powershell
powershell -ExecutionPolicy Bypass -File $script -Check
```

It checks:

- Administrator rights.
- Node.js 24. It does not install it.
- At least 1 GB free on the install drive and the system drive.
- TCP `20100` and `8545` are not in use. The installer itself stops with an error when either port is busy.
- `chain.config.json`: chain id, 9,999 unique wallets at 9,999,999,990 NIGHTOWL each, no supply cap, fees on and a NIGHTOWL fee wallet.

It reads `InstallDir\chain\chain.config.json` if that file exists. Otherwise it reads the config from the branch.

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
2. Downloads branch `main`.
3. Copies the chain code to `C:\loveriver-entangle\chain`.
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

### Packaged Install.exe options

Run `Install.exe` from Command Prompt or PowerShell in the unzipped folder to pass options:

```powershell
.\Install.exe --peers 93.127.143.110:20100
.\Install.exe --fee-burn-task
.\Install.exe --fee-wallet-key C:\keys\nightowl.json --fee-burn-task
.\Install.exe --peers 93.127.143.110:20100,203.0.113.5:20100 --fee-wallet-key C:\keys\nightowl.json --fee-burn-task
.\Install.exe --no-mine --peers 93.127.143.110:20100
```

`--peers` passes comma-separated `host:port` seed peers to `-Peers` in
`install-service.ps1`. `--fee-wallet-key` passes a path to `nightowl.json` as
`-FeeWalletKey`; the script copies it to
`C:\ProgramData\loveriver-entangle\fee-wallets\nightowl.json` and checks that
its address matches the fee wallet in `chain.config.json`. `--fee-burn-task`
passes `-FeeBurnTask`. `--no-mine` passes `-NoMine` for a node that follows the
chain and does not mine. The launcher also always passes `-OpenFirewall` and
uses the packaged local chain source.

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
| `-FeeBurnEvmRpc` | Tatum endpoint | EVM endpoint for EVM fee-wallet burns |
| `-Force` | off | Replace the code folder, keep data and keys |
| `-Check` | off | Run the checks and exit; changes nothing |

Example with a seed peer:

```powershell
powershell -ExecutionPolicy Bypass -File $script -OpenFirewall -Peers 93.127.143.110:20100
```

## Check the node

```powershell
Invoke-RestMethod http://127.0.0.1:8545/api/status
Get-ScheduledTaskInfo -TaskName LoveriverEntangle
Get-Content C:\ProgramData\loveriver-entangle\logs\node.log -Tail 50
```

The API is on loopback only. To read it from another machine, use an SSH tunnel
or a firewall rule for `127.0.0.1`. Do not expose port `8545` to the internet.

## Watchdog and always-on settings

The installer turns off sleep and hibernate on AC power and registers the task
`LoveriverEntangleWatchdog`. It runs every 5 minutes and writes to
`C:\ProgramData\loveriver-entangle\logs\watchdog.log`.

- If `http://127.0.0.1:8545/api/status` does not answer, it restarts the node
  task.
- If the block height does not change for 15 minutes, it writes an `ALERT`
  line and restarts the node task.

Read the height yourself with
`Invoke-RestMethod http://127.0.0.1:8545/api/status` or check the log.

## Encrypted backup and restore test

The node data, miner key and fee wallet key live in
`C:\ProgramData\loveriver-entangle`. `chain\scripts\backup.mjs` makes one
encrypted file of that folder. Copy the file off the machine, for example to a
network share or a cloud-synced folder.

Set the passphrase in the environment only. Do not put it in a file or on the
command line. Use at least 12 characters.

```powershell
$secure = Read-Host -AsSecureString
$env:NIGHTOWL_BACKUP_PASSPHRASE = [pscredential]::new("backup", $secure).GetNetworkCredential().Password
cd C:\loveriver-entangle\chain
node scripts\backup.mjs create --source C:\ProgramData\loveriver-entangle --out D:\backups\nightowl.bak
```

Test a restore into an empty folder and compare the files:

```powershell
node scripts\backup.mjs restore --in D:\backups\nightowl.bak --dest C:\restore-test
Compare-Object (Get-FileHash C:\restore-test\miner.json) (Get-FileHash C:\ProgramData\loveriver-entangle\miner.json) -Property Hash
```

The backup uses AES-256-GCM with a key from scrypt. A wrong passphrase or a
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
the miner key and the fee key.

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

NIGHTOWL fee switch before block 172,800: keep `fees.wallets.nightowl` set (`flVJQT4j2KRW64QheBs3EqBcvARE6YCnJESo`) - the fork refuses blocks without it (`missing_fee_treasury`). `fees.burnAddresses.nightowl` is not set in the shipped config; set it, with approval and updated pins, if the monthly burn must reduce supply. Before the fork a NIGHTOWL burn lowers supply because the burn address is not credited. From block 172,800 the 0.66 NIGHTOWL fee splits 20% miner / 80% fee wallet and every transfer, including the burn address, is credited: the monthly burn pays the fee, moves the rest to the burn address, keeps working and deletes the key, but total supply then changes only by block rewards. Upgrade every node to a fork-capable release before block 172,800. Rehearse from `C:\loveriver-entangle\chain` (or the repo `chain` folder) with `node scripts\rehearse-fee-switch.ts`; it uses temporary test chains and does not change `chain.config.json`.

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
Remove-NetFirewallRule -DisplayName "NIGHTOWL peer 20100"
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
| Wrong chain | The `genesis` hash must be `000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942` |
| Fee burn fails | `logs\fee-burn.log`; the fee key must be in `fee-wallets`; the API must answer on `8545` |
| Node stops or height stalls | `logs\watchdog.log` shows restarts and alerts; `Get-ScheduledTask LoveriverEntangleWatchdog` |
| Old data after a genesis change | Stop the task and move `C:\ProgramData\loveriver-entangle\data` aside |
