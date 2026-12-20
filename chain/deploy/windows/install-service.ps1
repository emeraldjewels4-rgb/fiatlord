<#
.SYNOPSIS
  Install the NIGHTOWL (Loveriver Entangle) node on a Windows Server VPS.

.DESCRIPTION
  Downloads the branch, installs Node.js 24 and the chain dependencies, creates
  the miner wallet, writes a start script, starts the node once to check it,
  registers an at-startup scheduled task, opens the peer port in Windows
  Firewall, and waits for the node to answer.

  The code goes to -InstallDir. The chain data, miner key and fee wallet key go
  to -DataDir, so a code update with -Force keeps them.

.PARAMETER Branch
  Git branch to download. Default: main. Ignored when -SourceRoot is used.

.PARAMETER SourceRoot
  Local folder that contains the chain folder. Use this for an offline package;
  when omitted, the script uses a chain folder next to itself, or downloads
  the Branch.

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

.PARAMETER Check
  Check the machine and the branch config, then exit. It does not install,
  write files, or change the task or firewall. Exit code 0 means ready; 1
  means a check failed.

.PARAMETER FeeBurnTask
  Add a monthly task that burns the fee wallets on day 1 at 03:00 server time.
  The burn deletes each fee-wallet key after a confirmed transfer.

.PARAMETER FeeBurnEvmRpc
  EVM JSON-RPC endpoint for EVM fee-wallet burns. The default matches the Linux
  timer. It is used only with -FeeBurnTask.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -OpenFirewall

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -Check

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -NoMine -Peers 93.127.143.110:20100
#>
[CmdletBinding()]
param(
  [string]$Branch = "main",
  [string]$SourceRoot = "",
  [string]$InstallDir = "C:\loveriver-entangle",
  [string]$DataDir = "C:\ProgramData\loveriver-entangle",
  [int]$P2PPort = 20100,
  [int]$RpcPort = 8545,
  [switch]$NoMine,
  [switch]$OpenFirewall,
  [string]$Peers = "",
  [string]$FeeWalletKey = "",
  [switch]$FeeBurnTask,
  [string]$FeeBurnEvmRpc = "https://robinhood-mainnet.gateway.tatum.io",
  [switch]$Force,
  [switch]$Check
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$TaskName = "LoveriverEntangle"
$WatchTaskName = "LoveriverEntangleWatchdog"
$BurnTaskName = "LoveriverEntangleFeeBurn"
$Repo = "https://github.com/emeraldjewels4-rgb/fiatlord.git"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $Check -and -not $isAdmin) {
  throw "Run this script as Administrator."
}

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

function Assert-PortsFree {
  $inUse = @()
  foreach ($port in @($P2PPort, $RpcPort)) {
    foreach ($listener in @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
      $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
      $name = if ($owner) { $owner.ProcessName } else { "unknown process" }
      $inUse += "TCP $port is in use by $name (PID $($listener.OwningProcess))."
    }
  }
  if ($inUse.Count -gt 0) {
    $details = $inUse -join [Environment]::NewLine
    throw ($details + [Environment]::NewLine +
      "Stop the old node before you run the installer. If it is the scheduled task, run:" + [Environment]::NewLine +
      "  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue" + [Environment]::NewLine +
      "If it is a manual process, stop its PID. Do not continue until TCP $P2PPort and TCP $RpcPort are free.")
  }
}

