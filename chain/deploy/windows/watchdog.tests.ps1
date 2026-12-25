# Tests for chain/deploy/windows/watchdog.ps1.
#
# Run with Windows PowerShell 5.1 or PowerShell 7:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\chain\deploy\windows\watchdog.tests.ps1
#
# The tests replace the install placeholders, dot-source the installed copy in
# library mode, and mock the API, clock, disk, scheduled task, process and port
# commands. They change nothing outside a temporary folder.

$ErrorActionPreference = "Stop"
$script:Passed = 0
$script:Failed = 0

function Write-TestResult([bool]$Ok, [string]$Message) {
  if ($Ok) {
    $script:Passed++
  } else {
    $script:Failed++
    Write-Host "FAIL: $Message" -ForegroundColor Red
  }
}

function Assert-Equal($Expected, $Actual, [string]$Message) {
  $same = ($Expected -eq $Actual)
  if (-not $same) { $Message = "$Message (expected [$Expected], got [$Actual])" }
  Write-TestResult $same $Message
}

function Assert-True([bool]$Condition, [string]$Message) {
  Write-TestResult $Condition $Message
}

function Assert-Contains([string]$Text, [string]$Needle, [string]$Message) {
  $ok = $Text.Contains($Needle)
  if (-not $ok) { $Message = "$Message (missing [$Needle])" }
  Write-TestResult $ok $Message
}

function Assert-NotContains([string]$Text, [string]$Needle, [string]$Message) {
  $ok = -not $Text.Contains($Needle)
  if (-not $ok) { $Message = "$Message (found [$Needle])" }
  Write-TestResult $ok $Message
}

$watchdogTemplate = Join-Path $PSScriptRoot "watchdog.ps1"
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ("nightowl-watchdog-tests-" + [guid]::NewGuid().ToString("N"))
$testData = Join-Path $testRoot "data"
$testLogs = Join-Path $testData "logs"
$testStatePath = Join-Path $testData "watchdog-state.json"
$testChainDir = Join-Path $testRoot "chain"
$testConfigPath = Join-Path $testChainDir "chain.config.json"
$repoConfigPath = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "chain.config.json"
$expectedConfigSha256 = "45416bff3f50896019991ac260b656a4644dfc97054ee35dd6133106a0404117"
$expectedGenesisHash = "0000011237b8472ff38448c6a3527f18f6aa2a2d16ccd005a1c274a109eed491"
New-Item -ItemType Directory -Path $testLogs -Force | Out-Null
New-Item -ItemType Directory -Path $testChainDir -Force | Out-Null

$installedWatchdog = Join-Path $testRoot "watchdog.ps1"
$template = Get-Content -LiteralPath $watchdogTemplate -Raw -Encoding UTF8
$installed = $template.Replace("__DATA_DIR__", $testData).Replace("__RPC_PORT__", "18545").Replace("__P2P_PORT__", "28100").Replace("__CONFIG_PATH__", $testConfigPath).Replace("__TASK_NAME__", "LoveriverEntangleTest")
Set-Content -LiteralPath $installedWatchdog -Value $installed -Encoding UTF8

# Load the watchdog functions only; the cycle is called by the tests below.
. $installedWatchdog -LibraryOnly

function New-ApiAnswer($Data) {
  return @{ ok = $true; data = $Data; error = $null }
}

function New-ApiError([string]$Message) {
  return @{ ok = $false; data = $null; error = $Message }
}

function New-ApiStatus {
  param(
    [int]$Height = 42,
    [int]$Peers = 0,
    [string]$ChainId = "loveriver-entangle-1",
    [string]$Genesis = "0000011237b8472ff38448c6a3527f18f6aa2a2d16ccd005a1c274a109eed491"
  )
  return New-ApiAnswer ([pscustomobject]@{
    chainId = $ChainId
    genesisHash = $Genesis
    height = $Height
    peers = $Peers
  })
}

