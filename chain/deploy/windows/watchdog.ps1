# NIGHTOWL (Loveriver Entangle) Windows node watchdog.
#
# install-service.ps1 copies this file to the data folder and replaces the
# placeholders below. The scheduled task runs it every 5 minutes as SYSTEM.
# Exit codes: 0 = healthy or a restart was handled; 1 = a fault that needs
# attention (chain mismatch, restart limit, low disk, failed cleanup/restart).
param(
  [switch]$LibraryOnly,
  [string]$Profile = "entangle"
)

$ErrorActionPreference = "Continue"
if ($Profile -ne "entangle") {
  throw "The Windows watchdog supports only the Entangle profile (loveriver-entangle-1). Refusing profile '$Profile'."
}
$DataDir = "__DATA_DIR__"
$RpcPort = __RPC_PORT__
$P2pPort = __P2P_PORT__
$TaskName = "__TASK_NAME__"
$ConfigPath = "__CONFIG_PATH__"

# Fixed identity of chain/chain.config.json: the SHA-256 of the shipped file
# and the genesis hash that file produces. The SHA-256 pins the 9,999 starting
# wallets at 9,999,999,990 NIGHTOWL each and maxSupply null. A node on another
# chain, config or genesis is never restarted automatically: a restart cannot
# fix a wrong chain or config.
$ExpectedChainId = "loveriver-entangle-1"
$ExpectedConfigSha256 = "c1ccdc459df95cd0a9527855f4bff8025f579837c8b11e152765d93206294474"
$ExpectedGenesisHash = "00000068fa191006eb7d83d2c3076bb74d261958737a1f6bb73a4e6b352ebb4a"

# Thresholds and limits. Keep chain/deploy/windows/README.md in step with these.
$StallMinutes = 15
$MiningStallMinutes = 60
$RestartLimit = 3
$RestartWindowMinutes = 60
$BackoffMinutes = @(10, 20, 30)
$ApiTimeoutSeconds = 5
$TaskStopWaitSeconds = 2
$PortFreeWaitSeconds = 10
$StartupWaitSeconds = 30
$MinFreeDiskGB = 1
$WatchdogLogMaxBytes = 1MB
$NodeLogMaxBytes = 20MB
$FeeBurnLogMaxBytes = 5MB
$LogBackups = 3

$logDir = Join-Path $DataDir "logs"
$log = Join-Path $logDir "watchdog.log"
$nodeLog = Join-Path $logDir "node.log"
$feeBurnLog = Join-Path $logDir "fee-burn.log"
$statePath = Join-Path $DataDir "watchdog-state.json"
$utcTimestampFormat = "yyyy-MM-ddTHH:mm:ss.fffffff'Z'"

function Get-WatchdogNow {
  return (Get-Date).ToUniversalTime()
}

