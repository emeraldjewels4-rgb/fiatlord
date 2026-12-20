param()
$ErrorActionPreference = "Stop"
$branch = $env:BRANCH
if ([string]::IsNullOrWhiteSpace($branch)) { throw "No branch in the event." }
$installDir = "C:\nightowl-ci\install"
$dataDir = "C:\nightowl-ci\data"
$backupDir = "C:\nightowl-ci\backups"
Remove-Item "C:\nightowl-ci" -Recurse -Force -ErrorAction SilentlyContinue

$installer = Join-Path (Get-Location) "chain\deploy\windows\install-service.ps1"
$passphrase = "ci-backup-" + [guid]::NewGuid().ToString("N") + "-passphrase"
$installArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$installer`" -Branch `"$branch`" -InstallDir `"$installDir`" -DataDir `"$dataDir`" -P2PPort 28100 -RpcPort 28545 -NoMine -FeeBurnTask -BackupTask -BackupDir `"$backupDir`" -BackupKeep 2 -BackupPassphraseStdin"
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "powershell.exe"
$psi.Arguments = $installArgs
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
[void]$proc.Start()
$installOut = $proc.StandardOutput.ReadToEndAsync()
$installErr = $proc.StandardError.ReadToEndAsync()
$proc.StandardInput.WriteLine($passphrase)
$proc.StandardInput.Close()
$proc.WaitForExit()
if ($proc.ExitCode -ne 0) {
  Write-Host "INSTALL FAILED: $($installErr.Result)"
  throw "Installer failed: $($installErr.Result) $($installOut.Result)"
}

Start-ScheduledTask -TaskName "LoveriverEntangleBackup"
$latestBackup = $null
$backupLog = Join-Path $dataDir "logs\backup.log"
for ($wait = 0; $wait -lt 60; $wait++) {
  $latestBackup = Get-ChildItem -Path $backupDir -Filter "nightowl-*.bak" -File -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
  if ($latestBackup -and (Test-Path $backupLog) -and (Select-String -Path $backupLog -Pattern "OK backup run finished" -SimpleMatch -Quiet)) { break }
  Start-Sleep -Seconds 1
}
Write-Host "=== BACKUP LOG ==="
if (Test-Path $backupLog) { Get-Content $backupLog }
Write-Host "=== END LOG ==="

$backupLogText = if (Test-Path $backupLog) { Get-Content -Path $backupLog -Raw -Encoding UTF8 } else { "" }
$errLine = ($backupLogText -split "`r?`n" | Where-Object { $_ -match "ERROR" } | Select-Object -First 1)
Write-Host "DEBUG ERROR LINE: $errLine"

# manual check
$nodeBinary = "C:\Program Files\nodejs\node.exe"
if (-not (Test-Path $nodeBinary)) { $nodeBinary = (Get-Command node.exe -ErrorAction Stop).Source }
$manualCheck = $passphrase | & $nodeBinary (Join-Path $installDir "chain\scripts\backup.mjs") check --in $latestBackup.FullName --source $dataDir --require miner.json --require data --match miner.json --match fee-wallets --passphrase-stdin 2>&1 | Out-String
Write-Host "DEBUG MANUAL CHECK EXIT=$LASTEXITCODE"
Write-Host "DEBUG MANUAL CHECK OUTPUT: $manualCheck"

if ($LASTEXITCODE -ne 0) { throw "Manual restore check failed: $manualCheck" }
Write-Host "DEBUG OK"