# Reset the mock world and every threshold the tests may change.
function Reset-Mock {
  if (Test-Path -LiteralPath $testData) { Remove-Item -LiteralPath $testData -Recurse -Force }
  New-Item -ItemType Directory -Path $testLogs -Force | Out-Null
  if (-not (Test-Path -LiteralPath $testChainDir)) {
    New-Item -ItemType Directory -Path $testChainDir -Force | Out-Null
  }
  Copy-Item -LiteralPath $repoConfigPath -Destination $testConfigPath -Force
  $script:WatchdogLogMaxBytes = 1MB
  $script:NodeLogMaxBytes = 20MB
  $script:FeeBurnLogMaxBytes = 5MB
  $script:StallMinutes = 15
  $script:MiningStallMinutes = 60
  $script:RestartLimit = 3
  $script:RestartWindowMinutes = 60
  $script:BackoffMinutes = @(10, 20, 30)
  $script:MinFreeDiskGB = 1
  $script:ApiTimeoutSeconds = 5
  $script:TaskStopWaitSeconds = 2
  $script:PortFreeWaitSeconds = 10
  $script:StartupWaitSeconds = 30

  $script:Mock = @{
    Now = ConvertTo-WatchDate "2026-12-20T09:00:00Z"
    FreeBytes = [int64](10GB)
    Api = @{}
    StatusAfterStart = $null
    StartOk = $true
    Started = 0
    Stopped = 0
    NodeProcesses = @()
    Ports = @()
    Killed = @()
    Posts = @()
    FailWebhook = $false
  }
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  $script:Mock.Api["/api/peers"] = New-ApiAnswer ([pscustomobject]@{ nodeId = "node-a"; peers = @() })
  $script:Mock.Api["/api/mining"] = New-ApiAnswer ([pscustomobject]@{
    miner = [pscustomobject]@{ configured = $true; running = $true; address = "test-miner" }
  })
}

# Mocks for the Windows and network commands the watchdog wraps.
function Get-WatchdogNow { return $script:Mock.Now }

function Invoke-WatchdogApi {
  param([string]$Path)
  if ($script:Mock.Api.ContainsKey($Path)) { return $script:Mock.Api[$Path] }
  return New-ApiError "no mock answer for $Path"
}

function Invoke-WebRequest {
  param($Uri, $Method, $ContentType, $Body, $TimeoutSec, $MaximumRedirection, [switch]$UseBasicParsing, $ErrorAction)
  $script:Mock.Posts += @{ Uri = [string]$Uri; Method = $Method; Body = $Body; Timeout = $TimeoutSec; Redirects = $MaximumRedirection }
  if ($script:Mock.FailWebhook -and $Uri.Host -eq 'alerts.example.invalid') { throw "failed to reach $Uri" }
  return @{ StatusCode = 200 }
}

function Enable-TestMonitoring([string]$Heartbeat = 'https://heartbeat.example.invalid/token', [string]$Alert = 'https://alerts.example.invalid/secret') {
  @{ heartbeatUrl = $Heartbeat; alertWebhookUrl = $Alert } | ConvertTo-Json |
    Set-Content -LiteralPath (Join-Path $testData 'watchdog-monitoring.json') -Encoding UTF8
}

function Get-WatchdogFreeBytes {
  param([string]$Path)
  return $script:Mock.FreeBytes
}

function Start-WatchdogWait {
  param([int]$Seconds)
}

function Stop-WatchdogNodeTask {
  $script:Mock.Stopped++
}

function Start-WatchdogNodeTask {
  $script:Mock.Started++
  if (-not $script:Mock.StartOk) { return $false }
  if ($null -ne $script:Mock.StatusAfterStart) {
    $script:Mock.Api["/api/status"] = $script:Mock.StatusAfterStart
  }
  return $true
}

function Get-WatchdogNodeProcesses {
  return @($script:Mock.NodeProcesses)
}

function Stop-WatchdogProcess {
  param([int]$ProcessId)
  $script:Mock.Killed += $ProcessId
  $script:Mock.NodeProcesses = @($script:Mock.NodeProcesses | Where-Object { [int]$_.ProcessId -ne $ProcessId })
  $script:Mock.Ports = @($script:Mock.Ports | Where-Object { [int]$_.Pid -ne $ProcessId })
}

function Get-WatchdogPortListeners {
  param([int]$Port)
  return @($script:Mock.Ports | Where-Object { [int]$_.Port -eq $Port })
}

function Set-WatchdogStateFile {
  param(
    [int]$Height = 42,
    [double]$SinceMinutesAgo = 20,
    [datetime[]]$Restarts = @(),
    $NextRestartAt = $null
  )
  $since = $script:Mock.Now.AddMinutes(-$SinceMinutesAgo)
  $restartText = @()
  foreach ($restart in $Restarts) { $restartText += ([datetime]$restart).ToString("o") }
  $nextText = $null
  if ($null -ne $NextRestartAt) { $nextText = ([datetime]$NextRestartAt).ToString("o") }
  $state = [ordered]@{
    height = $Height
    since = $since.ToString("o")
    restarts = $restartText
    nextRestartAt = $nextText
  }
  Set-Content -LiteralPath $testStatePath -Value ($state | ConvertTo-Json -Depth 4) -Encoding UTF8
}

