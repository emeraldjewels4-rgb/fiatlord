#Requires -Version 5.1
# End-to-end test of the scheduled-task deployment on a disposable Windows host
# (a CI runner or a fresh VM):
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\integration-test.ps1
#
# It installs a node under a temporary ProgramData directory, checks the task and
# the API, reinstalls with a new RPC port (which must stop the old node), checks
# the new listener, then uninstalls with -Purge. No firewall rule is created.

[CmdletBinding()]
param(
  [string]$RepoPath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..\..")).Path,
  [string]$TaskName = "LoveriverEntangleIT"
)

$ErrorActionPreference = "Stop"
$installScript = Join-Path $PSScriptRoot "install-service.ps1"
$uninstallScript = Join-Path $PSScriptRoot "uninstall-service.ps1"
$dataDir = Join-Path $env:ProgramData ("loveriver-entangle-it-" + [guid]::NewGuid().ToString("N"))
$windowsPowerShell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

function Get-FreePort {
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try {
    return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
  } finally {
    $listener.Stop()
  }
}

function Wait-Healthy {
  param([int]$Port)
  for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
    try {
      Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/status" -f $Port) -TimeoutSec 2 | Out-Null
      return
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  throw "the node did not answer on 127.0.0.1:$Port"
}

function Invoke-Install {
  param([int]$RpcPort)
  & $windowsPowerShell -NoProfile -ExecutionPolicy Bypass -File $installScript `
    -RepoPath $RepoPath `
    -DataDir $dataDir `
    -TaskName $TaskName `
    -NodePath $NodePath `
    -RpcPort $RpcPort `
    -P2pPort $P2pPort
  if ($LASTEXITCODE -ne 0) {
    throw "install-service.ps1 exited $LASTEXITCODE"
  }
}

$NodePath = (Get-Command node.exe -ErrorAction Stop).Source
$rpc1 = Get-FreePort
$rpc2 = Get-FreePort
$p2p = Get-FreePort

try {
  Invoke-Install -RpcPort $rpc1
  $task = Get-ScheduledTask -TaskName $TaskName
  if ($task.State -ne "Running") { throw "task state after install is $($task.State)" }
  Wait-Healthy -Port $rpc1

  # The reinstall must stop the running node, apply the new config, and start it.
  Invoke-Install -RpcPort $rpc2
  Wait-Healthy -Port $rpc2
  $config = Get-Content -Raw -LiteralPath (Join-Path $dataDir "chain.config.json") | ConvertFrom-Json
  if ([int]$config.rpc.port -ne $rpc2) { throw "the reinstall did not write the new RPC port" }

  & $windowsPowerShell -NoProfile -ExecutionPolicy Bypass -File $uninstallScript `
    -TaskName $TaskName `
    -DataDir $dataDir `
    -Purge
  if ($LASTEXITCODE -ne 0) { throw "uninstall-service.ps1 exited $LASTEXITCODE" }
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    throw "the task is still registered after uninstall"
  }
  if (Test-Path -LiteralPath $dataDir) {
    throw "uninstall -Purge left $dataDir behind"
  }

  Write-Host "windows installer integration test passed"
} catch {
  $log = Join-Path $dataDir "logs\node.log"
  if (Test-Path -LiteralPath $log) {
    Write-Host "recent node log:"
    Get-Content -LiteralPath $log -Tail 40
  }
  throw
} finally {
  # Safety net only: never mask the real failure with a cleanup error.
  if (Test-Path -LiteralPath $dataDir) {
    try {
      & $windowsPowerShell -NoProfile -ExecutionPolicy Bypass -File $uninstallScript `
        -TaskName $TaskName `
        -DataDir $dataDir `
        -Purge | Out-Null
    } catch {
      Write-Warning "cleanup could not purge $dataDir`: $_"
    }
    if (Test-Path -LiteralPath $dataDir) {
      Remove-Item -LiteralPath $dataDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
