#Requires -Version 5.1
<#
.SYNOPSIS
  Installs the Loveriver Entangle node as a Windows scheduled task.

.DESCRIPTION
  Creates a service data directory, a chain.config.json, a wallet (when
  missing), restrictive NTFS permissions and an at-startup task that runs the
  node as NetworkService. Re-running keeps the wallet, config and chain data.
  Nothing is deployed and no firewall change is made unless -OpenFirewall is
  passed.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\chain\deploy\windows\install-service.ps1 -Mine -OpenFirewall

.EXAMPLE
  .\install-service.ps1 -Peers 203.0.113.10:20100 -Mine
#>
[CmdletBinding()]
param(
  [string]$RepoPath = "",
  [string]$DataDir = (Join-Path $env:ProgramData "loveriver-entangle"),
  [string]$TaskName = "LoveriverEntangle",
  [string]$NodePath = "",
  [string]$UserId = "NT AUTHORITY\NetworkService",
  [ValidateSet("debug", "info", "warn", "error")][string]$LogLevel = "info",
  [switch]$Mine,
  [string]$Peers = "",
  [int]$P2pPort = 0,
  [int]$RpcPort = 0,
  [switch]$OpenFirewall,
  [switch]$ForceConfig
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "lib.ps1")

function Assert-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object -TypeName Security.Principal.WindowsPrincipal -ArgumentList $identity
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "run this from an elevated PowerShell (Run as Administrator)"
  }
}

function Set-AclRule {
  param([string]$Path, [string]$Rule)
  & icacls.exe $Path /grant:r $Rule | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed for $Path ($Rule)" }
}

Assert-Administrator

if (-not $RepoPath) {
  $RepoPath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..\..")).Path
} else {
  $RepoPath = (Resolve-Path -LiteralPath $RepoPath).Path
}

$chainDir = Join-Path $RepoPath "chain"
$cliPath = Join-Path $chainDir "src\cli.ts"
$runScript = Join-Path $PSScriptRoot "run-node.mjs"
if (-not (Test-Path -LiteralPath $cliPath)) {
  throw "not a chain checkout: $cliPath is missing"
}
if (-not (Test-Path -LiteralPath $runScript)) {
  throw "run-node.mjs is missing next to this script"
}

if (-not $NodePath) {
  $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($nodeCommand) {
    $NodePath = $nodeCommand.Source
  } elseif (Test-Path -LiteralPath (Join-Path $env:ProgramFiles "nodejs\node.exe")) {
    $NodePath = Join-Path $env:ProgramFiles "nodejs\node.exe"
  } else {
    throw "node.exe was not found; install Node 24 or pass -NodePath"
  }
}
$NodePath = (Resolve-Path -LiteralPath $NodePath).Path

$versionText = (& $NodePath -p "process.versions.node").Trim()
if ($LASTEXITCODE -ne 0) { throw "cannot run $NodePath" }
if (-not (Test-NodeVersion -VersionText $versionText)) {
  throw "Node 24 or newer is required (the same major as the Docker image); $NodePath is $versionText"
}

$configPath = Join-Path $DataDir "chain.config.json"
$dataPath = Join-Path $DataDir "data"
$logsPath = Join-Path $DataDir "logs"
$keysPath = Join-Path $DataDir "keys"
$walletPath = Join-Path $keysPath "miner.json"
$logPath = Join-Path $logsPath "node.log"

foreach ($directory in @($DataDir, $dataPath, $logsPath, $keysPath)) {
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
}

# Permissions first: the key directory must not inherit broad ProgramData access
# while the wallet is being written.
$serviceIdentity = Get-WindowsServiceIdentity -Account $UserId
$administrators = "*S-1-5-32-544"
$system = "*S-1-5-18"

Set-AclRule -Path $DataDir -Rule "$($serviceIdentity):(OI)(CI)(RX)"
Set-AclRule -Path $dataPath -Rule "$($serviceIdentity):(OI)(CI)(M)"
Set-AclRule -Path $logsPath -Rule "$($serviceIdentity):(OI)(CI)(M)"

& icacls.exe $keysPath /inheritance:r /grant:r "$($administrators):(OI)(CI)F" "$($system):(OI)(CI)F" "$($serviceIdentity):(OI)(CI)RX" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed while securing $keysPath" }

if (-not (Test-Path -LiteralPath $walletPath)) {
  Write-Host "creating a wallet at $walletPath"
  Push-Location $chainDir
  try {
    & $NodePath $cliPath wallet new --out $walletPath
    if ($LASTEXITCODE -ne 0) { throw "wallet creation failed" }
  } finally {
    Pop-Location
  }
} else {
  Write-Host "keeping the existing wallet at $walletPath"
}