function Get-WatchdogLog {
  $path = Join-Path $testLogs "watchdog.log"
  if (-not (Test-Path -LiteralPath $path)) { return "" }
  return (Get-Content -LiteralPath $path -Raw -Encoding UTF8)
}

function Get-SavedState {
  return (Get-Content -LiteralPath $testStatePath -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Convert-SavedTimestamp($Value) {
  # ConvertFrom-Json converts ISO-8601 strings to DateTime on PowerShell 7,
  # but keeps them as strings on Windows PowerShell 5.1. Normalize both cases
  # through the watchdog's round-trip parser so the comparison is stable.
  if ($Value -is [datetime]) { return $Value }
  return (ConvertTo-WatchDate ([string]$Value))
}

function Set-MiningMock {
  param([bool]$Running, [bool]$Configured = $true)
  $script:Mock.Api["/api/mining"] = New-ApiAnswer ([pscustomobject]@{
    miner = [pscustomobject]@{ configured = $Configured; running = $Running; address = "test-miner" }
  })
}

function Set-PeersMock {
  param([int]$StatusPeers, [int[]]$Heights = @())
  $status = $script:Mock.Api["/api/status"]
  $status.data.peers = $StatusPeers
  $script:Mock.Api["/api/status"] = $status
  $peers = @()
  foreach ($height in $Heights) {
    $peers += [pscustomobject]@{ height = $height; host = "peer"; port = 20100 }
  }
  $script:Mock.Api["/api/peers"] = New-ApiAnswer ([pscustomobject]@{ nodeId = "node-a"; peers = $peers })
}

function Invoke-Test([string]$Name, [scriptblock]$Body) {
  Write-Host "- $Name"
  Reset-Mock
  try {
    & $Body
  } catch {
    $script:Failed++
    Write-Host "FAIL: $Name threw: $($_.Exception.Message)" -ForegroundColor Red
  }
}

Invoke-Test "template placeholders and chain identity" {
  Assert-Contains $template "__DATA_DIR__" "template has the data dir placeholder"
  Assert-Contains $template "__RPC_PORT__" "template has the RPC port placeholder"
  Assert-Contains $template "__P2P_PORT__" "template has the P2P port placeholder"
  Assert-Contains $template "__TASK_NAME__" "template has the task name placeholder"
  Assert-Contains $template "__CONFIG_PATH__" "template has the chain config path placeholder"
  Assert-True (-not ($installed -match "__[A-Z_]+__")) "installed copy has no unreplaced placeholders"
  Assert-Contains $installed "loveriver-entangle-1" "installed copy checks the chain id"
  Assert-Contains $installed $expectedConfigSha256 "installed copy checks the chain config SHA-256"
  Assert-Contains $installed $expectedGenesisHash "installed copy checks the genesis hash"
  Assert-Contains $installed "/api/status" "installed copy reads the status endpoint"
  Assert-Contains $installed "/api/peers" "installed copy reads the peers endpoint"
  Assert-Contains $installed "/api/mining" "installed copy reads the mining endpoint"
  Assert-Equal 18545 $RpcPort "installed RPC port comes from the placeholder"
  Assert-Equal 28100 $P2pPort "installed P2P port comes from the placeholder"
  Assert-Equal $testConfigPath $ConfigPath "installed config path comes from the placeholder"
}

Invoke-Test "shipped chain config matches the pinned SHA-256 and figures" {
  $hash = (Get-FileHash -LiteralPath $repoConfigPath -Algorithm SHA256).Hash.ToLowerInvariant()
  Assert-Equal $expectedConfigSha256 $hash "chain.config.json SHA-256 matches the pinned value"
  $cfg = Get-Content -LiteralPath $repoConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  Assert-Equal "loveriver-entangle-1" $cfg.chainId "config chain id"
  Assert-Equal 1797076800000 ([int64]$cfg.genesis.timestamp) "genesis time is 2026-12-12 12:00:00 UTC"
  Assert-Equal 4000000 ([int]$cfg.genesis.difficulty) "genesis difficulty is 4,000,000"
  Assert-Equal "100000000" ([string]$cfg.genesis.blockReward) "block reward is 1 NIGHTOWL"
  Assert-Equal 15000 ([int]$cfg.genesis.blockTimeMs) "block time is 15 seconds"
  Assert-Equal 0 ([int]$cfg.genesis.halvingInterval) "halving interval is 0"
  $allocations = @($cfg.genesis.allocations)
  Assert-Equal 9999 $allocations.Count "config has 9,999 wallets"
  $unique = @($allocations | ForEach-Object { $_.address } | Sort-Object -Unique).Count
  Assert-Equal 9999 $unique "all 9,999 wallet addresses are unique"
  $wrong = @($allocations | Where-Object { [string]$_.amount -ne "999999999000000000" }).Count
  Assert-Equal 0 $wrong "every wallet holds 9,999,999,990 NIGHTOWL"
  $total = [decimal]0
  foreach ($allocation in $allocations) { $total += [decimal]$allocation.amount }
  Assert-Equal ([decimal]"9998999990001000000000") $total "starting supply is 99,989,999,900,010 NIGHTOWL"
  Assert-True ($cfg.genesis.PSObject.Properties.Name -contains "maxSupply") "genesis.maxSupply is explicit"
  Assert-True ($null -eq $cfg.genesis.maxSupply) "genesis.maxSupply is null"
  Assert-Equal $expectedConfigSha256 $ExpectedConfigSha256 "watchdog keeps the pinned config SHA-256"
  Assert-Equal $expectedGenesisHash $ExpectedGenesisHash "watchdog keeps the pinned genesis hash"
}

Invoke-Test "wrong chain config SHA-256 is not restarted" {
  Set-Content -LiteralPath $testConfigPath -Value '{"changed":true}' -Encoding ASCII
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 30
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "wrong config SHA-256 exits 1"
  Assert-Equal 0 $script:Mock.Started "wrong config is not restarted"
  Assert-Equal 0 $script:Mock.Stopped "wrong config does not stop the task"
  $log = Get-WatchdogLog
  Assert-Contains $log "ALERT chain config mismatch:" "log records the config mismatch"
  Assert-Contains $log "expected '$expectedConfigSha256'" "log names the expected config SHA-256"
  Assert-Contains $log "Not restarting." "log says a config mismatch is not restarted"
  Assert-NotContains $log "ALERT API did not answer" "a wrong config stops the check before the API fault"
  Assert-NotContains $log "restarting task" "a wrong config never starts a restart"
}

Invoke-Test "missing chain config is a fault without a restart" {
  Remove-Item -LiteralPath $testConfigPath -Force
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 30
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "missing config exits 1"
  Assert-Equal 0 $script:Mock.Started "missing config is not restarted"
  Assert-Equal 0 $script:Mock.Stopped "missing config does not stop the task"
  $log = Get-WatchdogLog
  Assert-Contains $log "ALERT chain config check failed: cannot read" "log records the missing config"
  Assert-NotContains $log "restarting task" "missing config never starts a restart"
}

Invoke-Test "height change updates state without a restart" {
  Set-WatchdogStateFile -Height 41 -SinceMinutesAgo 30
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 1
  Set-PeersMock -StatusPeers 1 -Heights @(42)
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "healthy cycle exits 0"
  Assert-Equal 0 $script:Mock.Started "no restart on a rising height"
  $log = Get-WatchdogLog
  Assert-Contains $log "OK height 42 (was 41); peers 1; mining running" "log records the new height"
  $state = Get-SavedState
  Assert-Equal 42 ([int]$state.height) "state stores the new height"
  Assert-Equal $script:Mock.Now.ToString("o") (Convert-SavedTimestamp $state.since).ToString("o") "state resets the stall time"
}

Invoke-Test "API failure restarts with process and port cleanup and backoff" {
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 20
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $script:Mock.NodeProcesses = @([pscustomobject]@{ ProcessId = 4242; CommandLine = "node src\cli.ts node" })
  $script:Mock.Ports = @([pscustomobject]@{ Port = 18545; Pid = 4242; Name = "node"; IsNodeProcess = $true })
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43 -Peers 1
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "handled restart exits 0"
  Assert-Equal 1 $script:Mock.Stopped "old task was stopped once"
  Assert-Equal 1 $script:Mock.Started "task was started once"
  $killed = @($script:Mock.Killed)
  Assert-True ($killed -contains 4242) "leftover node process was stopped"
  $log = Get-WatchdogLog
  Assert-Contains $log "ALERT API did not answer: connection refused" "log records the API failure"
  Assert-Contains $log "WARN leftover node process(es) after task stop: PID(s) 4242; stopping them" "log records the leftover node process"
  Assert-Contains $log "OK process and port cleanup: no node process left; TCP 18545 and TCP 28100 are free" "log records clean ports"
  Assert-Contains $log "OK restarted task LoveriverEntangleTest; API answers: height 43, peers 1" "log records the recovered API"
  $state = Get-SavedState
  Assert-Equal 1 (@($state.restarts).Count) "state records one restart"
  Assert-Equal $script:Mock.Now.AddMinutes(10).ToString("o") (Convert-SavedTimestamp $state.nextRestartAt).ToString("o") "first restart backs off 10 minutes"
  Assert-Equal $script:Mock.Now.ToString("o") (Convert-SavedTimestamp $state.since).ToString("o") "stall timer resets after a restart"
}

Invoke-Test "node process still holding a port is stopped before start" {
  $script:Mock.Api["/api/status"] = New-ApiError "timeout"
  $script:Mock.Ports = @([pscustomobject]@{ Port = 18545; Pid = 7777; Name = "node"; IsNodeProcess = $true })
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 42 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "restart succeeds after port cleanup"
  $killed = @($script:Mock.Killed)
  Assert-True ($killed -contains 7777) "node process holding the API port was stopped"
  Assert-Equal 1 $script:Mock.Started "task starts after the port is free"
  Assert-Contains (Get-WatchdogLog) "WARN stopping node process PID 7777 that still holds TCP 18545" "log records the lingering port owner"
}

Invoke-Test "foreign process on a node port aborts the restart" {
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 20
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $script:Mock.Ports = @([pscustomobject]@{ Port = 28100; Pid = 9001; Name = "httpd"; IsNodeProcess = $false })
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "a foreign port owner is a fault"
  Assert-Equal 0 $script:Mock.Started "task is not started while the port is busy"
  $killed = @($script:Mock.Killed)
  Assert-Equal 0 $killed.Count "foreign process is not stopped"
  $log = Get-WatchdogLog
  Assert-Contains $log "ALERT restart aborted: TCP 28100 is held by httpd (PID 9001) after stopping task LoveriverEntangleTest. A process that is not the node was not stopped." "log names the foreign port owner"
  $state = Get-SavedState
  Assert-Equal 1 (@($state.restarts).Count) "aborted attempt still counts toward the limit"
}

Invoke-Test "backoff delays the next restart" {
  $script:Mock.Now = ConvertTo-WatchDate "2026-12-20T09:20:00Z"
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 30 -Restarts @($script:Mock.Now.AddMinutes(-15)) -NextRestartAt $script:Mock.Now.AddMinutes(5)
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "waiting for backoff is not a fault"
  Assert-Equal 0 $script:Mock.Started "restart is held back"
  Assert-Equal 0 $script:Mock.Stopped "task is not stopped during backoff"
  Assert-Contains (Get-WatchdogLog) "restart delayed by backoff for 5 more min" "log records the backoff wait"
  $script:Mock.Now = $script:Mock.Now.AddMinutes(5)
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "restart after backoff exits 0"
  Assert-Equal 1 $script:Mock.Started "restart runs when the backoff expires"
  $state = Get-SavedState
  Assert-Equal 2 (@($state.restarts).Count) "state holds two restarts"
  Assert-Equal $script:Mock.Now.AddMinutes(20).ToString("o") (Convert-SavedTimestamp $state.nextRestartAt).ToString("o") "second restart backs off 20 minutes"
}

Invoke-Test "restart limit blocks further restarts until the window clears" {
  $now = $script:Mock.Now
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 50 -Restarts @($now.AddMinutes(-50), $now.AddMinutes(-20), $now.AddMinutes(-5))
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "restart limit is a fault"
  Assert-Equal 0 $script:Mock.Started "no restart over the limit"
  Assert-Equal 0 $script:Mock.Stopped "task is not stopped over the limit"
  $log = Get-WatchdogLog
  Assert-Contains $log "ALERT restart limit reached (3 in 60 min)" "log records the restart limit"
  Assert-Contains $log "not restarting for about 10 more min; manual check needed" "log says how long the limit lasts"
  $script:Mock.Now = $script:Mock.Now.AddMinutes(21)
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "restart is allowed after the window clears"
  Assert-Equal 1 $script:Mock.Started "restart runs after the window clears"
}

Invoke-Test "stall with peers ahead restarts after 15 minutes" {
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 16
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 1
  Set-PeersMock -StatusPeers 1 -Heights @(50)
  Set-MiningMock -Running $true
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43 -Peers 1
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "peer-ahead stall restart exits 0"
  Assert-Equal 1 $script:Mock.Started "stalled syncing node is restarted"
  Assert-Contains (Get-WatchdogLog) "ALERT stall: height 42 unchanged for 16 min; peers 1; peer height 50; mining running; restarting task LoveriverEntangleTest" "log records the peer-aware stall"
}

Invoke-Test "mining stall waits 60 minutes when no peer is ahead" {
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 20
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  Set-MiningMock -Running $true
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "mining grace exits 0"
  Assert-Equal 0 $script:Mock.Started "miner gets the grace period"
  Assert-Contains (Get-WatchdogLog) "OK mining: height 42 unchanged for 20 min; peers 0; peer height unknown; mining running; waiting up to 60 min before a restart" "log records the mining grace"
  $script:Mock.Now = $script:Mock.Now.AddMinutes(41)
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "mining stall restart exits 0"
  Assert-Equal 1 $script:Mock.Started "mining stall restarts after 60 minutes"
}

Invoke-Test "idle network with peers and no local miner does not restart" {
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 20
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 2
  Set-PeersMock -StatusPeers 2 -Heights @(42, 41)
  Set-MiningMock -Running $false -Configured $true
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "idle network exits 0"
  Assert-Equal 0 $script:Mock.Started "idle network is not restarted"
  Assert-Contains (Get-WatchdogLog) "OK no stall: height 42 unchanged for 20 min; peers 2; peer height 42; mining stopped; peers are not ahead and no local miner; not restarting" "log records the idle network"
  $state = Get-SavedState
  Assert-Equal $script:Mock.Now.ToString("o") (Convert-SavedTimestamp $state.since).ToString("o") "idle check resets the stall timer"
}

Invoke-Test "no peers and mining off raises an isolated alert without restart" {
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 20
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  Set-MiningMock -Running $false -Configured $false
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "isolated node exits 1"
  Assert-Equal 0 $script:Mock.Started "isolated node is not restarted"
  Assert-Contains (Get-WatchdogLog) "ALERT isolated: height 42 unchanged for 20 min; peers 0; peer height unknown; mining not configured; not restarting" "log records the isolated node"
}

Invoke-Test "wrong chain id or genesis is not restarted" {
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 30
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0 -ChainId "other-chain-9"
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "wrong chain id exits 1"
  Assert-Equal 0 $script:Mock.Started "wrong chain id is not restarted"
  Assert-Equal 0 $script:Mock.Stopped "wrong chain id does not stop the task"
  $log = Get-WatchdogLog
  Assert-Contains $log "ALERT chain mismatch: node reports chainId 'other-chain-9'" "log records the wrong chain id"
  Assert-Contains $log "Not restarting." "log says a chain mismatch is not restarted"

  Reset-Mock
  Set-WatchdogStateFile -Height 42 -SinceMinutesAgo 30
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0 -Genesis "0000000000000000000000000000000000000000000000000000000000000000"
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "wrong genesis exits 1"
  Assert-Equal 0 $script:Mock.Started "wrong genesis is not restarted"
  Assert-Contains (Get-WatchdogLog) "genesis '0000000000000000000000000000000000000000000000000000000000000000'" "log records the wrong genesis"
}

Invoke-Test "API status without a valid height triggers a restart" {
  $script:Mock.Api["/api/status"] = New-ApiAnswer ([pscustomobject]@{
    chainId = "loveriver-entangle-1"
    genesisHash = "0000011237b8472ff38448c6a3527f18f6aa2a2d16ccd005a1c274a109eed491"
    peers = 0
  })
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 42 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "invalid height restart is handled"
  Assert-Equal 1 $script:Mock.Started "invalid height restarts the node"
  Assert-Contains (Get-WatchdogLog) "ALERT API status has no valid height" "log records the invalid height"
}

Invoke-Test "failed task start or missing API after restart exits 1" {
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $script:Mock.StartOk = $false
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "failed start exits 1"
  Assert-Contains (Get-WatchdogLog) "ALERT could not start task LoveriverEntangleTest" "log records the failed start"

  Reset-Mock
  $script:StartupWaitSeconds = 3
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "restart without an API answer exits 1"
  Assert-Equal 1 $script:Mock.Started "task start was attempted"
  Assert-Contains (Get-WatchdogLog) "but the API did not return a valid status within 3 s" "log records the post-restart timeout"
}

Invoke-Test "old state file without restart history still loads" {
  $old = [ordered]@{ height = 42; since = $script:Mock.Now.AddMinutes(-20).ToString("o") }
  Set-Content -LiteralPath $testStatePath -Value ($old | ConvertTo-Json) -Encoding UTF8
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  Set-MiningMock -Running $false -Configured $false
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "old state still detects the isolated stall"
  Assert-Equal 0 $script:Mock.Started "old state does not cause a blind restart"
  $state = Get-SavedState
  Assert-Equal 42 ([int]$state.height) "old state height is kept"
}

Invoke-Test "corrupt state file is replaced without stopping the check" {
  Set-Content -LiteralPath $testStatePath -Value "{not json" -Encoding ASCII
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "cycle continues after a corrupt state file"
  Assert-Contains (Get-WatchdogLog) "WARN watchdog state was unreadable; starting fresh" "log records the unreadable state"
  Assert-Equal 42 ([int](Get-SavedState).height) "state is rewritten with the current height"
}

Invoke-Test "low disk space logs an alert and exits 1" {
  Set-WatchdogStateFile -Height 41 -SinceMinutesAgo 30
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  $script:Mock.FreeBytes = [int64](512MB)
  $code = Invoke-WatchdogCycle
  Assert-Equal 1 $code "low disk exits 1"
  Assert-Equal 0 $script:Mock.Started "low disk does not restart the node"
  $log = Get-WatchdogLog
  Assert-Contains $log "ALERT low disk space:" "log records the low disk alert"
  Assert-Contains $log "need at least 1 GB" "log says how much free space is needed"
}

Invoke-Test "unknown disk space logs a warning without failing the cycle" {
  Set-WatchdogStateFile -Height 41 -SinceMinutesAgo 30
  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  $script:Mock.FreeBytes = $null
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "unknown disk space is only a warning"
  Assert-Contains (Get-WatchdogLog) "WARN disk space check failed" "log records the failed disk check"
}

Invoke-Test "watchdog, node and fee-burn logs rotate and keep three backups" {
  $script:WatchdogLogMaxBytes = 200
  $script:NodeLogMaxBytes = 200
  $script:FeeBurnLogMaxBytes = 200
  Set-WatchdogStateFile -Height 41 -SinceMinutesAgo 30

  Set-Content -LiteralPath (Join-Path $testLogs "watchdog.log.3") -Value "old-3" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $testLogs "watchdog.log.2") -Value "old-2" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $testLogs "watchdog.log.1") -Value "old-1" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $testLogs "watchdog.log") -Value ("w" * 300) -Encoding ASCII -NoNewline
  Set-Content -LiteralPath (Join-Path $testLogs "fee-burn.log.1") -Value "fee-old" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $testLogs "fee-burn.log") -Value ("f" * 300) -Encoding ASCII -NoNewline
  Set-Content -LiteralPath (Join-Path $testLogs "node.log") -Value ("n" * 300) -Encoding ASCII -NoNewline

  $script:Mock.Api["/api/status"] = New-ApiStatus -Height 42 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "healthy cycle with rotation exits 0"
  Assert-Equal "old-1" (Get-Content -LiteralPath (Join-Path $testLogs "watchdog.log.2") -Raw).Trim() "watchdog.log.1 moves to .2"
  Assert-Equal "old-2" (Get-Content -LiteralPath (Join-Path $testLogs "watchdog.log.3") -Raw).Trim() "watchdog.log.2 moves to .3"
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $testLogs "watchdog.log.4"))) "only three watchdog backups are kept"
  Assert-Equal 300 (Get-Item -LiteralPath (Join-Path $testLogs "watchdog.log.1")).Length "current watchdog log becomes .1"
  Assert-Contains (Get-WatchdogLog) "OK rotated watchdog.log (kept 3 backups)" "watchdog log rotation is logged"
  Assert-Equal "fee-old" (Get-Content -LiteralPath (Join-Path $testLogs "fee-burn.log.2") -Raw).Trim() "fee-burn.log.1 moves to .2"
  Assert-Equal 300 (Get-Item -LiteralPath (Join-Path $testLogs "fee-burn.log.1")).Length "current fee-burn log becomes .1"

  # node.log is rotated during restart cleanup, when the node has stopped.
  $script:Mock.Api["/api/status"] = New-ApiError "connection refused"
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43 -Peers 0
  $code = Invoke-WatchdogCycle
  Assert-Equal 0 $code "restart with node log rotation exits 0"
  Assert-Equal 300 (Get-Item -LiteralPath (Join-Path $testLogs "node.log.1")).Length "current node log becomes .1 after cleanup"
  Assert-Contains (Get-WatchdogLog) "OK rotated node.log (kept 3 backups)" "node log rotation is logged"
}


