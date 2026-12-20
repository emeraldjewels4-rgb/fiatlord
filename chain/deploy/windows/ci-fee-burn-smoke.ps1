$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($env:BRANCH)) { throw "No branch in the event." }

$installDir = "C:\nightowl-ci\install"
$dataDir = "C:\nightowl-ci\data"
$backupDir = "C:\nightowl-ci\backups"
Remove-Item "C:\nightowl-ci" -Recurse -Force -ErrorAction SilentlyContinue

try {
  $installer = Join-Path (Get-Location) "chain\deploy\windows\install-service.ps1"
  $passphrase = "ci-backup-" + [guid]::NewGuid().ToString("N") + "-passphrase"
  $sourceRoot = (Get-Location).Path
  $installArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$installer`" -SourceRoot `"$sourceRoot`" -Branch `"$env:BRANCH`" -InstallDir `"$installDir`" -DataDir `"$dataDir`" -P2PPort 28100 -RpcPort 28545 -NoMine -FeeBurnTask -BackupTask -BackupDir `"$backupDir`" -BackupKeep 2 -BackupPassphraseStdin"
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
    $installOut.Result | Set-Content -Path "C:\nightowl-ci\install-out.txt" -ErrorAction SilentlyContinue
    $installErr.Result | Set-Content -Path "C:\nightowl-ci\install-err.txt" -ErrorAction SilentlyContinue
    throw "Installer failed with exit code $($proc.ExitCode)"
  }
  # Write-Host $installOut.Result

  $expectedConfigSha256 = "dacbb2520ac3eadd86ac3f14e0ec1a61ed82dc25aabad68f2d0c48052ae3f31e"
  $expectedGenesisHash = "000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942"
  $installedConfig = Join-Path $installDir "chain\chain.config.json"
  $installedHash = (Get-FileHash -Path $installedConfig -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($installedHash -ne $expectedConfigSha256) {
    throw "Installed chain.config.json SHA-256 is $installedHash, expected $expectedConfigSha256."
  }

  $startTask = Get-ScheduledTask -TaskName "LoveriverEntangle" -ErrorAction Stop
  $watchTask = Get-ScheduledTask -TaskName "LoveriverEntangleWatchdog" -ErrorAction Stop
  $watchFile = Join-Path $dataDir "watchdog.ps1"
  if (-not (Test-Path $watchFile)) { throw "watchdog.ps1 was not written: $watchFile" }
  if (-not (Select-String -Path $watchFile -Pattern "api/status" -Quiet)) {
    throw "watchdog.ps1 does not read /api/status."
  }
  $watchText = Get-Content -Path $watchFile -Raw -Encoding UTF8
  if ($watchText -match "__[A-Z_]+__") {
    throw "watchdog.ps1 has an unreplaced placeholder: $($Matches[0])"
  }
  foreach ($needle in @(
    "api/status", "api/peers", "api/mining",
    "loveriver-entangle-1",
    $expectedGenesisHash, $expectedConfigSha256,
    "Stop-ScheduledTask", "Get-NetTCPConnection", "Invoke-LogRotation",
    "Win32_LogicalDisk"
  )) {
    if (-not (Select-String -Path $watchFile -Pattern $needle -SimpleMatch -Quiet)) {
      throw "watchdog.ps1 is missing $needle."
    }
  }
  if (-not (Select-String -Path $watchFile -Pattern $installedConfig -SimpleMatch -Quiet)) {
    throw "watchdog.ps1 does not check the installed chain config: $installedConfig"
  }
  $tokens = $null
  $errors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($watchFile, [ref]$tokens, [ref]$errors) | Out-Null
  if ($errors.Count -gt 0) {
    throw "watchdog.ps1 has $($errors.Count) parse error(s): $($errors[0].Message)"
  }
  if (@($watchTask.Actions)[0].Execute -notlike "*powershell.exe*") {
    throw "The watchdog task does not run powershell.exe."
  }
  $burnTask = Get-ScheduledTask -TaskName "LoveriverEntangleFeeBurn" -ErrorAction Stop
  $burnFile = Join-Path $installDir "chain\burn-fees.cmd"
  if (-not (Test-Path $burnFile)) { throw "burn-fees.cmd was not written: $burnFile" }
  if (-not (Select-String -Path $burnFile -Pattern "fee-wallet burn-all" -Quiet)) {
    throw "burn-fees.cmd does not call fee-wallet burn-all."
  }

  $startAction = @($startTask.Actions)[0]
  if ($startAction.Arguments -notlike "*start-node.cmd*") {
    throw "The node task does not run start-node.cmd."
  }

  $burnTriggers = @($burnTask.Triggers)
  if ($burnTriggers.Count -ne 1) {
    throw "The fee-burn task must have exactly one trigger, found $($burnTriggers.Count)."
  }
  $burnTrigger = $burnTriggers[0]
  # The COM-based monthly trigger reports its CIM class as MSFT_TaskTrigger on
  # Windows Server 2022, so verify "monthly" through its properties instead.
  if ($burnTrigger.CimClass.CimClassName -notin @("MSFT_TaskMonthlyTrigger","MSFT_TaskTrigger")) {
    throw "The fee-burn trigger has an unexpected class: $($burnTrigger.CimClass.CimClassName)"
  }
  # The COM-created monthly trigger does not expose MonthsOfYear/DaysOfMonth
  # through the CIM object on Windows Server 2022, so verify via the task XML.
  $burnXml = Export-ScheduledTask -TaskName $BurnTaskName
  if ($burnXml -notmatch "ScheduleByMonth") {
    throw "The fee-burn trigger is not a monthly calendar trigger."
  }
  if ($burnXml -notmatch "<DaysOfMonth>\s*<Day>1</Day>\s*</DaysOfMonth>") {
    throw "The fee-burn trigger is not set for day 1."
  }
  if ([string]$burnTrigger.RandomDelay -ne "PT15M") {
    throw "The fee-burn trigger has the wrong random delay: $($burnTrigger.RandomDelay)"
  }
  $startBoundary = [datetime]$burnTrigger.StartBoundary
  if ($startBoundary.Day -ne 1 -or $startBoundary.Hour -ne 3 -or $startBoundary.Minute -ne 0) {
    throw "The fee-burn trigger is not day 1 at 03:00: $($burnTrigger.StartBoundary)"
  }
  if (-not $burnTrigger.Enabled) {
    throw "The fee-burn trigger is disabled."
  }

  $burnAction = @($burnTask.Actions)[0]
  if ($burnAction.Execute -notlike "*cmd.exe") {
    throw "The fee-burn action is not cmd.exe: $($burnAction.Execute)"
  }
  if ($burnAction.Arguments -notlike "*burn-fees.cmd*") {
    throw "The fee-burn task does not run burn-fees.cmd."
  }
  if ($burnAction.WorkingDirectory -notlike "*\chain") {
    throw "The fee-burn action has the wrong working directory: $($burnAction.WorkingDirectory)"
  }

  $backupTask = Get-ScheduledTask -TaskName "LoveriverEntangleBackup" -ErrorAction Stop
  $backupFile = Join-Path $dataDir "backup.ps1"
  if (-not (Test-Path $backupFile)) { throw "backup.ps1 was not written: $backupFile" }
  $backupText = Get-Content -Path $backupFile -Raw -Encoding UTF8
  if ($backupText -match "__[A-Z_]+__") {
    throw "backup.ps1 has an unreplaced placeholder: $($Matches[0])"
  }
  if (-not (Select-String -Path $backupFile -Pattern "backup.mjs" -SimpleMatch -Quiet)) {
    throw "backup.ps1 does not call backup.mjs."
  }
  if (-not (Select-String -Path $backupFile -Pattern "restore check" -SimpleMatch -Quiet)) {
    throw "backup.ps1 does not run a restore check."
  }
  $backupTokens = $null
  $backupErrors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($backupFile, [ref]$backupTokens, [ref]$backupErrors) | Out-Null
  if ($backupErrors.Count -gt 0) {
    throw "backup.ps1 has $($backupErrors.Count) parse error(s): $($backupErrors[0].Message)"
  }
  $backupAction = @($backupTask.Actions)[0]
  if ($backupAction.Execute -notlike "*powershell.exe*") {
    throw "The backup action is not powershell.exe: $($backupAction.Execute)"
  }
  if ($backupAction.Arguments -notlike "*backup.ps1*") {
    throw "The backup action does not run backup.ps1."
  }
  if ($backupAction.WorkingDirectory -notlike "*\chain") {
    throw "The backup action has the wrong working directory: $($backupAction.WorkingDirectory)"
  }
  $backupTriggers = @($backupTask.Triggers)
  if ($backupTriggers.Count -ne 1) {
    throw "The backup task must have exactly one trigger, found $($backupTriggers.Count)."
  }
  $backupTrigger = $backupTriggers[0]
  # The COM-based daily trigger reports its CIM class as MSFT_TaskTrigger on
  # Windows Server 2022, so verify "daily" through its properties instead.
  if ($backupTrigger.CimClass.CimClassName -notin @("MSFT_TaskDailyTrigger","MSFT_TaskTrigger")) {
    throw "The backup trigger has an unexpected class: $($backupTrigger.CimClass.CimClassName)"
  }
  # The COM-created daily trigger does not expose DaysInterval through the
  # CIM object on Windows Server 2022, so verify via the task XML.
  $backupXml = Export-ScheduledTask -TaskName $BackupTaskName
  if ($backupXml -notmatch "ScheduleByDay") {
    throw "The backup trigger is not a daily calendar trigger."
  }
  if ([string]$backupTrigger.RandomDelay -ne "PT15M") {
    throw "The backup trigger has the wrong random delay: $($backupTrigger.RandomDelay)"
  }
  $backupStart = [datetime]$backupTrigger.StartBoundary
  if ($backupStart.Hour -ne 3 -or $backupStart.Minute -ne 30) {
    throw "The backup trigger is not 03:30: $($backupTrigger.StartBoundary)"
  }
  if (-not $backupTrigger.Enabled) {
    throw "The backup trigger is disabled."
  }
  $secret = Get-ItemProperty -Path "HKLM:\SOFTWARE\LoveriverEntangle" -Name "BackupPassphrase" -ErrorAction Stop
  if (-not ($secret.BackupPassphrase -is [byte[]]) -or $secret.BackupPassphrase.Length -lt 32) {
    throw "The backup passphrase is not stored as a DPAPI blob."
  }
  if ([Text.Encoding]::UTF8.GetString($secret.BackupPassphrase).Contains($passphrase)) {
    throw "The backup passphrase was stored in plain text."
  }
  $secretAcl = Get-Acl -Path "HKLM:\SOFTWARE\LoveriverEntangle"
  if (-not $secretAcl.AreAccessRulesProtected) {
    throw "The backup secret registry key still inherits permissions."
  }
  $secretRules = @($secretAcl.Access)
  if ($secretRules.Count -ne 2) {
    throw "The backup secret registry key must grant only SYSTEM and Administrators, found $($secretRules.Count) rule(s)."
  }
  $allowedSecretSids = @("S-1-5-18", "S-1-5-32-544")
  foreach ($secretRule in $secretRules) {
    $secretSid = $secretRule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    if ($allowedSecretSids -notcontains $secretSid) {
      throw "The backup secret registry key grants access to unexpected SID $secretSid."
    }
    if ($secretRule.IsInherited) {
      throw "The backup secret registry key has an inherited rule."
    }
  }

  $backupFile = Join-Path $dataDir "backup.ps1"
  Write-Host "Running backup.ps1 directly..."
  $backupRunOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $backupFile 2>&1 | Out-String
  Write-Host "backup.ps1 exit code: $LASTEXITCODE"
  if ($LASTEXITCODE -ne 0) {
    Write-Host "backup.ps1 output:"
    Write-Host $backupRunOut
    $backupLog = Join-Path $dataDir "logs\backup.log"
    if (Test-Path $backupLog) { Write-Host "backup.log tail:"; Get-Content $backupLog -Tail 20 }
    throw "backup.ps1 failed (exit $LASTEXITCODE)"
  }
  $latestBackup = Get-ChildItem -Path $backupDir -Filter "nightowl-*.bak" -File -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
  $backupLog = Join-Path $dataDir "logs\backup.log"
  if (-not $latestBackup) {
    $backupLog = Join-Path $dataDir "logs\backup.log"
    if (Test-Path $backupLog) { Write-Host "backup.log tail:"; Get-Content $backupLog -Tail 20 }
    throw "backup.ps1 did not write a backup file."
  }
  $backupLogText = Get-Content -Path $backupLog -Raw -Encoding UTF8
  $errLine = ($backupLogText -split "`r?`n" | Where-Object { $_ -match "ERROR" } | Select-Object -First 1)
  if ($backupLogText -notmatch "OK restore check: restore check passed:") {
    Write-Host "backup.log tail:"
    Get-Content $backupLog -Tail 20
    throw "Backup failed: $errLine"
  }
  if ($backupLogText -notmatch "OK backup written:") {
    throw "The backup log has no written backup line: $backupLogText"
  }
  if ($backupLogText -match "ERROR") {
    throw "The backup log has an error: $backupLogText"
  }
  if ($backupLogText.Contains($passphrase)) {
    throw "The backup log contains the passphrase."
  }
  $backupBytes = [IO.File]::ReadAllBytes($latestBackup.FullName)
  if ($backupBytes.Length -le 64) { throw "The backup file is too short." }
  if ([Text.Encoding]::ASCII.GetString($backupBytes, 0, 12) -ne "NIGHTOWLBAK1") {
    throw "The backup file does not start with the NIGHTOWL encrypted header."
  }
  if ([Text.Encoding]::UTF8.GetString($backupBytes).Contains($passphrase)) {
    throw "The backup file contains the passphrase in plain text."
  }
  $plainFiles = Get-ChildItem -Path $dataDir, $backupDir -Recurse -File | Where-Object { $_.Name -notlike "nightowl-*.bak" }
  foreach ($plainFile in $plainFiles) {
    $plainText = Get-Content -LiteralPath $plainFile.FullName -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
    if ($plainText -and $plainText.Contains($passphrase)) {
      throw "The passphrase was found in a file: $($plainFile.FullName)"
    }
  }
  $nodeBinary = "C:\Program Files\nodejs\node.exe"
  if (-not (Test-Path $nodeBinary)) { $nodeBinary = (Get-Command node.exe -ErrorAction Stop).Source }
  try {
    $manualCheck = $passphrase | & $nodeBinary (Join-Path $installDir "chain\scripts\backup.mjs") check --in $latestBackup.FullName --source $dataDir --require miner.json --require data --match miner.json --match fee-wallets --passphrase-stdin 2>&1 | Out-String
  } catch {
    $manualCheck = "THREW: $($_.Exception.Message)"
  }
  $mc = $manualCheck
  if ($mc.Length -gt 500) { $mc = $mc.Substring(0,500) }

  if ($LASTEXITCODE -ne 0) { throw "Manual restore check failed: $manualCheck" }
  if ($manualCheck -notmatch "restore check passed") { throw "Manual restore check did not report success: $manualCheck" }

  $status = Invoke-RestMethod -Uri "http://127.0.0.1:28545/api/status" -TimeoutSec 10
  if ($status.chainId -ne "loveriver-entangle-1") {
    throw "Unexpected chain id: $($status.chainId)"
  }
  if ($status.genesisHash -ne $expectedGenesisHash) {
    throw "Unexpected genesis hash: $($status.genesisHash)"
  }
  Write-Host "Fee-burn and backup smoke test passed: monthly burn, daily encrypted backup, restore check and DPAPI secret are correct."
} finally {
  Stop-ScheduledTask -TaskName "LoveriverEntangle" -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName "LoveriverEntangle" -Confirm:$false -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName "LoveriverEntangleWatchdog" -Confirm:$false -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName "LoveriverEntangleFeeBurn" -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName "LoveriverEntangleFeeBurn" -Confirm:$false -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName "LoveriverEntangleBackup" -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName "LoveriverEntangleBackup" -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -Path "HKLM:\SOFTWARE\LoveriverEntangle" -Recurse -Force -ErrorAction SilentlyContinue
}

