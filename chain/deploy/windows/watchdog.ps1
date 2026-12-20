$ErrorActionPreference = "Continue"
$DataDir = "__DATA_DIR__"
$RpcPort = __RPC_PORT__
$TaskName = "__TASK_NAME__"
$logDir = Join-Path $DataDir "logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir "watchdog.log"
$statePath = Join-Path $DataDir "watchdog-state.json"
function Write-WatchLog([string]$Text) {
  try { Add-Content -Path $log -Value "$(Get-Date -Format o) $Text" -Encoding UTF8 } catch {}
}
try {
  $status = Invoke-RestMethod -Uri "http://127.0.0.1:$RpcPort/api/status" -TimeoutSec 5
  $height = [int]$status.height
} catch {
  Write-WatchLog "ALERT API did not answer; restarting task $TaskName"
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  exit 0
}
$now = Get-Date
$last = $null
if (Test-Path $statePath) {
  try { $last = Get-Content -Path $statePath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $last = $null }
}
if ($null -eq $last -or $height -ne [int]$last.height) {
  if ($null -ne $last) { Write-WatchLog "OK height $height" }
  $save = @{ height = $height; since = $now.ToString("o") } | ConvertTo-Json
  Set-Content -Path $statePath -Value $save -Encoding UTF8
  exit 0
}
$since = [datetime]$last.since
$minutes = ($now - $since).TotalMinutes
if ($minutes -ge 15) {
  Write-WatchLog "ALERT height stayed at $height for $([math]::Round($minutes)) min; restarting task $TaskName"
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $save = @{ height = $height; since = $now.ToString("o") } | ConvertTo-Json
  Set-Content -Path $statePath -Value $save -Encoding UTF8
}