Invoke-Test "monitoring is off by default and heartbeat runs after a healthy check" {
  Set-PeersMock -StatusPeers 1
  Assert-Equal 0 (Invoke-WatchdogCycle) "healthy cycle exits 0"
  Assert-Equal 0 $script:Mock.Posts.Count "disabled monitoring does not send requests"
  Enable-TestMonitoring
  Assert-Equal 0 (Invoke-WatchdogCycle) "monitoring preserves exit code"
  Assert-Equal 1 $script:Mock.Posts.Count "healthy cycle sends only the heartbeat"
  Assert-Equal 'https://heartbeat.example.invalid/token' $script:Mock.Posts[0].Uri "posts to heartbeat URL"
  Assert-Equal 'Post' $script:Mock.Posts[0].Method "heartbeat uses POST"
  Assert-Equal 5 $script:Mock.Posts[0].Timeout "request sets timeout"
  Assert-Equal 0 $script:Mock.Posts[0].Redirects "request disallows redirects"
}

Invoke-Test "API failure and low disk are reported together, without breaking recovery" {
  Enable-TestMonitoring
  $script:Mock.FreeBytes = 100MB
  $script:Mock.Api['/api/status'] = New-ApiError 'connection refused'
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43 -Peers 1
  $script:Mock.FailWebhook = $true
  Assert-Equal 1 (Invoke-WatchdogCycle) "low disk still exits 1"
  Assert-Equal 1 $script:Mock.Started "the node still restarts"
  $alert = $script:Mock.Posts[0].Body | ConvertFrom-Json
  Assert-Equal 'https://alerts.example.invalid/secret' $script:Mock.Posts[0].Uri "posts to alert URL"
  Assert-Equal 'low_disk,api_failure' ($alert.events.code -join ',') "both faults are sent"
  Assert-Equal 'https://heartbeat.example.invalid/token' $script:Mock.Posts[1].Uri "alert failure does not block heartbeat"
  Assert-Contains (Get-WatchdogLog) 'WARN monitoring alert request failed' "delivery failure is logged"
  Assert-True (-not ((Get-WatchdogLog).Contains('alerts.example.invalid'))) "the URL is not logged"
}

