# Shared helpers for the Windows deployment scripts. Dot-source it:
#   . (Join-Path $PSScriptRoot "lib.ps1")
# Everything here is plain PowerShell/.NET so the self-test can run on any
# platform, not only on Windows.

Set-StrictMode -Version Latest

function Assert-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object -TypeName Security.Principal.WindowsPrincipal -ArgumentList $identity
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "run this from an elevated PowerShell (Run as Administrator)"
  }
}

# Windows PowerShell 5.1 writes a UTF-8 BOM with Out-File/Set-Content, and a BOM
# makes JSON.parse throw. Always write the bytes Node expects.
function Write-Utf8NoBom {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Text
  )
  $encoding = [System.Text.UTF8Encoding]::new($false)
  [System.IO.File]::WriteAllText($Path, $Text, $encoding)
}

# The task runs the CLI in-process, and the chain relies on Node 24's default
# TypeScript type stripping. Node 22.6 only strips types behind a flag, so the
# service scripts require the same major as the Docker image and VPS bootstrap.
function Test-NodeVersion {
  param([Parameter(Mandatory = $true)][string]$VersionText)

  $match = [regex]::Match($VersionText.Trim(), '^v?(\d+)\.(\d+)(\.|$)')
  if (-not $match.Success) {
    throw "cannot read a Node version from '$VersionText'"
  }
  $major = [int]$match.Groups[1].Value
  return $major -ge 24
}

# Renders chain.config.json for a service instance: data under the service
# directory, RPC on loopback only, optional mining, peers and ports.
function New-NodeConfig {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath,
    [Parameter(Mandatory = $true)][string]$DataPath,
    [string]$WalletPath = "",
    [switch]$Mine,
    [string]$Peers = "",
    [int]$P2pPort = 0,
    [int]$RpcPort = 0
  )

  if (-not (Test-Path -LiteralPath $SourcePath)) {
    throw "config template not found: $SourcePath"
  }

  $config = Get-Content -Raw -LiteralPath $SourcePath | ConvertFrom-Json
  $config.dataDir = $DataPath
  $config.p2p.host = "0.0.0.0"
  $config.rpc.host = "127.0.0.1"

  if ($P2pPort -gt 0) { $config.p2p.port = $P2pPort }
  if ($RpcPort -gt 0) { $config.rpc.port = $RpcPort }

  if ($Peers) {
    $config.p2p.peers = @(
      $Peers.Split(",") |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_.Length -gt 0 }
    )
  }

  if ($Mine) {
    $config.mining.enabled = $true
    if ($WalletPath) { $config.mining.minerKey = $WalletPath }
  }

  $json = $config | ConvertTo-Json -Depth 10
  Write-Utf8NoBom -Path $DestinationPath -Text ($json + "`n")
}

# ACLs are applied with SIDs where the account is a built-in, so localized
# Windows account names cannot break the install.
function Get-WindowsServiceIdentity {
  param([Parameter(Mandatory = $true)][string]$Account)
  switch ($Account) {
    "NT AUTHORITY\NetworkService" { return "*S-1-5-20" }
    "NT AUTHORITY\LocalService" { return "*S-1-5-19" }
    "NT AUTHORITY\SYSTEM" { return "*S-1-5-18" }
    default { return $Account }
  }
}
