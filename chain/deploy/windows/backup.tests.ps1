# Tests for chain/deploy/windows/backup.ps1.
#
# Run with Windows PowerShell 5.1 or PowerShell 7:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\chain\deploy\windows\backup.tests.ps1
#
# The tests replace the install placeholders, dot-source the installed copy in
# library mode, mock only the clock and passphrase source, and run the real
# Node.js backup script on temporary data. They change nothing outside a
# temporary folder.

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

$templatePath = Join-Path $PSScriptRoot "backup.ps1"
$repoChainDir = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$nodeCommand = Get-Command node -ErrorAction Stop
$nodeExe = $nodeCommand.Source
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ("nightowl-backup-tests-" + [guid]::NewGuid().ToString("N"))
$testData = Join-Path $testRoot "data"
$testLogs = Join-Path $testData "logs"
$testBackups = Join-Path $testRoot "backups"
$installedDir = Join-Path $testRoot "installed"
New-Item -ItemType Directory -Path $installedDir -Force | Out-Null

$installedBackup = Join-Path $installedDir "backup.ps1"
$template = Get-Content -LiteralPath $templatePath -Raw -Encoding UTF8
$installed = $template.Replace("__DATA_DIR__", $testData).Replace("__CHAIN_DIR__", $repoChainDir).Replace("__BACKUP_DIR__", $testBackups).Replace("__NODE_EXE__", $nodeExe).Replace("__BACKUP_KEEP__", "3")
Set-Content -LiteralPath $installedBackup -Value $installed -Encoding UTF8

# Load the backup functions only; the run is called by the tests below.
. $installedBackup -LibraryOnly

$script:MockNow = [datetime]::SpecifyKind((Get-Date "2026-12-20T09:00:00"), [DateTimeKind]::Utc)
$script:MockPassphrase = "correct horse battery staple"

function Get-BackupNow { return $script:MockNow }
function Get-BackupPassphrase { return $script:MockPassphrase }

function Get-BackupLog {
  if (-not (Test-Path -LiteralPath (Join-Path $testLogs "backup.log"))) { return "" }
  return (Get-Content -LiteralPath (Join-Path $testLogs "backup.log") -Raw -Encoding UTF8)
}

function Write-TestData {
  New-Item -ItemType Directory -Path (Join-Path $testData "data") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $testData "fee-wallets") -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $testData "miner.json") -Value '{"address":"a"}' -Encoding ASCII
  Set-Content -LiteralPath (Join-Path (Join-Path $testData "data") "node.dat") -Value "node data" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path (Join-Path $testData "fee-wallets") "nightowl.json") -Value '{"asset":"nightowl"}' -Encoding ASCII
}

function Reset-Mock {
  if (Test-Path -LiteralPath $testData) { Remove-Item -LiteralPath $testData -Recurse -Force }
  if (Test-Path -LiteralPath $testBackups) { Remove-Item -LiteralPath $testBackups -Recurse -Force }
  Write-TestData
  $script:MockNow = [datetime]::SpecifyKind((Get-Date "2026-12-20T09:00:00"), [DateTimeKind]::Utc)
  $script:MockPassphrase = "correct horse battery staple"
  $script:backupKeep = 3
  $script:backupLogMaxBytes = 1MB
  $script:logBackups = 3
  $script:backupDir = $testBackups
}

function Invoke-Test([string]$Name, [scriptblock]$Body) {
  Write-Host "- $Name"
  Reset-Mock
  $before = $script:Passed + $script:Failed
  try {
    & $Body
  } catch {
    Write-TestResult $false ("test threw: " + $_.Exception.Message)
  }
  if ($script:Passed + $script:Failed -eq $before) {
    Write-TestResult $false "test made no checks"
  }
}

Invoke-Test "passphrase validation requires 12 to 256 printable ASCII characters on one line" {
  Assert-True (Test-BackupPassphrase "correct horse battery staple") "a long passphrase is accepted"
  Assert-True (-not (Test-BackupPassphrase "")) "an empty passphrase is refused"
  Assert-True (-not (Test-BackupPassphrase "short")) "a short passphrase is refused"
  Assert-True (-not (Test-BackupPassphrase "long enough`nsecond line")) "a multi-line passphrase is refused"
  Assert-True (-not (Test-BackupPassphrase "pässphrase long enough")) "a non-ASCII passphrase is refused"
  Assert-True (-not (Test-BackupPassphrase ("x" * 257))) "a passphrase over 256 characters is refused"
  Assert-True (Test-BackupPassphrase ("x" * 256)) "a 256 character passphrase is accepted"
}

