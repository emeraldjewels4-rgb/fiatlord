# Checks the pure Windows-deployment helpers. Runs on Windows PowerShell 5.1,
# PowerShell 7 and pwsh on Linux:
#
#   pwsh -NoProfile -File chain/deploy/windows/selftest.ps1
#
# It exercises config rendering, UTF-8 (no BOM) output and the version gate; it
# does not register a task or touch the machine.

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "lib.ps1")

$root = Join-Path ([System.IO.Path]::GetTempPath()) ("loveriver-win-selftest-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $root | Out-Null

try {
  $template = Join-Path $PSScriptRoot "..\..\chain.config.json"
  $destination = Join-Path $root "chain.config.json"
  $dataPath = "C:\ProgramData\loveriver-entangle\data"
  $walletPath = "C:\ProgramData\loveriver-entangle\keys\miner.json"

  New-NodeConfig `
    -SourcePath $template `
    -DestinationPath $destination `
    -DataPath $dataPath `
    -WalletPath $walletPath `
    -Mine `
    -Peers "10.0.0.1:20100, 10.0.0.2:20100" `
    -P2pPort 21000 `
    -RpcPort 8600

  $config = Get-Content -Raw -LiteralPath $destination | ConvertFrom-Json
  if ($config.dataDir -ne $dataPath) { throw "dataDir was not set" }
  if ($config.p2p.port -ne 21000) { throw "p2p port was not set" }
  if ($config.rpc.port -ne 8600) { throw "rpc port was not set" }
  if ($config.rpc.host -ne "127.0.0.1") { throw "rpc host must stay on loopback" }
  if ($config.p2p.host -ne "0.0.0.0") { throw "p2p host should accept peers" }
  if (-not $config.mining.enabled) { throw "mining was not enabled" }
  if ($config.mining.minerKey -ne $walletPath) { throw "miner key path was not set" }
  if ($config.p2p.peers.Count -ne 2) { throw "peers were not parsed" }
  if ($config.p2p.peers[1] -ne "10.0.0.2:20100") { throw "second peer was not trimmed" }

  $bytes = [System.IO.File]::ReadAllBytes($destination)
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
    throw "config was written with a UTF-8 BOM"
  }

  # A reinstall renders from the existing config: settings not passed survive,
  # and passed options still win.
  $edited = Get-Content -Raw -LiteralPath $destination | ConvertFrom-Json
  $edited.mempool.maxTransactions = 123
  Write-Utf8NoBom -Path $destination -Text (($edited | ConvertTo-Json -Depth 10) + "`n")
  New-NodeConfig -SourcePath $destination -DestinationPath $destination -DataPath $dataPath -WalletPath $walletPath -P2pPort 21001
  $merged = Get-Content -Raw -LiteralPath $destination | ConvertFrom-Json
  if ($merged.mempool.maxTransactions -ne 123) { throw "a reinstall dropped an unrelated setting" }
  if ($merged.p2p.port -ne 21001) { throw "a reinstall ignored the new p2p port" }
  if (-not $merged.mining.enabled) { throw "a reinstall turned existing mining off" }

  if (-not (Test-NodeVersion -VersionText "v24.22.1")) { throw "Node 24 should be accepted" }
  if (-not (Test-NodeVersion -VersionText "24.0.0")) { throw "Node 24.0 should be accepted" }
  if (-not (Test-NodeVersion -VersionText "25.1")) { throw "a newer major should be accepted" }
  if (Test-NodeVersion -VersionText "22.18.0") { throw "Node 22 should be rejected" }
  if (Test-NodeVersion -VersionText "22.6.0") { throw "Node 22.6 should be rejected" }
  if (Test-NodeVersion -VersionText "20.11.1") { throw "Node 20 should be rejected" }

  if ((Get-WindowsServiceIdentity -Account "NT AUTHORITY\NetworkService") -ne "*S-1-5-20") {
    throw "NetworkService must map to its SID"
  }
  if ((Get-WindowsServiceIdentity -Account "NT AUTHORITY\SYSTEM") -ne "*S-1-5-18") {
    throw "SYSTEM must map to its SID"
  }
  if ((Get-WindowsServiceIdentity -Account "DOMAIN\someone") -ne "DOMAIN\someone") {
    throw "a custom account name must be kept as-is"
  }

  Write-Host "windows deployment self-test passed"
} finally {
  Remove-Item -Recurse -Force -LiteralPath $root -ErrorAction SilentlyContinue
}
