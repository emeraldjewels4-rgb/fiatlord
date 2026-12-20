try {
$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -ne 5) {
  throw "Expected Windows PowerShell 5.1, got $($PSVersionTable.PSVersion)"
}
foreach ($file in @(
  "chain/deploy/windows/install-service.ps1",
  "chain/deploy/windows/watchdog.ps1",
  "chain/deploy/windows/watchdog.tests.ps1",
  "chain/deploy/windows/backup.ps1",
  "chain/deploy/windows/backup.tests.ps1"
)) {
  $tokens = $null
  $errors = $null
  [System.Management.Automation.Language.Parser]::ParseFile(
    $file,
    [ref]$tokens,
    [ref]$errors
  ) | Out-Null
  if ($errors.Count -gt 0) {
    $errors | ForEach-Object {
      Write-Host ("{0}:{1}:{2} {3}" -f $file, $_.Extent.StartLineNumber, $_.Extent.StartColumnNumber, $_.Message)
    }
    throw "$($errors.Count) parse error(s) in $file"
  }
  Write-Host "PowerShell $($PSVersionTable.PSVersion) parsed $file"
}

      - name: Check branch zip and config URLs
        shell: powershell
        env:
REPO: ${{ github.event.pull_request.head.repo.full_name || github.repository }}
BRANCH: ${{ github.head_ref || github.ref_name }}
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repo = $env:REPO
$branch = $env:BRANCH
if ([string]::IsNullOrWhiteSpace($repo)) { throw "No repository in the event." }
if ([string]::IsNullOrWhiteSpace($branch)) { throw "No branch in the event." }

$zipUrl = "https://codeload.github.com/$repo/zip/refs/heads/$branch"
$rawUrl = "https://raw.githubusercontent.com/$repo/$branch/chain/chain.config.json"
$zip = Join-Path $env:RUNNER_TEMP "nightowl.zip"
$raw = Join-Path $env:RUNNER_TEMP "chain.config.json"
$dest = Join-Path $env:RUNNER_TEMP "nightowl-zip"

Write-Host "branch $branch"
Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing
Invoke-WebRequest -Uri $rawUrl -OutFile $raw -UseBasicParsing

if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
Expand-Archive -Path $zip -DestinationPath $dest -Force
$zipConfig = Get-ChildItem -Path $dest -Recurse -Filter "chain.config.json" |
  Where-Object { $_.Directory.Name -eq "chain" } |
  Select-Object -First 1
if (-not $zipConfig) { throw "The zip has no chain/chain.config.json." }

$zipHash = (Get-FileHash -Path $zipConfig.FullName -Algorithm SHA256).Hash
$rawHash = (Get-FileHash -Path $raw -Algorithm SHA256).Hash
if ($zipHash -ne $rawHash) {
  throw "The zip and raw configs differ: $zipHash vs $rawHash"
}

$expectedConfigSha256 = "dacbb2520ac3eadd86ac3f14e0ec1a61ed82dc25aabad68f2d0c48052ae3f31e"
$expectedGenesisHash = "000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942"
if ($rawHash.ToLowerInvariant() -ne $expectedConfigSha256) {
  throw "Unexpected chain.config.json SHA-256: $rawHash (expected $expectedConfigSha256)"
}
if ($zipHash.ToLowerInvariant() -ne $expectedConfigSha256) {
  throw "Unexpected zip chain.config.json SHA-256: $zipHash (expected $expectedConfigSha256)"
}

$cfg = Get-Content -Path $raw -Raw -Encoding UTF8 | ConvertFrom-Json
if ($cfg.chainId -ne "loveriver-entangle-1") {
  throw "Unexpected chain id: $($cfg.chainId)"
}
$allocations = @($cfg.genesis.allocations)
$count = $allocations.Count
if ($count -ne 9999) {
  throw "Expected 9999 allocations, found $count"
}
$unique = @($allocations | ForEach-Object { $_.address } | Sort-Object -Unique).Count
if ($unique -ne 9999) {
  throw "Expected 9999 unique allocation addresses, found $unique"
}
$wrongAmount = @($allocations | Where-Object { [string]$_.amount -ne "999999999000000000" }).Count
if ($wrongAmount -ne 0) {
  throw "Expected every allocation to be 999999999000000000 units; $wrongAmount differ"
}
$total = [decimal]0
foreach ($allocation in $allocations) { $total += [decimal]$allocation.amount }
if ($total -ne [decimal]"9998999990001000000000") {
  throw "Unexpected allocation total: $total units"
}
if (-not ($cfg.genesis.PSObject.Properties.Name -contains "maxSupply")) {
  throw "genesis.maxSupply is missing"
}
if ($null -ne $cfg.genesis.maxSupply) {
  throw "Unexpected max supply: $($cfg.genesis.maxSupply)"
}
foreach ($file in @(
  "chain/deploy/windows/install-service.ps1",
  "chain/deploy/windows/watchdog.ps1",
  "chain/deploy/windows/watchdog.tests.ps1"
)) {
  foreach ($needle in @($expectedConfigSha256, $expectedGenesisHash)) {
    if (-not (Select-String -Path $file -Pattern $needle -SimpleMatch -Quiet)) {
      throw "$file does not pin $needle."
    }
  }
}

