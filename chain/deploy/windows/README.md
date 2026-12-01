# Running a node on Windows

This installs the node as a **Scheduled Task** that starts at boot and restarts
on failure. It needs no Docker, no WSL and no third-party service wrapper.
NSSM instructions are at the end if you prefer a real Windows service.

Everything here is local configuration. Nothing is deployed.

## Requirements

- Windows Server 2019/2022, or Windows 10/11 (64-bit)
- Node.js 24 or newer (the same major as the Docker image), installed and on
  `PATH`
- An elevated PowerShell
- The repository at a path the service account can read. Clone to
  `C:\loveriver-entangle`; **do not** leave it under `C:\Users\...`, because the
  `NetworkService` account cannot read a user profile.

```powershell
git clone https://github.com/emeraldjewels4-rgb/fiatlord.git C:\loveriver-entangle
cd C:\loveriver-entangle
```

## Install

```powershell
powershell -ExecutionPolicy Bypass -File .\chain\deploy\windows\install-service.ps1 -Mine -OpenFirewall
```

The defaults:

| Setting | Value |
| --- | --- |
| Task | `LoveriverEntangle`, starts at boot, restarts up to 10 times a minute apart |
| Account | `NT AUTHORITY\NetworkService` |
| Data | `C:\ProgramData\loveriver-entangle` |
| API | `127.0.0.1:8545` (loopback only) |
| P2P | `0.0.0.0:20100` |
| Mining | off unless `-Mine` is passed |

Options:

| Option | Effect |
| --- | --- |
| `-Mine` | enable mining and point `mining.minerKey` at the generated wallet |
| `-Peers host:port,...` | seed peers |
| `-P2pPort` / `-RpcPort` | override the config ports |
| `-OpenFirewall` | allow inbound TCP on the P2P port in Windows Firewall |
| `-NodePath` | use a specific `node.exe` |
| `-DataDir` | use a different data directory |
| `-TaskName` | install a second instance with a distinct name |
| `-UserId` | run as another built-in service account |
| `-LogLevel` | `debug`, `info` (default), `warn` or `error` |
| `-ForceConfig` | rebuild `chain.config.json` from the repository default |

What the installer creates:

| Path | Contents |
| --- | --- |
| `chain.config.json` | node config; RPC forced to loopback, P2P to all interfaces |
| `keys\miner.json` | wallet; ACL restricted to Administrators, SYSTEM and the service account |
| `data\` | chain data; writable by the service account |
| `logs\node.log` | node output; rotated to `node.log.1` at 10 MiB on the next start |
| `service.json` | installer marker; required before `-Purge` will delete the directory |

Re-running is safe: the wallet, config and data are kept. A running task is
stopped first, then options passed on the re-run (ports, peers, `-Mine`,
`-LogLevel`) take effect; settings you did not pass are left alone. Every run
sets `dataDir`, `p2p.host` (`0.0.0.0`) and `rpc.host` (`127.0.0.1`) regardless.
`-ForceConfig` starts the config again from the repository default, which turns
mining off unless `-Mine` is also passed.

`-OpenFirewall` only changes Windows Firewall. On a VPS, also allow inbound TCP
on the P2P port in the provider's security group or NAT, or peers cannot reach
the node.

## Check

```powershell
Get-ScheduledTask LoveriverEntangle | Select-Object TaskName, State
Invoke-RestMethod http://127.0.0.1:8545/api/status
Get-Content C:\ProgramData\loveriver-entangle\logs\node.log -Tail 20
```

Follow the log:

```powershell
Get-Content C:\ProgramData\loveriver-entangle\logs\node.log -Wait -Tail 50
```

## Operate

```powershell
Start-ScheduledTask LoveriverEntangle
Stop-ScheduledTask LoveriverEntangle

# restart = stop, then start (there is no Restart-ScheduledTask cmdlet)
Stop-ScheduledTask LoveriverEntangle
Start-ScheduledTask LoveriverEntangle

# edit ports, peers, mining, then restart
notepad C:\ProgramData\loveriver-entangle\chain.config.json
Stop-ScheduledTask LoveriverEntangle
Start-ScheduledTask LoveriverEntangle
```

- **Upgrade:** `git -C C:\loveriver-entangle pull`, then restart the task. The
  config, wallet and data are untouched.
- **Back up** `C:\ProgramData\loveriver-entangle\keys\miner.json`. It is the only
  copy of the node's key; the chain can always re-sync from peers.
- **Expose the explorer:** keep the API on `127.0.0.1` and put IIS, nginx or
  Caddy in front of it. Never publish `8545` directly, especially with mining
  over RPC enabled.
- **Logs** rotate once per start at 10 MiB, keeping one previous file
  (`node.log.1`). Archive or delete them if you need a longer history.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File .\chain\deploy\windows\uninstall-service.ps1
```

The task and its firewall rule are removed; config, wallet and data are kept.
Add `-Purge` to delete `C:\ProgramData\loveriver-entangle` as well — that
includes the wallet, so back it up first. Pass the same `-TaskName` and
`-DataDir` you installed with, or the uninstaller cannot find them. `-Purge`
refuses drive roots, `ProgramData` itself and anything containing the
repository.

## Stopping

The task action is `node.exe` itself, not a wrapper script. Task Scheduler only
stops the process it started, so `Stop-ScheduledTask` stops the node itself — no
orphaned node keeps the ports. It is still a hard stop: the node gets no
graceful signal from Task Scheduler, so a stop in the
middle of an append can leave a truncated final line. The block store treats
that as an append that never completed: it drops the fragment and rewrites the
file on the next start. Corruption anywhere other than the final line still
refuses to load.

## NSSM alternative

If you want a true Windows service, NSSM can run the same entry point. It is
not bundled here; download it yourself and verify the binary. If you installed
the scheduled task, uninstall it first: stopping the task leaves its AtStartup
trigger in place, so after a reboot the task and the NSSM service would both
start a node. NSSM runs services as `LocalSystem` unless you set the logon
account in `services.msc`; use `NT AUTHORITY\NetworkService` to match the task
setup.

```cmd
nssm install LoveriverEntangle "C:\Program Files\nodejs\node.exe" "C:\loveriver-entangle\chain\deploy\windows\run-node.mjs" "C:\ProgramData\loveriver-entangle\logs\node.log" info node --config "C:\ProgramData\loveriver-entangle\chain.config.json"
nssm set LoveriverEntangle AppDirectory C:\loveriver-entangle\chain
nssm set LoveriverEntangle AppStopMethodConsole 15000
nssm start LoveriverEntangle
```

`AppStopMethodConsole` asks NSSM to send a console Control-C before falling
back to termination, which lets the node close its store cleanly. This path is
documented, not exercised by this repository's tests — check it on your build.

## Test the scripts

On a disposable Windows host (or the CI runner), the full install → reinstall →
uninstall cycle runs as:

```powershell
powershell -ExecutionPolicy Bypass -File .\chain\deploy\windows\integration-test.ps1
```

## Notes

- One task per data directory. For a second instance, pass a different
  `-TaskName`, `-DataDir` and set distinct `-P2pPort`/`-RpcPort`.
- `NetworkService` has no user profile and no network drive access; a local
  path under `C:\` is what it needs. Keep `-DataDir` outside user profiles too,
  or the service cannot traverse to it.
- The task runs `node.exe` directly, so the installed Node major version is
  the only runtime dependency; PowerShell is only needed to install and
  uninstall.
- Keep `dataDir` in `chain.config.json` absolute. The task does not set
  `CHAIN_DATA_DIR`, so a relative path resolves against the chain directory.
