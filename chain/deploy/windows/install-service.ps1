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
  Check the machine and the chain config, then exit. It does not install,
  write files, or change the task or firewall. Exit code 0 means ready; 1
  means a check failed.

.PARAMETER Profile
  Chain profile. Only entangle is supported; other values stop with an error.

.PARAMETER FeeBurnTask
  Add a monthly task that burns the fee wallets on day 1 at 03:00 server time.
  The burn deletes each fee-wallet key after a confirmed transfer.

.PARAMETER FeeBurnEvmRpc
  EVM JSON-RPC endpoint for EVM fee-wallet burns. Defaults to the Robinhood EVM
  gateway (https://robinhood-mainnet.gateway.tatum.io). The Bitcoin JSON-RPC
  gateway does not accept EVM calls. It is used only with -FeeBurnTask.

.PARAMETER BackupTask
  Add a daily task that writes an encrypted backup of the data folder to
  -BackupDir, runs a restore check, and removes old backups. The installer asks
  for the backup passphrase in a masked prompt. The passphrase is stored only
  as a Windows DPAPI-encrypted blob in the registry, readable by SYSTEM and
  Administrators; it is never written to a file or passed on a command line.

.PARAMETER BackupDir
  Folder for encrypted backup files. Default:
  C:\ProgramData\loveriver-entangle-backups. It must be outside -DataDir. It is
  used only with -BackupTask.

.PARAMETER BackupKeep
  Number of daily backup files to keep (1-3650). Default: 14. It is used only
  with -BackupTask.

.PARAMETER BackupPassphraseStdin
  Read the backup passphrase as one line from redirected standard input. Use
  this for automation; the passphrase is not put in an argument or a file. It
  is used only with -BackupTask. Without it, the installer uses a masked prompt.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -OpenFirewall

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -Check

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1 -NoMine -Peers 93.127.143.110:8443
#>
[CmdletBinding()]
param(
  [string]$Profile = "entangle",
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
  [switch]$BackupTask,
  [string]$BackupDir = "C:\ProgramData\loveriver-entangle-backups",
  [int]$BackupKeep = 14,
  [switch]$BackupPassphraseStdin,
  [switch]$Force,
  [switch]$Check,
  [string]$Profile = "entangle"
)

$ErrorActionPreference = "Stop"
if ($Profile -ne "entangle") {
  throw "This script supports only the Entangle profile; got '$Profile'."
}
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if ($Profile -ne "entangle") {
  throw "install-service.ps1 supports only the Entangle profile. This release refuses Ember, Tide and any other profile."
}
$TaskName = "LoveriverEntangle"
$WatchTaskName = "LoveriverEntangleWatchdog"
$BurnTaskName = "LoveriverEntangleFeeBurn"
$BackupTaskName = "LoveriverEntangleBackup"
$Repo = "https://github.com/emeraldjewels4-rgb/fiatlord.git"
$ExpectedChainId = "loveriver-entangle-1"
$ExpectedConfigSha256 = "343464bb6871ac30d2aab32b4f78958de5b49ce59eee1c4a6bdc6747f6b46069"
$ExpectedGenesisHash = "0000014a08bee4bd20aaf5cfe7691ad8318418e5ea2a7d63fa0e5ac32c020ce7"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $Check -and -not $isAdmin) {
  throw "Run this script as Administrator."
}
if ($BackupKeep -lt 1 -or $BackupKeep -gt 3650) {
  throw "-BackupKeep must be between 1 and 3650."
}
if ($BackupPassphraseStdin -and -not $BackupTask) {
  throw "-BackupPassphraseStdin is used only with -BackupTask."
}
if ([string]::IsNullOrWhiteSpace($BackupDir)) {
  throw "-BackupDir must be a non-empty folder path."
}
$backupRoot = [IO.Path]::GetFullPath($BackupDir)
if ($BackupTask) {
  $dataRoot = [IO.Path]::GetFullPath($DataDir).TrimEnd("\") + "\"
  if (($backupRoot.TrimEnd("\") + "\").StartsWith($dataRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw "-BackupDir must be outside -DataDir so backups do not include themselves: $backupRoot"
  }
}

function Write-Step([string]$Text) {
  Write-Host ""
  Write-Host "==> $Text" -ForegroundColor Cyan
}

function Get-Sha256Hex([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

function Convert-SecureStringToPlain([securestring]$Secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringUni($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Invoke-CaptureProcess {
  param(
    [string]$FilePath,
    [string]$Arguments,
    [string]$StandardInput
  )
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $FilePath
  $info.Arguments = $Arguments
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $info
  if (-not $process.Start()) { throw "Could not start $FilePath." }
  try {
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    try {
      $process.StandardInput.WriteLine($StandardInput)
    } catch {}
    try {
      $process.StandardInput.Close()
    } catch {}
    $process.WaitForExit()
    return @{
      ExitCode = $process.ExitCode
      StdOut = [string]$outTask.Result
      StdErr = [string]$errTask.Result
    }
  } finally {
    $process.Dispose()
  }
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

  if ($BackupTask) {
    $tarCommand = Get-Command tar.exe -ErrorAction SilentlyContinue
    $results += [pscustomobject]@{
      Check = "tar.exe"
      Pass = [bool]$tarCommand
      Detail = if ($tarCommand) { $tarCommand.Source } else { "not found; needed by the encrypted backup task" }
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
    $configHash = $null
    if (Test-Path $configPath) {
      $configHash = Get-Sha256Hex $configPath
      $cfg = Get-Content -Path $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } else {
      $client = New-Object System.Net.WebClient
      try {
        $bytes = $client.DownloadData("https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/$Branch/chain/chain.config.json")
      } finally {
        $client.Dispose()
      }
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        $configHash = ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace "-", "").ToLowerInvariant()
      } finally {
        $sha.Dispose()
      }
      $cfg = ([System.Text.Encoding]::UTF8.GetString($bytes)) | ConvertFrom-Json
    }
    $allocations = @($cfg.genesis.allocations)
    $expectedEach = [decimal]999999999000000000
    $wrong = @($allocations | Where-Object { [decimal]$_.amount -ne $expectedEach }).Count
    $unique = @($allocations | ForEach-Object { $_.address } | Sort-Object -Unique).Count
    $total = [decimal]0
    foreach ($allocation in $allocations) { $total += [decimal]$allocation.amount }
    $problems = @()
    if ($cfg.chainId -ne $ExpectedChainId) { $problems += "chain id" }
    if ($allocations.Count -ne 9999) { $problems += "wallet count" }
    if ($wrong -ne 0) { $problems += "wallet amount" }
    if ($unique -ne 9999) { $problems += "duplicate addresses" }
    if ($configHash -ne $ExpectedConfigSha256) { $problems += "config SHA-256" }
    if ($total -ne [decimal]"9998999990001000000000") { $problems += "total supply" }
    if ($null -ne $cfg.genesis.maxSupply) { $problems += "max supply" }
    if (-not $cfg.fees.enabled) { $problems += "fees disabled" }
    if ([string]::IsNullOrWhiteSpace($cfg.fees.wallets.nightowl)) { $problems += "fee wallet" }
    $detail = "sha256 $configHash; chain $($cfg.chainId); $($allocations.Count) wallets; $unique unique; 9999999990 NIGHTOWL each; total $total units; maxSupply $(if ($null -eq $cfg.genesis.maxSupply) { 'none' } else { $cfg.genesis.maxSupply }); fees $(if ($cfg.fees.enabled) { 'on' } else { 'off' })"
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

$sourceConfigPath = Join-Path $source.FullName "chain\chain.config.json"
$sourceConfigHash = Get-Sha256Hex $sourceConfigPath
if ($sourceConfigHash -ne $ExpectedConfigSha256) {
  throw "chain.config.json SHA-256 is $sourceConfigHash, expected $ExpectedConfigSha256. Refusing to install a different chain config."
}
Write-Host "chain.config.json SHA-256 matches $ExpectedConfigSha256"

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
$configPath = Join-Path $chainDir "chain.config.json"
$installedConfigHash = Get-Sha256Hex $configPath
if ($installedConfigHash -ne $ExpectedConfigSha256) {
  throw "The installed chain.config.json SHA-256 is $installedConfigHash, expected $ExpectedConfigSha256."
}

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
if ($probeStatus.chainId -ne $ExpectedChainId -or $probeStatus.genesisHash -ne $ExpectedGenesisHash) {
  throw "The test node reports chain $($probeStatus.chainId) and genesis $($probeStatus.genesisHash), not $ExpectedChainId and $ExpectedGenesisHash. Check chain.config.json and the data folder."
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
$watchdogSource = $watchdogTemplate.Replace("__DATA_DIR__", $DataDir).Replace("__RPC_PORT__", [string]$RpcPort).Replace("__P2P_PORT__", [string]$P2PPort).Replace("__CONFIG_PATH__", $configPath).Replace("__TASK_NAME__", $TaskName)
if ($watchdogSource -match "__[A-Z_]+__") {
  throw "watchdog.ps1 still has an unreplaced placeholder: $($Matches[0]). Update install-service.ps1 and watchdog.ps1 together."
}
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
if ($status.chainId -ne $ExpectedChainId -or $status.genesisHash -ne $ExpectedGenesisHash) {
  throw "The node is on the wrong chain: chainId $($status.chainId), genesis $($status.genesisHash). Expected $ExpectedChainId and $ExpectedGenesisHash."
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

if ($BackupTask) {
  Write-Step "Registering the daily encrypted backup"
  $tarCommand = Get-Command tar.exe -ErrorAction SilentlyContinue
  if (-not $tarCommand) {
    throw "tar.exe was not found. It ships with Windows Server 2019 and newer and is needed by the encrypted backup."
  }
  $backupEngine = Join-Path (Join-Path $chainDir "scripts") "backup.mjs"
  if (-not (Test-Path $backupEngine)) {
    throw "Backup script not found: $backupEngine"
  }

  $backupTemplateFile = Join-Path $PSScriptRoot "backup.ps1"
  if (-not (Test-Path $backupTemplateFile)) {
    $backupTemplateFile = Join-Path (Join-Path (Join-Path $chainDir "deploy") "windows") "backup.ps1"
  }
  if (-not (Test-Path $backupTemplateFile)) {
    $backupTemplateUrl = "https://raw.githubusercontent.com/emeraldjewels4-rgb/fiatlord/$Branch/chain/deploy/windows/backup.ps1"
    $backupTemplateFile = Join-Path $env:TEMP ("nightowl-backup-" + [guid]::NewGuid().ToString("N") + ".ps1")
    Invoke-WebRequest -Uri $backupTemplateUrl -OutFile $backupTemplateFile -UseBasicParsing
  }
  $backupTemplate = Get-Content -Path $backupTemplateFile -Raw -Encoding UTF8
  $backupSource = $backupTemplate.Replace("__DATA_DIR__", $DataDir).Replace("__CHAIN_DIR__", $chainDir).Replace("__BACKUP_DIR__", $backupRoot).Replace("__NODE_EXE__", $nodeExe).Replace("__BACKUP_KEEP__", [string]$BackupKeep)
  if ($backupSource -match "__[A-Z_]+__") {
    throw "backup.ps1 still has an unreplaced placeholder: $($Matches[0]). Update install-service.ps1 and backup.ps1 together."
  }
  $backupPath = Join-Path $DataDir "backup.ps1"
  Set-Content -Path $backupPath -Value $backupSource -Encoding ASCII

  New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
  & icacls.exe $backupRoot /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" | Out-Null

  Write-Host "The backup passphrase encrypts every backup. Keep it safe outside this server too."
  Write-Host "It is not written to a file or passed on a command line."
  $backupPlain = $null
  if ($BackupPassphraseStdin) {
    if (-not [Console]::IsInputRedirected) {
      throw "-BackupPassphraseStdin needs one line on redirected standard input. Run without it for a masked prompt."
    }
    # Read the whole redirected stream so a trailing CR/LF from the caller's
    # WriteLine cannot survive into the passphrase on Windows PowerShell 5.1.
    # Use the raw standard-input stream (not [Console]::In, which can return
    # empty on redirected input under .NET Framework) decoded as UTF-8.
    $stdinStream = [Console]::OpenStandardInput()
    $stdinReader = New-Object System.IO.StreamReader($stdinStream, [System.Text.Encoding]::UTF8)
    try {
      $backupPlain = $stdinReader.ReadToEnd()
    } finally {
      $stdinReader.Close()
    }
    if ($null -ne $backupPlain) {
      if ($backupPlain.Length -gt 0 -and $backupPlain[0] -eq [char]0xFEFF) { $backupPlain = $backupPlain.Substring(1) }
      $backupPlain = $backupPlain.TrimEnd([char[]]@("`r", "`n"))
    }
  } else {
    if ([Console]::IsInputRedirected) {
      throw "The backup passphrase needs an interactive console. Use -BackupPassphraseStdin from a pipe for automation."
    }
    $firstSecure = Read-Host -AsSecureString "Backup passphrase (12 to 256 printable ASCII characters)"
    $first = Convert-SecureStringToPlain $firstSecure
    $secondSecure = Read-Host -AsSecureString "Repeat backup passphrase"
    $second = Convert-SecureStringToPlain $secondSecure
    if ($first -cne $second) {
      throw "The backup passphrases do not match."
    }
    $backupPlain = $first
  }
  if ([string]::IsNullOrEmpty($backupPlain) -or $backupPlain.Length -lt 12 -or $backupPlain.Length -gt 256 -or $backupPlain -notmatch '^[\x20-\x7E]+$') {
    throw "The backup passphrase must be 12 to 256 printable ASCII characters on one line."
  }
  $setArguments = "-NoProfile -ExecutionPolicy Bypass -File `"$backupPath`" -SetPassphrase -PassphraseStdin"
  $setResult = Invoke-CaptureProcess -FilePath "powershell.exe" -Arguments $setArguments -StandardInput $backupPlain
  $backupPlain = $null
  if ($setResult.ExitCode -ne 0) {
    throw "Could not store the backup passphrase: $($setResult.StdErr.Trim()) $($setResult.StdOut.Trim())"
  }

  $service = New-Object -ComObject "Schedule.Service"
  $service.Connect()
  $root = $service.GetFolder("\")
  $definition = $service.NewTask(0)
  $definition.RegistrationInfo.Description = "Create and verify a daily encrypted backup of the NIGHTOWL node data."
  $definition.Principal.UserId = "SYSTEM"
  $definition.Principal.LogonType = 5
  $definition.Principal.RunLevel = 1

  $backupTrigger = $definition.Triggers.Create(2)
  $backupTrigger.DaysInterval = 1
  $now = Get-Date
  $backupStart = Get-Date -Year $now.Year -Month $now.Month -Day $now.Day -Hour 3 -Minute 30 -Second 0
  if ($backupStart -le $now) { $backupStart = $backupStart.AddDays(1) }
  $backupTrigger.StartBoundary = $backupStart.ToString("yyyy-MM-ddTHH:mm:ss")
  $backupTrigger.RandomDelay = "PT15M"
  $backupTrigger.Enabled = $true

  $backupAction = $definition.Actions.Create(0)
  $backupAction.Path = "powershell.exe"
  $backupAction.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$backupPath`""
  $backupAction.WorkingDirectory = $chainDir

  $definition.Settings.Enabled = $true
  $definition.Settings.StartWhenAvailable = $true
  $definition.Settings.ExecutionTimeLimit = "PT30M"
  $definition.Settings.MultipleInstances = 2
  $definition.Settings.DisallowStartIfOnBatteries = $false
  $definition.Settings.StopIfGoingOnBatteries = $false

  $root.RegisterTaskDefinition($BackupTaskName, $definition, 6, "SYSTEM", $null, 5, $null) | Out-Null
  Write-Host "Daily encrypted backup task $BackupTaskName is set for 03:30 server time; keeps $BackupKeep backup(s) in $backupRoot."
}

$miner = Get-Content -Path $minerPath -Raw -Encoding UTF8 | ConvertFrom-Json
Write-Host ""
Write-Host "NIGHTOWL node is running." -ForegroundColor Green
Write-Host "  chain id   $($status.chainId)"
Write-Host "  height     $($status.height)"
Write-Host "  genesis    $($status.genesisHash)"
Write-Host "  config     sha256 $ExpectedConfigSha256"
Write-Host "  miner      $($miner.address)"
Write-Host "  p2p        $P2PPort (public)"
Write-Host "  api        http://127.0.0.1:$RpcPort/api/status (loopback only)"
Write-Host "  data       $DataDir"
Write-Host "  log        $(Join-Path $DataDir 'logs\node.log')"
if ($FeeBurnTask) {
  Write-Host "  burn       $BurnTaskName (day 1, 03:00; logs\fee-burn.log)"
}
if ($BackupTask) {
  Write-Host "  backup     $BackupTaskName (daily, 03:30; keeps $BackupKeep; logs\backup.log; $backupRoot)"
}
Write-Host "  watchdog   $WatchTaskName (every 5 min; logs\watchdog.log; restart limit 3 per 60 min)"
Write-Host ""
Write-Host "Back up $(Join-Path $DataDir 'miner.json'). It is the only copy of the node key."
if ($BackupTask) {
  Write-Host "Keep the backup passphrase and a copy of the encrypted backups outside this server."
} else {
  Write-Host "For the daily encrypted backup and restore check, rerun with -Force -BackupTask."
}
Write-Host "Restore check: node scripts\backup.mjs check --in <file> --passphrase-stdin"
Write-Host "Open TCP $P2PPort in the VPS provider firewall too, if it has one."