Write-Host "zip   $zipUrl"
Write-Host "raw   $rawUrl"
Write-Host "chain $($cfg.chainId), $count wallets, sha256 $zipHash, genesis $expectedGenesisHash"

  watchdog-tests:
    name: Watchdog and backup logic tests
    runs-on: windows-2022
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
node-version: "24"

      - name: Run watchdog tests
        shell: powershell
        run: powershell -NoProfile -ExecutionPolicy Bypass -File .\chain\deploy\windows\watchdog.tests.ps1

      - name: Run backup tests
        shell: powershell
        run: powershell -NoProfile -ExecutionPolicy Bypass -File .\chain\deploy\windows\backup.tests.ps1

  fee-burn-smoke:
    name: Installer fee-burn and backup smoke
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: windows-2022
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4

      - name: Run installer with -FeeBurnTask and -BackupTask
        shell: powershell
        env:
BRANCH: ${{ github.head_ref || github.ref_name }}
$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($env:BRANCH)) { throw "No branch in the event." }

$installDir = "C:\nightowl-ci\install"
$dataDir = "C:\nightowl-ci\data"
$backupDir = "C:\nightowl-ci\backups"
Remove-Item "C:\nightowl-ci" -Recurse -Force -ErrorAction SilentlyContinue

try {
  $installer = Join-Path (Get-Location) "chain\deploy\windows\install-service.ps1"
  $passphrase = "ci-backup-" + [guid]::NewGuid().ToString("N") + "-passphrase"
  $installArgs = "-NoProfile -ExecutionPolicy Bypass -File `"$installer`" -Branch `"$env:BRANCH`" -InstallDir `"$installDir`" -DataDir `"$dataDir`" -P2PPort 28100 -RpcPort 28545 -NoMine -FeeBurnTask -BackupTask -BackupDir `"$backupDir`" -BackupKeep 2 -BackupPassphraseStdin"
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
    throw "Installer failed with exit code $($proc.ExitCode): $($installErr.Result) $($installOut.Result)"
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
  if ($burnTrigger.CimClass.CimClassName -ne "MSFT_TaskMonthlyTrigger") {
    throw "The fee-burn trigger is not monthly: $($burnTrigger.CimClass.CimClassName)"
  }
  if ([int]$burnTrigger.MonthsOfYear -ne 0x0FFF) {
    throw "The fee-burn trigger does not cover all 12 months: $($burnTrigger.MonthsOfYear)"
  }
  if (@($burnTrigger.DaysOfMonth) -notcontains 1) {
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
  if ($backupTrigger.CimClass.CimClassName -ne "MSFT_TaskDailyTrigger") {
    throw "The backup trigger is not daily: $($backupTrigger.CimClass.CimClassName)"
  }
  if ([int]$backupTrigger.DaysInterval -ne 1) {
    throw "The backup trigger is not every day: $($backupTrigger.DaysInterval)"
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

  Start-ScheduledTask -TaskName "LoveriverEntangleBackup"
  $latestBackup = $null
  $backupLog = Join-Path $dataDir "logs\backup.log"
  for ($wait = 0; $wait -lt 300; $wait++) {
    $latestBackup = Get-ChildItem -Path $backupDir -Filter "nightowl-*.bak" -File -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
    if ($latestBackup -and (Test-Path $backupLog) -and ((Select-String -Path $backupLog -Pattern "OK backup run finished" -SimpleMatch -Quiet) -or (Select-String -Path $backupLog -Pattern "ERROR backup failed" -SimpleMatch -Quiet))) { break }
    Start-Sleep -Seconds 1
  }
  if (-not $latestBackup) { throw "The backup task did not write a backup file." }
  $backupLogText = Get-Content -Path $backupLog -Raw -Encoding UTF8
  $errLine = ($backupLogText -split "`r?`n" | Where-Object { $_ -match "ERROR" } | Select-Object -First 1)
  if ($backupLogText -notmatch "OK restore check: restore check passed:") {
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

$ErrorActionPreference = "Stop"
powershell -ExecutionPolicy Bypass -File .\chain\deploy\windows\install-service.ps1 -NoMine -OpenFirewall

      - name: Check the node and task
        shell: powershell
$ErrorActionPreference = "Stop"
$status = Invoke-RestMethod "http://127.0.0.1:8545/api/status" -TimeoutSec 5
if ($status.chainId -ne "loveriver-entangle-1") { throw "Unexpected chain id: $($status.chainId)" }
if ($status.genesisHash -ne "000002b0839f34a9bdbb522378d25bf7f257fd2b4d22a09d99e3f903880e4942") {
  throw "Unexpected genesis hash: $($status.genesisHash)"
}
if ($status.miner.running) { throw "Mining is on with -NoMine." }
$task = Get-ScheduledTask -TaskName "LoveriverEntangle" -ErrorAction Stop
if ($task.State -ne "Running") { throw "Task state is $($task.State), expected Running" }
$miner = Get-Content "C:\ProgramData\loveriver-entangle\miner.json" -Raw | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($miner.address)) { throw "The miner address is empty." }
Write-Host "chain $($status.chainId), height $($status.height), miner $($miner.address), task $($task.State)"

      - name: Show logs and clean up
        if: always()
        shell: powershell
$log = "C:\ProgramData\loveriver-entangle\logs\node.log"
if (Test-Path $log) {
  Write-Host "Last 60 node log lines:"
  Get-Content $log -Tail 60
}
Get-ScheduledTaskInfo -TaskName "LoveriverEntangle" -ErrorAction SilentlyContinue | Format-List
Stop-ScheduledTask -TaskName "LoveriverEntangle" -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "LoveriverEntangle" -Confirm:$false -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "NIGHTOWL peer 20100" -ErrorAction SilentlyContinue
Remove-Item "C:\loveriver-entangle" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "C:\ProgramData\loveriver-entangle" -Recurse -Force -ErrorAction SilentlyContinue

} catch {
  Write-Host "FATAL ERROR: $($_.Exception.Message)"
  throw
}