function ConvertTo-WatchDate([string]$Text) {
  if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
  try {
    return [datetime]::Parse($Text, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
  } catch {
    return $null
  }
}

function ConvertTo-WatchHeight($Value) {
  if ($null -eq $Value) { return -1 }
  try {
    $number = 0
    if ([int]::TryParse([string]$Value, [ref]$number) -and $number -ge 0) { return $number }
  } catch {}
  return -1
}

function Write-WatchLog([string]$Text) {
  try {
    if (-not (Test-Path -LiteralPath $script:logDir)) {
      New-Item -ItemType Directory -Path $script:logDir -Force | Out-Null
    }
    $line = "{0} {1}" -f (Get-WatchdogNow).ToUniversalTime().ToString($utcTimestampFormat), $Text
    Add-Content -LiteralPath $script:log -Value $line -Encoding UTF8
  } catch {}
}

# Keep a log below MaxBytes by moving it to .1 and shifting older archives up
# to Keep. Rotation is best effort: a locked file is left alone.
function Invoke-LogRotation {
  param(
    [string]$Path,
    [long]$MaxBytes,
    [int]$Keep = 3
  )
  if ($MaxBytes -le 0 -or $Keep -lt 1) { return $false }
  try {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $length = (Get-Item -LiteralPath $Path -ErrorAction Stop).Length
    if ($length -lt $MaxBytes) { return $false }
    $oldest = $Path + "." + $Keep
    if (Test-Path -LiteralPath $oldest) {
      Remove-Item -LiteralPath $oldest -Force -ErrorAction Stop
    }
    for ($index = $Keep - 1; $index -ge 1; $index--) {
      $from = $Path + "." + $index
      $to = $Path + "." + ($index + 1)
      if (Test-Path -LiteralPath $from) {
        Move-Item -LiteralPath $from -Destination $to -Force -ErrorAction Stop
      }
    }
    Move-Item -LiteralPath $Path -Destination ($Path + ".1") -Force -ErrorAction Stop
    return $true
  } catch {
    return $false
  }
}

function Get-WatchdogState {
  $state = @{
    height = $null
    since = $null
    restarts = @()
    nextRestartAt = $null
  }
  if (-not (Test-Path -LiteralPath $script:statePath)) { return $state }
  try {
    $raw = Get-Content -LiteralPath $script:statePath -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($raw)) { return $state }
    $parsed = $raw | ConvertFrom-Json
    if ($null -eq $parsed) { return $state }
    if ($null -ne $parsed.height) {
      $parsedHeight = ConvertTo-WatchHeight $parsed.height
      if ($parsedHeight -ge 0) { $state.height = $parsedHeight }
    }
    if ($null -ne $parsed.since) {
      $since = ConvertTo-WatchDate ([string]$parsed.since)
      if ($null -ne $since) { $state.since = $since }
    }
    if ($null -ne $parsed.restarts) {
      $restarts = @()
      foreach ($entry in @($parsed.restarts)) {
        $when = ConvertTo-WatchDate ([string]$entry)
        if ($null -ne $when) { $restarts += $when }
      }
      $state.restarts = $restarts
    }
    if ($null -ne $parsed.nextRestartAt) {
      $next = ConvertTo-WatchDate ([string]$parsed.nextRestartAt)
      if ($null -ne $next) { $state.nextRestartAt = $next }
    }
  } catch {
    Write-WatchLog "WARN watchdog state was unreadable; starting fresh: $($_.Exception.Message)"
  }
  return $state
}

function Save-WatchdogState($State) {
  try {
    if (-not (Test-Path -LiteralPath $script:DataDir)) {
      New-Item -ItemType Directory -Path $script:DataDir -Force | Out-Null
    }
    $sinceText = $null
    if ($null -ne $State.since) { $sinceText = ([datetime]$State.since).ToUniversalTime().ToString($utcTimestampFormat) }
    $nextText = $null
    if ($null -ne $State.nextRestartAt) { $nextText = ([datetime]$State.nextRestartAt).ToUniversalTime().ToString($utcTimestampFormat) }
    $restartText = @()
    foreach ($when in @($State.restarts)) {
      if ($null -ne $when) { $restartText += ([datetime]$when).ToUniversalTime().ToString($utcTimestampFormat) }
    }
    $out = [ordered]@{
      height = $State.height
      since = $sinceText
      restarts = $restartText
      nextRestartAt = $nextText
    }
    $json = $out | ConvertTo-Json -Depth 4
    Set-Content -LiteralPath $script:statePath -Value $json -Encoding UTF8
  } catch {
    Write-WatchLog "WARN could not save watchdog state: $($_.Exception.Message)"
  }
}

function Start-WatchdogWait([int]$Seconds) {
  if ($Seconds -gt 0) { Start-Sleep -Seconds $Seconds }
}

function Get-WatchdogFileSha256 {
  param([string]$Path)
  try {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $hash = Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop
    return ([string]$hash.Hash).ToLowerInvariant()
  } catch {
    return $null
  }
}

function Invoke-WatchdogApi {
  param([string]$Path)
  $uri = "http://127.0.0.1:$($script:RpcPort)$Path"
  try {
    $data = Invoke-RestMethod -Uri $uri -TimeoutSec $script:ApiTimeoutSeconds -ErrorAction Stop
    return @{ ok = $true; data = $data; error = $null }
  } catch {
    return @{ ok = $false; data = $null; error = $_.Exception.Message }
  }
}

