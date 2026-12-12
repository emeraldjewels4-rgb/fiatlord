#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Install the NIGHTOWL (Loveriver Entangle) node on a Windows Server VPS.

.DESCRIPTION
  Downloads the branch, installs Node.js 24, creates the miner wallet, writes a
  start script, registers an at-startup scheduled task, opens the peer port in
  Windows Firewall, and waits for the node to answer.

  The code goes to -InstallDir. The chain data, miner key and fee wallet key go
  to -DataDir, so a code update with -Force keeps them.

.PARAMETER Branch
  Git branch to download. Default: freebuff/50facd1f52b532d47537db79.

.PARAMETER InstallDir
  Code folder. Default: C:\loveriver-entangle.

.PARAMETER DataDir
  Data, miner key and fee wallet folder. Default: C:\ProgramData\loveriver-entangle.

.PARAMETER P2PPort
  Public peer port. Default: 20100.

.PARAMETER RpcPort
  Loopback API port. Default: 8545.

.PARAMETER NoMine
  Follow the chain only. The default is to mine.

.PARAMETER OpenFirewall
  Add a Windows Firewall rule for the peer port.

.PARAMETER Peers
  Comma-separated host:port seed peers.

.PARAMETER FeeWalletKey
  Path to nightowl.json for the fee wallet. Optional. Without it the node can
  still receive fees, but the monthly burn cannot sign.

.PARAMETER Force
  Replace an existing code folder. Data and keys are kept.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -OpenFirewall

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -NoMine -Peers 93.127.143.110:20100
#>
[CmdletBinding()]
param(
  [string]$Branch = "freebuff/50facd1f52b532d47537db79",
  [string]$InstallDir = "C:\loveriver-entangle",
  [string]$DataDir = "C:\ProgramData\loveriver-entangle",
  [int]$P2PPort = 20100,
  [int]$RpcPort = 8545,
  [switch]$NoMine,
  [switch]$OpenFirewall,
  [string]$Peers = "",
  [string]$FeeWalletKey = "",
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$TaskName = "LoveriverEntangle"
$Repo = "https://github.com/emeraldjewels4-rgb/fiatlord.git"

function Write-Step([string]$Text) {
  Write-Host ""
  Write-Host "==> $Text" -ForegroundColor Cyan
}

function Get-NodeExe {
  $candidates = @()
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($command) { $candidates += $command.Source }
  $candidates += "C:\Program Files\nodejs\node.exe"
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) {
      $version = & $candidate --version
      $parts = ($version -replace "^v", "") -split "\."
      $major = [int]$parts[0]
      if ($major -ge 24) { return $candidate }
    }
  }
  return $null
}

Write-Step "Checking Node.js 24"
$nodeExe = Get-NodeExe
if (-not $nodeExe) {
  $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -UseBasicParsing
  $release = $index | Where-Object { $_.version -like "v24.*" } | Select-Object -First 1
  if (-not $release) { throw "Could not find a Node.js 24 release." }
  $msiName = "node-$($release.version)-x64.msi"
  $msiUrl = "https://nodejs.org/dist/$($release.version)/$msiName"
  $msiPath = Join-Path $env:TEMP $msiName
  Write-Host "Downloading $msiUrl"
  Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing
  $process = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i", "`"$msiPath`"", "/qn", "/norestart" -Wait -PassThru
  if ($process.ExitCode -ne 0 -and $process.ExitCode -ne 3010) {
    throw "Node.js installer failed with exit code $($process.ExitCode)."
  }
  $nodeExe = "C:\Program Files\nodejs\node.exe"
  if (-not (Test-Path $nodeExe)) { throw "Node.js was installed but $nodeExe is missing." }
}
Write-Host "Using $nodeExe ($(& $nodeExe --version))"

Write-Step "Downloading branch $Branch"
$temp = Join-Path $env:TEMP ("nightowl-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $temp -Force | Out-Null
$zipPath = Join-Path $temp "chain.zip"
$zipUrl = "https://codeload.github.com/emeraldjewels4-rgb/fiatlord/zip/refs/heads/$Branch"
Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing
Expand-Archive -Path $zipPath -DestinationPath $temp -Force
$source = Get-ChildItem -Path $temp -Directory |
  Where-Object { Test-Path (Join-Path $_.FullName "chain\chain.config.json") } |
  Select-Object -First 1
if (-not $source) { throw "The downloaded archive does not contain the chain folder." }

$chainDir = Join-Path $InstallDir "chain"
if (Test-Path $chainDir) {
  if (-not $Force) {
    throw "$chainDir already exists. Use -Force to replace the code. Data and keys are kept."
  }
  Remove-Item -Path $chainDir -Recurse -Force
}
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
Copy-Item -Path (Join-Path $source.FullName "chain") -Destination $InstallDir -Recurse -Force
Remove-Item -Path $temp -Recurse -Force -ErrorAction SilentlyContinue

Write-Step "Preparing data folders"
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "data") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "fee-wallets") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "logs") -Force | Out-Null