# Preflight -Check must pass on the installed config and on the branch
# config, and must reject a different chain.config.json.
for ($i = 0; $i -lt 20; $i++) {
  $busy = @()
  foreach ($port in @(28100, 28545)) {
    $busy += @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
  }
  if ($busy.Count -eq 0) { break }
  Start-Sleep -Milliseconds 500
}
$checkScript = ".\chain\deploy\windows\install-service.ps1"
$checkOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $checkScript -Check -InstallDir $installDir -DataDir $dataDir -P2PPort 28100 -RpcPort 28545 -Branch $env:BRANCH -BackupTask 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) {
  throw "-Check failed on the installed layout (exit $LASTEXITCODE): $checkOutput"
}
if ($checkOutput -notmatch "All checks passed") {
  throw "-Check did not report success: $checkOutput"
}
$freshDir = "C:\nightowl-ci\check-fresh"
$freshOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $checkScript -Check -InstallDir $freshDir -DataDir $dataDir -P2PPort 28100 -RpcPort 28545 -Branch $env:BRANCH 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) {
  throw "-Check failed when it read the branch config (exit $LASTEXITCODE): $freshOutput"
}
$badDir = "C:\nightowl-ci\bad-config"
New-Item -ItemType Directory -Path (Join-Path $badDir "chain") -Force | Out-Null
Set-Content -Path (Join-Path $badDir "chain\chain.config.json") -Value '{"chainId":"other-chain-9"}' -Encoding ASCII
$badOutput = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $checkScript -Check -InstallDir $badDir -DataDir $dataDir -P2PPort 28100 -RpcPort 28545 -Branch $env:BRANCH 2>&1 | Out-String
if ($LASTEXITCODE -eq 0) {
  throw "-Check accepted a wrong chain config: $badOutput"
}
if ($badOutput -notmatch "config SHA-256") {
  throw "-Check did not report the config SHA-256 problem: $badOutput"
}
Write-Host "Preflight -Check passed for the installed config, the branch config, and rejected a wrong config."