if ($Check) {
  Write-Step "Preflight check (no changes)"
  $results = @()

  $results += [pscustomobject]@{
    Check = "Administrator"
    Pass = $isAdmin
    Detail = if ($isAdmin) { "elevated" } else { "run as Administrator" }
  }

  $nodeExe = Get-NodeExe
  $results += [pscustomobject]@{
    Check = "Node.js 24"
    Pass = [bool]$nodeExe
    Detail = if ($nodeExe) { "$(& $nodeExe --version) at $nodeExe" } else { "not found; install Node.js 24" }
  }

  $minFree = 1GB
  $installRoot = [IO.Path]::GetFullPath($InstallDir)
  $roots = @([IO.Path]::GetPathRoot($installRoot), [IO.Path]::GetPathRoot("$env:SystemDrive\")) |
    Select-Object -Unique
  foreach ($root in $roots) {
    $device = $root.TrimEnd("\")
    $disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$device'" -ErrorAction SilentlyContinue
    if (-not $disk) {
      $results += [pscustomobject]@{
        Check = "Free disk $device"
        Pass = $false
        Detail = "drive not found"
      }
      continue
    }
    $free = [double]$disk.FreeSpace
    $results += [pscustomobject]@{
      Check = "Free disk $device"
      Pass = ($free -ge $minFree)
      Detail = ("{0:N1} GB free; need {1:N0} GB" -f ($free / 1GB), ($minFree / 1GB))
    }
  }

  foreach ($port in @($P2PPort, $RpcPort)) {
    $listener = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
    if ($listener.Count -gt 0) {
      $owner = Get-Process -Id $listener[0].OwningProcess -ErrorAction SilentlyContinue
      $ownerName = if ($owner) { $owner.ProcessName } else { "unknown process" }
      $results += [pscustomobject]@{
        Check = "TCP $port"
        Pass = $false
        Detail = "in use by $ownerName (PID $($listener[0].OwningProcess)); stop the old node before install"
      }
    } else {
      $results += [pscustomobject]@{
        Check = "TCP $port"
        Pass = $true
        Detail = "free"
      }
    }
  }

  $configPath = Join-Path $InstallDir "chain\chain.config.json"
  try {
    if (Test-Path $configPath) {
      $cfg = Get-Content -Path $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } else {
      $cfg = Invoke-RestMethod -Uri "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/$Branch/chain/chain.config.json" -UseBasicParsing
    }
    $allocations = @($cfg.genesis.allocations)
    $expectedEach = [decimal]999999999000000000
    $wrong = @($allocations | Where-Object { [decimal]$_.amount -ne $expectedEach }).Count
    $unique = @($allocations | ForEach-Object { $_.address } | Sort-Object -Unique).Count
    $total = [decimal]0
    foreach ($allocation in $allocations) { $total += [decimal]$allocation.amount }
    $problems = @()
    if ($cfg.chainId -ne "loveriver-entangle-1") { $problems += "chain id" }
    if ($allocations.Count -ne 9999) { $problems += "wallet count" }
    if ($wrong -ne 0) { $problems += "wallet amount" }
    if ($unique -ne 9999) { $problems += "duplicate addresses" }
    if ($null -ne $cfg.genesis.maxSupply) { $problems += "max supply" }
    if (-not $cfg.fees.enabled) { $problems += "fees disabled" }
    if ([string]::IsNullOrWhiteSpace($cfg.fees.wallets.nightowl)) { $problems += "fee wallet" }
    $detail = "chain $($cfg.chainId); $($allocations.Count) wallets; $unique unique; 9999999990 NIGHTOWL each; total $total units; maxSupply $(if ($null -eq $cfg.genesis.maxSupply) { 'none' } else { $cfg.genesis.maxSupply }); fees $(if ($cfg.fees.enabled) { 'on' } else { 'off' })"
    if ($problems.Count -gt 0) { $detail = "problems: $($problems -join ', '); $detail" }
    $results += [pscustomobject]@{
      Check = "chain.config.json"
      Pass = ($problems.Count -eq 0)
      Detail = $detail
    }
  } catch {
    $results += [pscustomobject]@{
      Check = "chain.config.json"
      Pass = $false
      Detail = $_.Exception.Message
    }
  }

  Write-Host ""
  foreach ($result in $results) {
    $color = if ($result.Pass) { "Green" } else { "Red" }
    $label = if ($result.Pass) { "PASS" } else { "FAIL" }
    Write-Host ("{0,-20} {1,-4} {2}" -f $result.Check, $label, $result.Detail) -ForegroundColor $color
  }
  $failed = @($results | Where-Object { -not $_.Pass }).Count
  Write-Host ""
  if ($failed -gt 0) {
    Write-Host "$failed check(s) failed. Nothing was changed." -ForegroundColor Red
    exit 1
  }
  Write-Host "All checks passed. Nothing was changed." -ForegroundColor Green
  exit 0
}

Write-Step "Checking that TCP $P2PPort and TCP $RpcPort are free"
Assert-PortsFree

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

$temp = $null
$source = $null
if ($SourceRoot -ne "") {
  $localRoot = [IO.Path]::GetFullPath($SourceRoot)
  if (-not (Test-Path (Join-Path $localRoot "chain\chain.config.json"))) {
    throw "SourceRoot $localRoot does not contain chain\chain.config.json"
  }
  $source = Get-Item $localRoot
} elseif (Test-Path (Join-Path $PSScriptRoot "chain\chain.config.json")) {
  $source = Get-Item $PSScriptRoot
}

if (-not $source) {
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
}

$chainDir = Join-Path $InstallDir "chain"
if (Test-Path $chainDir) {
  if (-not $Force) {
    throw "$chainDir already exists. Use -Force to replace the code. Data and keys are kept."
  }
  Remove-Item -Path $chainDir -Recurse -Force
}
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
Copy-Item -Path (Join-Path $source.FullName "chain") -Destination $InstallDir -Recurse -Force
if ($temp) { Remove-Item -Path $temp -Recurse -Force -ErrorAction SilentlyContinue }

Write-Step "Preparing data folders"
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "data") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "fee-wallets") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $DataDir "logs") -Force | Out-Null

