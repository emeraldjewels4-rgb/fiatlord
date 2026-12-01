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

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object -TypeName Security.Principal.WindowsPrincipal -ArgumentList $identity
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "run this from an elevated PowerShell (Run as Administrator)"
}

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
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
  if (Test-Path -LiteralPath $DataDir) {
    Write-Host "deleting $DataDir (config, wallet and chain data)"
    Remove-Item -LiteralPath $DataDir -Recurse -Force
  } else {
    Write-Host "$DataDir does not exist"
  }
} else {
  Write-Host "kept $DataDir (rerun with -Purge to delete the data and wallet)"
}