Invoke-Test "stall and confirmed zero peers report without changing restart policy" {
  Enable-TestMonitoring -Heartbeat ''
  Set-WatchdogStateFile -SinceMinutesAgo 61
  $script:Mock.StatusAfterStart = New-ApiStatus -Height 43
  Assert-Equal 0 (Invoke-WatchdogCycle) "handled mining stall exits 0"
  Assert-Equal 1 $script:Mock.Started "stall still restarts the node"
  $alert = $script:Mock.Posts[0].Body | ConvertFrom-Json
  Assert-Equal 'zero_peers,height_stall' ($alert.events.code -join ',') "both faults are sent"
  Assert-Equal 1 $script:Mock.Posts.Count "alert does not require a heartbeat URL"
}

Invoke-Test "unknown peers and unsafe URLs do not create alerts" {
  Enable-TestMonitoring -Heartbeat 'http://heartbeat.example.invalid/token'
  $script:Mock.Api['/api/status'].data.peers = $null
  $script:Mock.Api['/api/peers'] = New-ApiError 'no answer'
  Assert-Equal 0 (Invoke-WatchdogCycle) "unknown peers do not change exit code"
  Assert-Equal 0 $script:Mock.Posts.Count "no alert or insecure heartbeat is sent"
  Assert-Contains (Get-WatchdogLog) 'WARN monitoring heartbeat URL is invalid' "invalid URL is logged without its value"
}

if (Test-Path -LiteralPath $testRoot) {
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host ("{0} checks passed, {1} failed" -f $script:Passed, $script:Failed)
if ($script:Failed -gt 0) { exit 1 }
exit 0