Write-Step "Installing chain packages"
$npm = Join-Path (Split-Path $nodeExe) "npm.cmd"
if (-not (Test-Path $npm)) {
  $npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if ($npmCommand) { $npm = $npmCommand.Source } else { throw "npm was not found. Reinstall Node.js 24." }
}
Push-Location $chainDir
try {
  & $npm ci --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE." }
} finally {
  Pop-Location
}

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
  # SYSTEM needs Delete as well as Read: the burn removes the key after it confirms.
  & icacls.exe $feeDest /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" | Out-Null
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

Write-Step "Checking that the ports are still free"
Assert-PortsFree

Write-Step "Checking that the node starts"
$probe = Start-Process -FilePath "cmd.exe" -ArgumentList "/c `"$startPath`"" -WorkingDirectory $chainDir -WindowStyle Hidden -PassThru
$probeStatus = $null
for ($i = 0; $i -lt 60; $i++) {
  try {
    $probeStatus = Invoke-RestMethod -Uri "http://127.0.0.1:$RpcPort/api/status" -TimeoutSec 2
    break
  } catch {
    Start-Sleep -Seconds 1
  }
}
if (-not $probeStatus) {
  Write-Host ""
  Write-Host "The node did not start from start-node.cmd. The tasks were not registered." -ForegroundColor Yellow
  & taskkill.exe /PID $probe.Id /T /F 2>$null | Out-Null
  $logPath = Join-Path $DataDir "logs\node.log"
  if (Test-Path $logPath) {
    Write-Host "Last 40 log lines:"
    Get-Content -Path $logPath -Tail 40
  }
  throw "The node start check failed. Fix the error above and run the installer again."
}
& taskkill.exe /PID $probe.Id /T /F 2>$null | Out-Null
for ($i = 0; $i -lt 20; $i++) {
  $busy = @()
  foreach ($port in @($RpcPort, $P2PPort)) {
    $busy += @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
  }
  if ($busy.Count -eq 0) { break }
  Start-Sleep -Milliseconds 500
}
if ($busy.Count -gt 0) {
  throw "The test node is still listening on $RpcPort or $P2PPort. Stop it and run the installer again."
}
Write-Host "Node start check passed: chain $($probeStatus.chainId), height $($probeStatus.height)."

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

Write-Step "Registering the watchdog task"
$watchdogFile = Join-Path $PSScriptRoot "watchdog.ps1"
if (-not (Test-Path $watchdogFile)) {
  $watchdogFile = Join-Path $chainDir "deploy\windows\watchdog.ps1"
}
if (-not (Test-Path $watchdogFile)) {
  $watchdogUrl = "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/$Branch/chain/deploy/windows/watchdog.ps1"
  $watchdogFile = Join-Path $env:TEMP ("nightowl-watchdog-" + [guid]::NewGuid().ToString("N") + ".ps1")
  Invoke-WebRequest -Uri $watchdogUrl -OutFile $watchdogFile -UseBasicParsing
}
$watchdogTemplate = Get-Content -Path $watchdogFile -Raw -Encoding UTF8
$watchdogSource = $watchdogTemplate.Replace("__DATA_DIR__", $DataDir).Replace("__RPC_PORT__", [string]$RpcPort).Replace("__TASK_NAME__", $TaskName)
$watchdogPath = Join-Path $DataDir "watchdog.ps1"
Set-Content -Path $watchdogPath -Value $watchdogSource -Encoding ASCII
$watchAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$watchdogPath`""
$watchTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$watchSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 4)
Register-ScheduledTask -TaskName $WatchTaskName -Action $watchAction -Trigger $watchTrigger -Settings $watchSettings -Principal $principal -Force | Out-Null