Invoke-Test "arguments quote paths with spaces and never add a passphrase" {
  Assert-Equal "simple" (ConvertTo-BackupArgument "simple") "a simple argument is not quoted"
  Assert-Equal '"C:\Program Files\nodejs\node.exe"' (ConvertTo-BackupArgument "C:\Program Files\nodejs\node.exe") "a path with a space is quoted"
  Assert-Equal '"say \"hi\""' (ConvertTo-BackupArgument 'say "hi"') "quotes are escaped"
  Assert-Equal '"C:\dir with space\\"' (ConvertTo-BackupArgument 'C:\dir with space\') "a trailing backslash is doubled inside quotes"
  $line = (ConvertTo-BackupArgument "create") + " " + (ConvertTo-BackupArgument "C:\a b\backup.mjs") + " " + (ConvertTo-BackupArgument "--passphrase-stdin")
  Assert-NotContains $line "correct horse battery staple" "the argument line has no passphrase"
}

Invoke-Test "a scheduled run creates an encrypted backup and passes the restore check" {
  $previousEnv = $env:NIGHTOWL_BACKUP_PASSPHRASE
  $env:NIGHTOWL_BACKUP_PASSPHRASE = "wrong environment passphrase"
  try {
    $code = Invoke-BackupRun
  } finally {
    if ($null -eq $previousEnv) {
      Remove-Item Env:NIGHTOWL_BACKUP_PASSPHRASE -ErrorAction SilentlyContinue
    } else {
      $env:NIGHTOWL_BACKUP_PASSPHRASE = $previousEnv
    }
  }
  Assert-Equal 0 $code "the backup run exits 0"
  $backupFile = Join-Path $testBackups "nightowl-20261220-090000.bak"
  Assert-True (Test-Path -LiteralPath $backupFile) "the timestamped backup file exists"
  $bytes = [IO.File]::ReadAllBytes($backupFile)
  Assert-Equal "NIGHTOWLBAK1" ([Text.Encoding]::ASCII.GetString($bytes, 0, 12)) "the backup has the NIGHTOWL encrypted header"
  Assert-True ($bytes.Length -gt 64) "the backup has content"
  $backupText = [Text.Encoding]::UTF8.GetString($bytes)
  Assert-NotContains $backupText '{"address":"a"}' "the miner key is not stored in plain text"
  Assert-NotContains $backupText "correct horse battery staple" "the passphrase is not stored in the backup"
  $log = Get-BackupLog
  Assert-Contains $log "OK backup written: $backupFile" "the log records the backup file"
  Assert-Contains $log "OK restore check: restore check passed:" "the log records the restore check"
  Assert-Contains $log "OK backup run finished" "the log records the finished run"
  Assert-NotContains $log "correct horse battery staple" "the log has no passphrase"
  Assert-NotContains $log "wrong environment passphrase" "the log has no environment passphrase"
  Assert-Equal 3 $script:backupKeep "the keep limit is unchanged"

  $backupScript = Join-Path $repoChainDir (Join-Path "scripts" "backup.mjs")
  try {
    $verifyOut = $script:MockPassphrase | & $nodeExe $backupScript check --in $backupFile --source $testData --require miner.json --require data --match miner.json --match fee-wallets --passphrase-stdin 2>&1 | Out-String
  } catch {
    $verifyOut = "THREW: $($_.Exception.Message)"
  }
  Assert-Equal 0 $LASTEXITCODE "the backup opens with the stdin passphrase and matches the key files"
  Assert-Contains $verifyOut "restore check passed:" "the independent check reports success"
  Assert-NotContains $verifyOut "correct horse battery staple" "the independent check prints no passphrase"
  try {
    $wrongOut = "wrong environment passphrase" | & $nodeExe $backupScript check --in $backupFile --passphrase-stdin 2>&1 | Out-String
  } catch {
    $wrongOut = "THREW: $($_.Exception.Message)"
  }
  Assert-True ($LASTEXITCODE -ne 0) "the decoy environment passphrase does not open the backup"
  Assert-NotContains $wrongOut "correct horse battery staple" "the failed check prints no passphrase"
}

Invoke-Test "old backups are pruned and the newest backups are kept" {
  New-Item -ItemType Directory -Path $testBackups -Force | Out-Null
  foreach ($name in @(
    "nightowl-20261215-033000.bak",
    "nightowl-20261216-033000.bak",
    "nightowl-20261217-033000.bak",
    "nightowl-20261218-033000.bak",
    "nightowl-20261219-033000.bak"
  )) {
    Set-Content -LiteralPath (Join-Path $testBackups $name) -Value "old" -Encoding ASCII
  }
  Set-Content -LiteralPath (Join-Path $testBackups "notes.txt") -Value "keep me" -Encoding ASCII
  $script:backupKeep = 2
  $code = Invoke-BackupRun
  Assert-Equal 0 $code "the backup run exits 0"
  $remaining = @(Get-ChildItem -LiteralPath $testBackups -Filter "nightowl-*.bak" -File | Sort-Object Name | ForEach-Object { $_.Name })
  Assert-Equal 2 $remaining.Count "only the keep limit of backups remains"
  Assert-Equal "nightowl-20261219-033000.bak" $remaining[0] "the newest old backup is kept"
  Assert-Equal "nightowl-20261220-090000.bak" $remaining[1] "the new backup is kept"
  Assert-True (Test-Path -LiteralPath (Join-Path $testBackups "notes.txt")) "unrelated files are not removed"
  Assert-Contains (Get-BackupLog) "OK removed 4 old backup(s)" "the log records removed old backups"
}

Invoke-Test "a failed restore check removes the new backup and exits 1" {
  Remove-Item -LiteralPath (Join-Path $testData "miner.json") -Force
  $code = Invoke-BackupRun
  Assert-Equal 1 $code "a failed restore check exits 1"
  $backups = @(Get-ChildItem -LiteralPath $testBackups -Filter "nightowl-*.bak" -File -ErrorAction SilentlyContinue)
  Assert-Equal 0 $backups.Count "the unverified backup is removed"
  $log = Get-BackupLog
  Assert-NotContains $log "OK backup written:" "the log does not call a failed backup written"
  Assert-Contains $log "ERROR backup failed: restore check failed:" "the log records the failed restore check"
  Assert-Contains $log "missing required entry: miner.json" "the log says which entry was missing"
  Assert-NotContains $log "correct horse battery staple" "the failure log has no passphrase"
}

Invoke-Test "same-second backups keep the newest file when pruning" {
  $script:backupKeep = 1
  $first = Invoke-BackupRun
  Assert-Equal 0 $first "the first backup run exits 0"
  Start-Sleep -Milliseconds 50
  $second = Invoke-BackupRun
  Assert-Equal 0 $second "the second backup run exits 0"
  $existing = @(Get-ChildItem -LiteralPath $testBackups -Filter "nightowl-*.bak" -File | Sort-Object Name -Descending)
  Assert-Equal 1 $existing.Count "only the newest same-second backup remains"
  Assert-Equal "nightowl-20261220-090000-1.bak" $existing[0].Name "the collision suffix backup is kept"
}

Invoke-Test "a failed create logs an error and exits 1" {
  Remove-Item -LiteralPath $testBackups -Recurse -Force -ErrorAction SilentlyContinue
  Set-Content -LiteralPath $testBackups -Value "not a folder" -Encoding ASCII
  $code = Invoke-BackupRun
  Assert-Equal 1 $code "a failed create exits 1"
  $log = Get-BackupLog
  Assert-Contains $log "ERROR backup failed: backup create failed:" "the log records the create failure"
  Assert-NotContains $log "correct horse battery staple" "the create failure log has no passphrase"
}

Invoke-Test "a short passphrase is refused before any backup file is made" {
  $script:MockPassphrase = "short"
  $code = Invoke-BackupRun
  Assert-Equal 1 $code "a short passphrase exits 1"
  Assert-True (-not (Test-Path -LiteralPath $testBackups)) "no backup folder content is created"
  Assert-Contains (Get-BackupLog) "ERROR backup failed: The backup passphrase must be 12 to 256 printable ASCII characters." "the log records the short passphrase"
}

Invoke-Test "backup log rotates and keeps three copies" {
  New-Item -ItemType Directory -Path $testLogs -Force | Out-Null
  $script:backupLogMaxBytes = 200
  Set-Content -LiteralPath (Join-Path $testLogs "backup.log.3") -Value "old-3" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $testLogs "backup.log.2") -Value "old-2" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $testLogs "backup.log.1") -Value "old-1" -Encoding ASCII
  Set-Content -LiteralPath (Join-Path $testLogs "backup.log") -Value ("b" * 300) -Encoding ASCII -NoNewline
  $rotated = Invoke-BackupLogRotation
  Assert-True $rotated "a large log rotates"
  Assert-Equal "old-1" (Get-Content -LiteralPath (Join-Path $testLogs "backup.log.2") -Raw).Trim() "backup.log.1 moves to .2"
  Assert-Equal "old-2" (Get-Content -LiteralPath (Join-Path $testLogs "backup.log.3") -Raw).Trim() "backup.log.2 moves to .3"
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $testLogs "backup.log.4"))) "only three backup logs are kept"
  Assert-Equal 300 (Get-Item -LiteralPath (Join-Path $testLogs "backup.log.1")).Length "the current log becomes .1"
}

if (Test-Path -LiteralPath $testRoot) {
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host ("{0} checks passed, {1} failed" -f $script:Passed, $script:Failed)
if ($script:Failed -gt 0) { exit 1 }
exit 0
