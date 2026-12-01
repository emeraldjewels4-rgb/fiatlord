#Requires -Version 5.1
<#
.SYNOPSIS
  Removes the Loveriver Entangle scheduled task.

.DESCRIPTION
  Stops and unregisters the task and removes its firewall rule. The config,
  wallet and chain data are kept unless -Purge is passed, which deletes the
  data directory and the wallet in it.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\chain\deploy\windows\uninstall-service.ps1

.EXAMPLE
  .\uninstall-service.ps1 -Purge
#>
[CmdletBinding()]
param(
  [string]$TaskName = "LoveriverEntangle",
  [string]$DataDir = (Join-Path $env:ProgramData "loveriver-entangle"),
  [switch]$Purge
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "lib.ps1")

Assert-Administrator

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
    $current = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $current -or $current.State -ne "Running") { break }
    Start-Sleep -Seconds 1
  }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "removed scheduled task $TaskName"
} else {
  Write-Host "scheduled task $TaskName was not installed"
}

$ruleName = "Loveriver Entangle P2P ($TaskName)"
$rule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($rule) {
  Remove-NetFirewallRule -DisplayName $ruleName
  Write-Host "removed firewall rule $ruleName"
}

if ($Purge) {
  $comparison = [System.StringComparison]::OrdinalIgnoreCase
  $full = [System.IO.Path]::GetFullPath($DataDir).TrimEnd("\")
  $root = [System.IO.Path]::GetPathRoot($full).TrimEnd("\")
  $programData = [System.IO.Path]::GetFullPath($env:ProgramData).TrimEnd("\")
  $repo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\..")).TrimEnd("\")
  if (-not $full -or $full.Equals($root, $comparison)) {
    throw "refusing to purge a drive root: $full"
  }
  if ($full.Equals($programData, $comparison) -or $programData.StartsWith($full + "\", $comparison)) {
    throw "refusing to purge ${full}; point -DataDir at the service directory"
  }
  if ($full.Equals($repo, $comparison) -or $repo.StartsWith($full + "\", $comparison)) {
    throw "refusing to purge a parent of the repository: $full"
  }
  if ($full.StartsWith($repo + "\", $comparison)) {
    throw "refusing to purge a directory inside the repository: $full"
  }

  $markerPath = Join-Path $full "service.json"
  if (-not (Test-Path -LiteralPath $markerPath)) {
    throw "refusing to purge ${full}: service.json is missing; remove it yourself if it really is the service directory"
  }
  $marker = Get-Content -Raw -LiteralPath $markerPath | ConvertFrom-Json
  if ($marker.taskName -and $marker.taskName -ne $TaskName) {
    throw "refusing to purge: $full belongs to task $($marker.taskName); pass -TaskName $($marker.taskName)"
  }

  if (Test-Path -LiteralPath $full) {
    Write-Host "deleting $full (config, wallet and chain data)"
    Remove-Item -LiteralPath $full -Recurse -Force
  } else {
    Write-Host "$full does not exist"
  }
} else {
  Write-Host "kept $DataDir (rerun with -Purge to delete the data and wallet)"
}
