# Windows Server install

Run the NIGHTOWL node on Windows Server 2019, 2022 or 2025. The node runs as an
at-startup scheduled task under `SYSTEM`. No Docker and no WSL are needed.

## Requirements

- Windows Server with PowerShell 5.1 or newer.
- An administrator account.
- Internet access during install.
- TCP `20100` open in the VPS provider firewall. The script opens Windows
  Firewall only when you pass `-OpenFirewall`.

## Install

Open an elevated PowerShell window and run:

```powershell
$script = "$env:TEMP\nightowl-install.ps1"
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/freebuff/50facd1f52b532d47537db79/chain/deploy/windows/install-service.ps1" -OutFile $script -UseBasicParsing
powershell -ExecutionPolicy Bypass -File $script -OpenFirewall
```

The script:

1. Installs Node.js 24 if it is missing.
2. Downloads branch `freebuff/50facd1f52b532d47537db79`.
3. Copies the chain code to `C:\loveriver-entangle\chain`.
4. Creates the data folder `C:\ProgramData\loveriver-entangle`.
5. Creates the miner wallet at `C:\ProgramData\loveriver-entangle\miner.json`.
6. Writes `chain\start-node.cmd` with the node settings.
7. Registers the task `LoveriverEntangle` and starts it.
8. Waits for the API and prints the chain id, height, genesis hash and miner
   address.

## Options

| Option | Default | Use |
| --- | --- | --- |
| `-Branch` | `freebuff/50facd1f52b532d47537db79` | Branch to install |
| `-InstallDir` | `C:\loveriver-entangle` | Code folder |
| `-DataDir` | `C:\ProgramData\loveriver-entangle` | Data and keys |
| `-P2PPort` | `20100` | Public peer port |
| `-RpcPort` | `8545` | Loopback API port |
| `-NoMine` | off | Follow only, do not mine |
| `-OpenFirewall` | off | Add the Windows Firewall rule |
| `-Peers` | empty | Comma-separated `host:port` seed peers |
| `-FeeWalletKey` | empty | Path to `nightowl.json` for the fee wallet |
| `-Force` | off | Replace the code folder, keep data and keys |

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

The explorer is at `http://127.0.0.1:8545/` on the server.

## Keys

- Miner key: `C:\ProgramData\loveriver-entangle\miner.json`. Back it up. It is
  the only copy of the node key.
- Fee wallet key: `C:\ProgramData\loveriver-entangle\fee-wallets\nightowl.json`.
  Install it with `-FeeWalletKey`. Without it the node still receives fees, but
  the burn cannot sign.

The install applies `icacls` so only `SYSTEM` can read the keys and only
`Administrators` can change them.

## Update

Run the installer again with `-Force`. It replaces the code and keeps the data,
the miner key and the fee key.

```powershell
powershell -ExecutionPolicy Bypass -File $script -Force
```

## Monthly fee burn

The Linux install has a monthly timer. Windows does not create one by default.
To burn manually:

```powershell
cd C:\loveriver-entangle\chain
node src\cli.ts fee-wallet burn-all --rpc=http://127.0.0.1:8545
```

The burn deletes the fee key after a confirmed transfer. Keep the backup.

## Uninstall

```powershell
Stop-ScheduledTask -TaskName LoveriverEntangle
Unregister-ScheduledTask -TaskName LoveriverEntangle -Confirm:$false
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
| Wrong chain | The `genesis` hash must be `00000a8fca2c907df59137c72b5025835d78ab52e141a6b58d7e781b5142c7a1` |
| Old data after a genesis change | Stop the task and move `C:\ProgramData\loveriver-entangle\data` aside |