function Get-WatchdogFreeBytes {
  param([string]$Path)
  try {
    $root = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Path))
    if ([string]::IsNullOrWhiteSpace($root)) { return $null }
    $device = $root.TrimEnd("\")
    $disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$device'" -ErrorAction Stop
    if ($null -eq $disk) { return $null }
    return [int64]$disk.FreeSpace
  } catch {
    return $null
  }
}

function Get-WatchdogNodeProcesses {
  $list = @()
  try {
    $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop)
    foreach ($process in $processes) {
      $commandLine = [string]$process.CommandLine
      if ($commandLine -match 'src[\\/]+cli\.ts\s+node(\s|$)') {
        $list += $process
      }
    }
  } catch {}
  return $list
}

function Stop-WatchdogProcess {
  param([int]$ProcessId)
  try { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}

function Get-WatchdogPortListeners {
  param([int]$Port)
  $list = @()
  try {
    $connections = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
    $nodeProcessIds = @()
    foreach ($process in @(Get-WatchdogNodeProcesses)) {
      if ($null -ne $process.ProcessId) { $nodeProcessIds += [int]$process.ProcessId }
    }
    foreach ($connection in $connections) {
      $ownerPid = [int]$connection.OwningProcess
      $ownerName = "unknown process"
      try {
        $owner = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
        if ($null -ne $owner) { $ownerName = $owner.ProcessName }
      } catch {}
      $list += [pscustomobject]@{
        Port = $Port
        Pid = $ownerPid
        Name = $ownerName
        IsNodeProcess = ($nodeProcessIds -contains $ownerPid)
      }
    }
  } catch {}
  return $list
}

function Get-WatchdogBusyPorts {
  $busy = @()
  $busy += @(Get-WatchdogPortListeners -Port $script:RpcPort)
  if ($script:P2pPort -ne $script:RpcPort) {
    $busy += @(Get-WatchdogPortListeners -Port $script:P2pPort)
  }
  return $busy
}

function Stop-WatchdogNodeTask {
  try { Stop-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue } catch {}
}

function Start-WatchdogNodeTask {
  try {
    Start-ScheduledTask -TaskName $script:TaskName -ErrorAction Stop
    return $true
  } catch {
    return $false
  }
}

# Stop the task, remove leftover node processes, wait for both ports to be
# free, rotate node.log if it is large, start the task again and wait for a
# healthy API answer on the expected chain. Never stops a process that is not
# the node: an unknown port owner aborts the restart.
function Invoke-NodeRestart {
  Stop-WatchdogNodeTask
  Start-WatchdogWait $script:TaskStopWaitSeconds

  $stopped = @{}
  $leftover = @(Get-WatchdogNodeProcesses)
  if ($leftover.Count -gt 0) {
    $ids = @()
    foreach ($process in $leftover) { $ids += [int]$process.ProcessId }
    Write-WatchLog "WARN leftover node process(es) after task stop: PID(s) $($ids -join ', '); stopping them"
    foreach ($nodeProcessId in $ids) {
      Stop-WatchdogProcess -ProcessId $nodeProcessId
      $stopped[$nodeProcessId] = $true
    }
  }

  for ($waited = 0; $waited -le $script:PortFreeWaitSeconds; $waited++) {
    $busy = @(Get-WatchdogBusyPorts)
    if ($busy.Count -eq 0) { break }
    foreach ($owner in $busy) {
      $busyPid = [int]$owner.Pid
      if ($owner.IsNodeProcess -and -not $stopped.ContainsKey($busyPid)) {
        Write-WatchLog "WARN stopping node process PID $busyPid that still holds TCP $($owner.Port)"
        Stop-WatchdogProcess -ProcessId $busyPid
        $stopped[$busyPid] = $true
      }
    }
    if ($waited -lt $script:PortFreeWaitSeconds) { Start-WatchdogWait 1 }
  }
  $busy = @(Get-WatchdogBusyPorts)
  if ($busy.Count -gt 0) {
    $details = @()
    foreach ($owner in $busy) {
      $details += "TCP $($owner.Port) is held by $($owner.Name) (PID $($owner.Pid))"
    }
    Write-WatchLog ("ALERT restart aborted: {0} after stopping task {1}. A process that is not the node was not stopped." -f ($details -join "; "), $script:TaskName)
    return @{ restarted = $false; ok = $false }
  }
  Write-WatchLog "OK process and port cleanup: no node process left; TCP $($script:RpcPort) and TCP $($script:P2pPort) are free"

  if (Invoke-LogRotation -Path $script:nodeLog -MaxBytes $script:NodeLogMaxBytes -Keep $script:LogBackups) {
    Write-WatchLog "OK rotated node.log (kept $($script:LogBackups) backups)"
  }

  if (-not (Start-WatchdogNodeTask)) {
    Write-WatchLog "ALERT could not start task $($script:TaskName)"
    return @{ restarted = $false; ok = $false }
  }

  for ($waited = 0; $waited -le $script:StartupWaitSeconds; $waited++) {
    $api = Invoke-WatchdogApi -Path "/api/status"
    if ($api.ok -and $null -ne $api.data) {
      $chainId = ""
      if ($null -ne $api.data.chainId) { $chainId = [string]$api.data.chainId }
      $genesis = ""
      if ($null -ne $api.data.genesisHash) { $genesis = [string]$api.data.genesisHash }
      if ($chainId -ne $script:ExpectedChainId -or $genesis -ne $script:ExpectedGenesisHash) {
        Write-WatchLog "ALERT chain mismatch after restart: chainId '$chainId', genesis '$genesis'; expected chainId '$($script:ExpectedChainId)', genesis '$($script:ExpectedGenesisHash)'"
        return @{ restarted = $true; ok = $false }
      }
      $newHeight = ConvertTo-WatchHeight $api.data.height
      if ($newHeight -ge 0) {
        $newPeers = ConvertTo-WatchHeight $api.data.peers
        if ($newPeers -lt 0) { $newPeers = 0 }
        Write-WatchLog "OK restarted task $($script:TaskName); API answers: height $newHeight, peers $newPeers"
        return @{ restarted = $true; ok = $true }
      }
    }
    if ($waited -lt $script:StartupWaitSeconds) { Start-WatchdogWait 1 }
  }
  Write-WatchLog "ALERT restarted task $($script:TaskName), but the API did not return a valid status within $($script:StartupWaitSeconds) s"
  return @{ restarted = $true; ok = $false }
}

# Restart limits and backoff. Every attempt, including one aborted by a port
# that belongs to another program, is recorded. At most RestartLimit attempts
# are made in a rolling RestartWindowMinutes window. After each attempt the
# next one waits BackoffMinutes[attempt - 1].
function Invoke-WatchdogRestart {
  param(
    [string]$Reason,
    $State,
    [datetime]$Now
  )
  $windowStart = $Now.AddMinutes(-$script:RestartWindowMinutes)
  $recent = @()
  foreach ($when in @($State.restarts)) {
    if ($null -eq $when) { continue }
    $stamp = [datetime]$when
    if ($stamp -ge $windowStart -and $stamp -le $Now) { $recent += $stamp }
  }
  $State.restarts = $recent

  if ($recent.Count -ge $script:RestartLimit) {
    $sorted = @($recent | Sort-Object)
    $oldest = [datetime]$sorted[0]
    $freeAt = $oldest.AddMinutes($script:RestartWindowMinutes)
    $waitMinutes = [math]::Ceiling(($freeAt - $Now).TotalMinutes)
    if ($waitMinutes -lt 1) { $waitMinutes = 1 }
    Write-WatchLog "ALERT restart limit reached ($($recent.Count) in $($script:RestartWindowMinutes) min); $Reason; not restarting for about $waitMinutes more min; manual check needed"
    Save-WatchdogState $State
    return 1
  }

  if ($null -ne $State.nextRestartAt) {
    $nextAt = [datetime]$State.nextRestartAt
    if ($Now -lt $nextAt) {
      $waitMinutes = [math]::Ceiling(($nextAt - $Now).TotalMinutes)
      if ($waitMinutes -lt 1) { $waitMinutes = 1 }
      Write-WatchLog "ALERT $Reason; restart delayed by backoff for $waitMinutes more min (next try after $($nextAt.ToUniversalTime().ToString($utcTimestampFormat)))"
      return 0
    }
  }

  Write-WatchLog "ALERT $Reason; restarting task $($script:TaskName)"
  $result = Invoke-NodeRestart
  $recent += $Now
  $State.restarts = @($recent | Sort-Object)
  $backoffIndex = $State.restarts.Count - 1
  if ($backoffIndex -lt 0) { $backoffIndex = 0 }
  if ($backoffIndex -ge $script:BackoffMinutes.Count) { $backoffIndex = $script:BackoffMinutes.Count - 1 }
  $State.nextRestartAt = $Now.AddMinutes([int]$script:BackoffMinutes[$backoffIndex])
  $State.since = $Now
  Save-WatchdogState $State

  if ($result.ok) { return 0 }
  return 1
}

function Get-WatchdogMonitoringUrl($Value, [string]$Kind) {
  if ($null -eq $Value -or ($Value -is [string] -and [string]::IsNullOrWhiteSpace($Value))) { return $null }
  $uri = $null
  if ($Value -isnot [string] -or -not [uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or
      $uri.Scheme -ne 'https' -or -not $uri.Host -or $uri.UserInfo -or $uri.Fragment) {
    Write-WatchLog "WARN monitoring $Kind URL is invalid; use an HTTPS URL without user info or a fragment"
    return $null
  }
  return $uri
}

function Send-WatchdogMonitoringRequest([uri]$Uri, [string]$Kind, $Body) {
  try {
    $request = @{
      Uri = $Uri
      Method = 'Post'
      UseBasicParsing = $true
      TimeoutSec = 5
      MaximumRedirection = 0
      ErrorAction = 'Stop'
    }
    if ($null -ne $Body) {
      $request.ContentType = 'application/json'
      $request.Body = ConvertTo-Json -InputObject $Body -Depth 4 -Compress -ErrorAction Stop
    }
    $response = Invoke-WebRequest @request
    if ([int]$response.StatusCode -lt 200 -or [int]$response.StatusCode -ge 300) {
      throw 'Unexpected response status'
    }
  } catch {
    # URLs may contain credentials. Never log the URL, response, or exception.
    Write-WatchLog "WARN monitoring $Kind request failed"
  }
}

function Send-WatchdogMonitoring($Events) {
  $path = Join-Path $script:DataDir 'watchdog-monitoring.json'
  try {
    if (-not (Test-Path -LiteralPath $path -ErrorAction Stop)) { return }
    $settings = Get-Content -LiteralPath $path -Raw -Encoding UTF8 -ErrorAction Stop |
      ConvertFrom-Json -ErrorAction Stop
    if ($settings -isnot [pscustomobject]) { throw 'Expected a JSON object' }
  } catch {
    Write-WatchLog 'WARN monitoring settings are unreadable or invalid'
    return
  }

  $alert = Get-WatchdogMonitoringUrl $settings.alertWebhookUrl 'alert'
  $heartbeat = Get-WatchdogMonitoringUrl $settings.heartbeatUrl 'heartbeat'
  if ($null -ne $alert -and $Events.Count -gt 0) {
    Send-WatchdogMonitoringRequest $alert 'alert' @{
      node = [Environment]::MachineName
      chainId = $script:ExpectedChainId
      timestamp = (Get-WatchdogNow).ToUniversalTime().ToString($utcTimestampFormat)
      events = $Events.ToArray()
    }
  }
  if ($null -ne $heartbeat) { Send-WatchdogMonitoringRequest $heartbeat 'heartbeat' $null }
}

function Invoke-WatchdogCycle {
  $events = New-Object 'System.Collections.Generic.List[object]'
  $code = Invoke-WatchdogChecks -Events $events
  Send-WatchdogMonitoring $events
  return $code
}

function Invoke-WatchdogChecks {
  param($Events)
  $now = Get-WatchdogNow
  $exitCode = 0

  if (Invoke-LogRotation -Path $script:log -MaxBytes $script:WatchdogLogMaxBytes -Keep $script:LogBackups) {
    Write-WatchLog "OK rotated watchdog.log (kept $($script:LogBackups) backups)"
  }
  if (Invoke-LogRotation -Path $script:feeBurnLog -MaxBytes $script:FeeBurnLogMaxBytes -Keep $script:LogBackups) {
    Write-WatchLog "OK rotated fee-burn.log (kept $($script:LogBackups) backups)"
  }

  # The installed chain.config.json must match the shipped launch config byte
  # for byte. A wrong or missing config is a fault, never a restart.
  $configHash = Get-WatchdogFileSha256 -Path $script:ConfigPath
  if ($null -eq $configHash) {
    Write-WatchLog "ALERT chain config check failed: cannot read $($script:ConfigPath)"
    return 1
  }
  if ($configHash -ne $script:ExpectedConfigSha256) {
    Write-WatchLog "ALERT chain config mismatch: $($script:ConfigPath) SHA-256 is '$configHash'; expected '$($script:ExpectedConfigSha256)'. Not restarting."
    return 1
  }

  # Disk space on the data drive. A failed check is a warning, not a restart.
  $freeBytes = Get-WatchdogFreeBytes -Path $script:DataDir
  if ($null -eq $freeBytes) {
    Write-WatchLog "WARN disk space check failed for $($script:DataDir)"
  } else {
    $freeGB = [math]::Round(([double]$freeBytes / 1GB), 2)
    if ($freeBytes -lt ($script:MinFreeDiskGB * 1GB)) {
      Write-WatchLog "ALERT low disk space: $freeGB GB free on the data drive; need at least $($script:MinFreeDiskGB) GB"
      $Events.Add(@{ code = 'low_disk'; freeBytes = [long]$freeBytes; minimumBytes = [long]($script:MinFreeDiskGB * 1GB) })
      $exitCode = 1
    }
  }

  $state = Get-WatchdogState
  $status = Invoke-WatchdogApi -Path "/api/status"
  if (-not $status.ok -or $null -eq $status.data) {
    $why = "no answer"
    if ($null -ne $status.error -and -not [string]::IsNullOrWhiteSpace([string]$status.error)) { $why = [string]$status.error }
    Write-WatchLog "ALERT API did not answer: $why"
    $Events.Add(@{ code = 'api_failure'; reason = 'no_response' })
    $restartCode = Invoke-WatchdogRestart -Reason "API did not answer: $why" -State $state -Now $now
    if ($restartCode -gt $exitCode) { $exitCode = $restartCode }
    return $exitCode
  }

  $chainId = ""
  if ($null -ne $status.data.chainId) { $chainId = [string]$status.data.chainId }
  $genesis = ""
  if ($null -ne $status.data.genesisHash) { $genesis = [string]$status.data.genesisHash }
  if ($chainId -ne $script:ExpectedChainId -or $genesis -ne $script:ExpectedGenesisHash) {
    Write-WatchLog "ALERT chain mismatch: node reports chainId '$chainId' and genesis '$genesis'; expected chainId '$($script:ExpectedChainId)' and genesis '$($script:ExpectedGenesisHash)'. Not restarting."
    return 1
  }

  $height = ConvertTo-WatchHeight $status.data.height
  if ($height -lt 0) {
    Write-WatchLog "ALERT API status has no valid height"
    $Events.Add(@{ code = 'api_failure'; reason = 'invalid_height' })
    $restartCode = Invoke-WatchdogRestart -Reason "API status has no valid height" -State $state -Now $now
    if ($restartCode -gt $exitCode) { $exitCode = $restartCode }
    return $exitCode
  }

  $peerCount = 0
  $statusPeers = ConvertTo-WatchHeight $status.data.peers
  if ($statusPeers -ge 0) { $peerCount = $statusPeers }
  $peerMaxHeight = $null
  $peersAnswer = Invoke-WatchdogApi -Path "/api/peers"
  if ($peersAnswer.ok -and $null -ne $peersAnswer.data) {
    $peerList = @($peersAnswer.data.peers)
    if ($statusPeers -lt 0 -and $peersAnswer.data.peers -is [array]) {
      $peerCount = $peerList.Count
      $statusPeers = $peerCount
    }
    foreach ($peer in $peerList) {
      $peerHeight = -1
      if ($null -ne $peer.height) { $peerHeight = ConvertTo-WatchHeight $peer.height }
      if ($peerHeight -ge 0 -and ($null -eq $peerMaxHeight -or $peerHeight -gt $peerMaxHeight)) {
        $peerMaxHeight = $peerHeight
      }
    }
  }
  if ($statusPeers -eq 0) { $Events.Add(@{ code = 'zero_peers'; height = $height }) }
  $peerHeightText = "unknown"
  if ($null -ne $peerMaxHeight) { $peerHeightText = [string]$peerMaxHeight }

  $miningRunning = $false
  $miningConfigured = $false
  $miningKnown = $false
  $miningAnswer = Invoke-WatchdogApi -Path "/api/mining"
  if ($miningAnswer.ok -and $null -ne $miningAnswer.data -and $null -ne $miningAnswer.data.miner) {
    $miningKnown = $true
    if ($miningAnswer.data.miner.running -eq $true) { $miningRunning = $true }
    if ($miningAnswer.data.miner.configured -eq $true) { $miningConfigured = $true }
  }
  $miningText = "unknown"
  if ($miningKnown) {
    if ($miningRunning) {
      $miningText = "running"
    } elseif ($miningConfigured) {
      $miningText = "stopped"
    } else {
      $miningText = "not configured"
    }
  }

  if ($null -eq $state.height -or $state.height -ne $height) {
    if ($null -ne $state.height) {
      Write-WatchLog "OK height $height (was $($state.height)); peers $peerCount; mining $miningText"
    }
    $state.height = $height
    $state.since = $now
    Save-WatchdogState $state
    return $exitCode
  }

  if ($null -eq $state.since) {
    $state.since = $now
    Save-WatchdogState $state
    return $exitCode
  }
  $since = [datetime]$state.since
  $minutes = ($now - $since).TotalMinutes
  if ($minutes -lt 0) {
    $state.since = $now
    Save-WatchdogState $state
    return $exitCode
  }

  $peerAhead = ($null -ne $peerMaxHeight -and $peerMaxHeight -gt $height)
  $detail = "height $height unchanged for $([math]::Round($minutes)) min; peers $peerCount; peer height $peerHeightText; mining $miningText"

  $stallLimit = 0
  if ($peerAhead) {
    $stallLimit = $script:StallMinutes
  } elseif ($miningRunning) {
    $stallLimit = $script:MiningStallMinutes
  }

  if ($stallLimit -eq 0) {
    if ($minutes -ge $script:StallMinutes) {
      if ($peerCount -eq 0) {
        Write-WatchLog "ALERT isolated: $detail; not restarting"
        if ($exitCode -eq 0) { $exitCode = 1 }
      } else {
        Write-WatchLog "OK no stall: $detail; peers are not ahead and no local miner; not restarting"
      }
      $state.since = $now
      Save-WatchdogState $state
    }
    return $exitCode
  }

  if ($minutes -lt $stallLimit) {
    if ($miningRunning -and -not $peerAhead -and $minutes -ge $script:StallMinutes) {
      Write-WatchLog "OK mining: $detail; waiting up to $($script:MiningStallMinutes) min before a restart"
    }
    return $exitCode
  }

  $Events.Add(@{ code = 'height_stall'; height = $height; minutes = [math]::Round($minutes); peers = $peerCount })
  $restartCode = Invoke-WatchdogRestart -Reason "stall: $detail" -State $state -Now $now
  if ($restartCode -gt $exitCode) { $exitCode = $restartCode }
  return $exitCode
}

if (-not $LibraryOnly) {
  $code = 0
  try {
    $code = Invoke-WatchdogCycle
  } catch {
    Write-WatchLog "ALERT watchdog failed: $($_.Exception.Message)"
    $code = 1
  }
  exit $code
}