# Reinstall over the existing config so options passed now (ports, peers, mining)
# take effect, while settings not passed are preserved. -ForceConfig starts again
# from the repository default.
$existingConfig = Test-Path -LiteralPath $configPath
$configTemplate = if ($existingConfig -and -not $ForceConfig) {
  $configPath
} else {
  Join-Path $chainDir "chain.config.json"
}
New-NodeConfig `
  -SourcePath $configTemplate `
  -DestinationPath $configPath `
  -DataPath $dataPath `
  -WalletPath $walletPath `
  -Mine:$Mine `
  -Peers $Peers `
  -P2pPort $P2pPort `
  -RpcPort $RpcPort
if ($existingConfig -and -not $ForceConfig) {
  Write-Host "updated $configPath (settings you did not pass are kept)"
} else {
  Write-Host "wrote $configPath"
}

$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
if ($config.rpc.host -ne "127.0.0.1") {
  Write-Warning "rpc.host is $($config.rpc.host); the API should stay on 127.0.0.1 behind a reverse proxy."
}

Set-AclRule -Path $configPath -Rule "$($serviceIdentity):R"

& icacls.exe $walletPath /inheritance:r | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed while removing inheritance from $walletPath" }
& icacls.exe $walletPath /grant:r "$($administrators):F" "$($system):F" "$($serviceIdentity):R" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed while securing $walletPath" }

# The action is node.exe itself, not a wrapper: Task Scheduler terminates only
# the process it started, and a child node would survive Stop-ScheduledTask.
$argument = '"{0}" "{1}" "{2}" node --config "{3}"' -f $runScript, $logPath, $LogLevel, $configPath

$action = New-ScheduledTaskAction -Execute $NodePath -Argument $argument -WorkingDirectory $chainDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType ServiceAccount -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -DontStopOnIdleEnd `
  -StartWhenAvailable `
  -RestartCount 10 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

# No execution time limit: the default is 72 hours, and TimeSpan.Zero from the
# cmdlet can serialize back to that default on some builds. Set ISO-8601 and
# verify it after registration.
$settings.ExecutionTimeLimit = "PT0S"

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Description "Loveriver Entangle node: P2P and HTTP API" `
  -Force | Out-Null
$registered = Get-ScheduledTask -TaskName $TaskName
if ($registered.Settings.ExecutionTimeLimit -ne "PT0S") {
  throw "the task has an execution time limit ($($registered.Settings.ExecutionTimeLimit)); disable it in Task Scheduler before running a node"
}
Write-Host "registered scheduled task $TaskName"

Start-ScheduledTask -TaskName $TaskName

$rpcPort = [int]$config.rpc.port
$healthy = $false
for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
  try {
    Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/health" -f $rpcPort) -TimeoutSec 2 | Out-Null
    $healthy = $true
    break
  } catch {
    Start-Sleep -Seconds 1
  }
}

if ($OpenFirewall) {
  # Recreate rather than skip: a reinstall with a new P2P port must not leave
  # the old port open. The task name keeps multiple instances distinct.
  $ruleName = "Loveriver Entangle P2P ($TaskName)"
  $existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  if ($existingRule) { Remove-NetFirewallRule -DisplayName $ruleName }
  New-NetFirewallRule `
    -DisplayName $ruleName `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort ([int]$config.p2p.port) | Out-Null
  Write-Host "opened TCP $($config.p2p.port) in the firewall ($ruleName)"
}

$wallet = Get-Content -Raw -LiteralPath $walletPath | ConvertFrom-Json
$task = Get-ScheduledTask -TaskName $TaskName

Write-Host ""
Write-Host "Loveriver Entangle is installed."
Write-Host "  task        $TaskName ($($task.State))"
Write-Host "  runs as     $UserId"
Write-Host "  address     $($wallet.address)"
Write-Host "  config      $configPath"
Write-Host "  data        $dataPath"
Write-Host "  wallet      $walletPath"
Write-Host "  log         $logPath"
Write-Host "  p2p         port $($config.p2p.port) (firewall: $OpenFirewall)"
Write-Host "  api         http://127.0.0.1:$rpcPort/api/status (loopback only)"
Write-Host ""
Write-Host "  Start-ScheduledTask $TaskName"
Write-Host "  Stop-ScheduledTask $TaskName"
Write-Host "  Get-Content -Wait -Tail 50 '$logPath'"
Write-Host ""
Write-Host "Back up ${walletPath}: it is the only copy of this node's key."

if (-not $healthy) {
  Write-Warning "the task is installed but the node has not answered on 127.0.0.1:$rpcPort yet."
  if (Test-Path -LiteralPath $logPath) {
    Write-Host "recent log: $logPath"
    Get-Content -LiteralPath $logPath -Tail 20
  }
  exit 1
}