try {
  & powercfg.exe /change standby-timeout-ac 0 | Out-Null
  & powercfg.exe /change hibernate-timeout-ac 0 | Out-Null
  Write-Host "Sleep and hibernate are off while the server is on AC power."
} catch {
  Write-Warning "Could not change sleep settings. Set sleep to Never by hand."
}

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

if ($FeeBurnTask) {
  Write-Step "Registering the monthly fee burn"
  $burnPath = Join-Path $chainDir "burn-fees.cmd"
  $burnArgs = "--rpc=http://127.0.0.1:$RpcPort"
  if ($FeeBurnEvmRpc -ne "") { $burnArgs += " --evm-rpc=$FeeBurnEvmRpc" }
  $burnLines = @(
    "@echo off",
    "cd /d `"$chainDir`"",
    "set `"CHAIN_CONFIG=$configPath`"",
    "set `"CHAIN_DATA_DIR=$DataDir\data`"",
    "set `"CHAIN_FEES_DIR=$DataDir\fee-wallets`"",
    "`"$nodeExe`" src\cli.ts fee-wallet burn-all $burnArgs >> `"$DataDir\logs\fee-burn.log`" 2>&1"
  )
  Set-Content -Path $burnPath -Value $burnLines -Encoding ASCII

  $now = Get-Date
  $start = Get-Date -Year $now.Year -Month $now.Month -Day 1 -Hour 3 -Minute 0 -Second 0
  if ($start -le $now) { $start = $start.AddMonths(1) }

  $service = New-Object -ComObject "Schedule.Service"
  $service.Connect()
  $root = $service.GetFolder("\")
  $definition = $service.NewTask(0)
  $definition.RegistrationInfo.Description = "Burn the NIGHTOWL fee wallets monthly. Deletes each key after a confirmed burn."
  $definition.Principal.UserId = "SYSTEM"
  $definition.Principal.LogonType = 5
  $definition.Principal.RunLevel = 1

  $trigger = $definition.Triggers.Create(4)
  $trigger.DaysOfMonth = 1
  $trigger.MonthsOfYear = 0x0FFF
  $trigger.StartBoundary = $start.ToString("yyyy-MM-ddTHH:mm:ss")
  $trigger.RandomDelay = "PT15M"
  $trigger.Enabled = $true

  $action = $definition.Actions.Create(0)
  $action.Path = "cmd.exe"
  $action.Arguments = "/c `"$burnPath`""
  $action.WorkingDirectory = $chainDir

  $definition.Settings.Enabled = $true
  $definition.Settings.StartWhenAvailable = $true
  $definition.Settings.ExecutionTimeLimit = "PT30M"
  $definition.Settings.MultipleInstances = 2
  $definition.Settings.DisallowStartIfOnBatteries = $false
  $definition.Settings.StopIfGoingOnBatteries = $false

  $root.RegisterTaskDefinition($BurnTaskName, $definition, 6, "SYSTEM", $null, 5, $null) | Out-Null
  Write-Host "Monthly fee burn task $BurnTaskName is set for day 1 at 03:00."
  if ($FeeWalletKey -eq "") {
    Write-Warning "No fee wallet key was installed. The burn task fails until a key is in $DataDir\fee-wallets."
  }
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
if ($FeeBurnTask) {
  Write-Host "  burn       $BurnTaskName (day 1, 03:00; logs\fee-burn.log)"
}
Write-Host "  watchdog   $WatchTaskName (every 5 min; logs\watchdog.log)"
Write-Host ""
Write-Host "Back up $(Join-Path $DataDir 'miner.json'). It is the only copy of the node key."
Write-Host "For an encrypted backup of keys and data, see chain\scripts\backup.mjs."
Write-Host "Open TCP $P2PPort in the VPS provider firewall too, if it has one."