Write-Step "Preparing the miner wallet"
$minerPath = Join-Path $DataDir "miner.json"
if (-not (Test-Path $minerPath)) {
  Push-Location $chainDir
  try {
    & $nodeExe "src\cli.ts" wallet new --out $minerPath
  } finally {
    Pop-Location
  }
} else {
  Write-Host "Keeping the existing wallet at $minerPath"
}
& icacls.exe $minerPath /inheritance:r /grant:r "SYSTEM:(R)" "Administrators:(F)" | Out-Null

$configPath = Join-Path $chainDir "chain.config.json"
$config = Get-Content -Path $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
$feeAddress = $config.fees.wallets.nightowl

if ($FeeWalletKey -ne "") {
  if (-not (Test-Path $FeeWalletKey)) { throw "Fee wallet key not found: $FeeWalletKey" }
  $feeDest = Join-Path $DataDir "fee-wallets\nightowl.json"
  Copy-Item -Path $FeeWalletKey -Destination $feeDest -Force
  & icacls.exe $feeDest /inheritance:r /grant:r "SYSTEM:(R)" "Administrators:(F)" | Out-Null
  $feeKey = Get-Content -Path $feeDest -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($feeKey.address -ne $feeAddress) {
    throw "The fee key address $($feeKey.address) does not match the config address $feeAddress."
  }
  Write-Host "Fee wallet key installed for $feeAddress"
} else {
  Write-Warning "No -FeeWalletKey given. The node can receive fees at $feeAddress, but the burn cannot sign."
}

Write-Step "Writing the start script"
$mine = "1"
if ($NoMine) { $mine = "0" }
$startPath = Join-Path $chainDir "start-node.cmd"
$lines = @(
  "@echo off",
  "cd /d `"$chainDir`"",
  "set `"CHAIN_CONFIG=$configPath`"",
  "set `"CHAIN_DATA_DIR=$DataDir\data`"",
  "set `"CHAIN_P2P_HOST=0.0.0.0`"",
  "set `"CHAIN_P2P_PORT=$P2PPort`"",
  "set `"CHAIN_P2P_PEERS=$Peers`"",
  "set `"CHAIN_RPC_HOST=127.0.0.1`"",
  "set `"CHAIN_RPC_PORT=$RpcPort`"",
  "set `"CHAIN_RPC_MINE=0`"",
  "set `"CHAIN_MINE=$mine`"",
  "set `"CHAIN_MINER_KEY=$minerPath`"",
  "set `"CHAIN_FEES_DIR=$DataDir\fee-wallets`"",
  "set `"CHAIN_LOG_LEVEL=info`"",
  "`"$nodeExe`" src\cli.ts node >> `"$DataDir\logs\node.log`" 2>&1"
)
Set-Content -Path $startPath -Value $lines -Encoding ASCII

Write-Step "Registering the at-startup task"
$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$startPath`"" -WorkingDirectory $chainDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

if ($OpenFirewall) {
  Write-Step "Opening TCP $P2PPort in Windows Firewall"
  $ruleName = "NIGHTOWL peer $P2PPort"
  Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $P2PPort -Action Allow -Profile Any | Out-Null
} else {
  Write-Warning "Windows Firewall was not changed. Re-run with -OpenFirewall, or open TCP $P2PPort yourself."
}

Write-Step "Starting the node"
Start-ScheduledTask -TaskName $TaskName

$status = $null
for ($i = 0; $i -lt 60; $i++) {
  try {
    $status = Invoke-RestMethod -Uri "http://127.0.0.1:$RpcPort/api/status" -TimeoutSec 2
    break
  } catch {
    Start-Sleep -Seconds 1
  }
}

if (-not $status) {
  Write-Host ""
  Write-Host "The task started, but the API did not answer." -ForegroundColor Yellow
  Get-ScheduledTaskInfo -TaskName $TaskName | Format-List
  $logPath = Join-Path $DataDir "logs\node.log"
  if (Test-Path $logPath) {
    Write-Host "Last 40 log lines:"
    Get-Content -Path $logPath -Tail 40
  }
  throw "Install finished, but the node is not healthy. See the log above."
}

$miner = Get-Content -Path $minerPath -Raw -Encoding UTF8 | ConvertFrom-Json
Write-Host ""
Write-Host "NIGHTOWL node is running." -ForegroundColor Green
Write-Host "  chain id   $($status.chainId)"
Write-Host "  height     $($status.height)"
Write-Host "  genesis    $($status.genesisHash)"
Write-Host "  miner      $($miner.address)"
Write-Host "  p2p        $P2PPort (public)"
Write-Host "  api        http://127.0.0.1:$RpcPort/api/status (loopback only)"
Write-Host "  data       $DataDir"
Write-Host "  log        $(Join-Path $DataDir 'logs\node.log')"
Write-Host ""
Write-Host "Back up $(Join-Path $DataDir 'miner.json'). It is the only copy of the node key."
Write-Host "Open TCP $P2PPort in the VPS provider firewall too, if it has one."
