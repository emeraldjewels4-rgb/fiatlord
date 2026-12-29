# NIGHTOWL (Loveriver Entangle) Windows scheduled encrypted backup.
#
# install-service.ps1 copies this file to the data folder and replaces the
# placeholders below. The scheduled task runs it as SYSTEM once a day.
#
# Each run creates one AES-256-GCM encrypted backup with chain\scripts\backup.mjs,
# restores it into a temporary folder as a check, then removes old backups.
#
# Passphrase handling: the passphrase is never written to a file and never put
# on a command line. It is stored only as a Windows DPAPI (LocalMachine) blob in
# the registry key HKLM\SOFTWARE\LoveriverEntangle, value BackupPassphrase, with
# access limited to SYSTEM and Administrators. At run time it is decrypted in
# memory and sent to Node.js over standard input.
param(
  [switch]$LibraryOnly,
  [switch]$SetPassphrase,
  [switch]$PassphraseStdin,
  [string]$Profile = "entangle"
)

$ErrorActionPreference = "Stop"
if ($Profile -ne "entangle") {
  throw "The Windows backup task supports only the Entangle profile (loveriver-entangle-1). Refusing profile '$Profile'."
}

$script:dataDir = "__DATA_DIR__"
$script:chainDir = "__CHAIN_DIR__"
$script:backupDir = "__BACKUP_DIR__"
$script:nodeExe = "__NODE_EXE__"
$script:backupKeep = __BACKUP_KEEP__
$script:backupScript = Join-Path (Join-Path $script:chainDir "scripts") "backup.mjs"
$script:logDir = Join-Path $script:dataDir "logs"
$script:backupLog = Join-Path $script:logDir "backup.log"
$script:backupLogMaxBytes = 1MB
$script:logBackups = 3
$script:secretRegistryPath = "SOFTWARE\LoveriverEntangle"
$script:secretValueName = "BackupPassphrase"
$script:secretEntropy = "NIGHTOWL-backup-secret-v1"

function Get-BackupNow {
  return (Get-Date)
}

function Invoke-BackupLogRotation {
  try {
    if ($script:backupLogMaxBytes -le 0 -or $script:logBackups -lt 1) { return $false }
    if (-not (Test-Path -LiteralPath $script:backupLog)) { return $false }
    $length = (Get-Item -LiteralPath $script:backupLog -ErrorAction Stop).Length
    if ($length -lt $script:backupLogMaxBytes) { return $false }
    $oldest = $script:backupLog + "." + $script:logBackups
    if (Test-Path -LiteralPath $oldest) {
      Remove-Item -LiteralPath $oldest -Force -ErrorAction Stop
    }
    for ($index = $script:logBackups - 1; $index -ge 1; $index--) {
      $from = $script:backupLog + "." + $index
      $to = $script:backupLog + "." + ($index + 1)
      if (Test-Path -LiteralPath $from) {
        Move-Item -LiteralPath $from -Destination $to -Force -ErrorAction Stop
      }
    }
    Move-Item -LiteralPath $script:backupLog -Destination ($script:backupLog + ".1") -Force -ErrorAction Stop
    return $true
  } catch {
    return $false
  }
}

function Write-BackupLog([string]$Text) {
  try {
    if (-not (Test-Path -LiteralPath $script:logDir)) {
      New-Item -ItemType Directory -Path $script:logDir -Force | Out-Null
    }
    Invoke-BackupLogRotation | Out-Null
    $line = "{0} {1}" -f (Get-BackupNow).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"), $Text
    Add-Content -LiteralPath $script:backupLog -Value $line -Encoding UTF8
  } catch {}
}

function Test-BackupPassphrase([string]$Passphrase) {
  if ([string]::IsNullOrEmpty($Passphrase)) { return $false }
  if ($Passphrase.Length -lt 12 -or $Passphrase.Length -gt 256) { return $false }
  if ($Passphrase -notmatch '^[\x20-\x7E]+$') { return $false }
  return $true
}

function Convert-SecureToPlain([securestring]$Secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringUni($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function ConvertTo-BackupArgument([string]$Value) {
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Read-BackupPassphraseFromStdin {
  if (-not [Console]::IsInputRedirected) {
    throw "-PassphraseStdin needs one line on redirected standard input; run without it for a masked prompt."
  }
  # Read the whole redirected stream (not just one line) so a trailing CR/LF
  # added by the caller's WriteLine cannot survive into the passphrase.
  # Use the raw standard-input stream (not [Console]::In, which can return
  # empty on redirected input under .NET Framework) decoded as UTF-8.
  $stdinStream = [Console]::OpenStandardInput()
  $stdinReader = New-Object System.IO.StreamReader($stdinStream, [System.Text.Encoding]::UTF8)
  try {
    $text = $stdinReader.ReadToEnd()
  } finally {
    $stdinReader.Close()
  }
  if ($null -eq $text) { return "" }
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return $text.TrimEnd([char[]]@("`r", "`n"))
}

function Read-BackupPassphraseInteractive {
  if ([Console]::IsInputRedirected) {
    throw "The backup passphrase needs an interactive console. Use -PassphraseStdin from a pipe for automation."
  }
  $firstSecure = Read-Host -AsSecureString "Backup passphrase (12 to 256 printable ASCII characters)"
  $first = Convert-SecureToPlain $firstSecure
  $secondSecure = Read-Host -AsSecureString "Repeat backup passphrase"
  $second = Convert-SecureToPlain $secondSecure
  if ($first -cne $second) {
    throw "The backup passphrases do not match."
  }
  return $first
}

function Initialize-BackupDpapi {
  if ($null -eq ("System.Security.Cryptography.ProtectedData" -as [type])) {
    try {
      Add-Type -AssemblyName System.Security -ErrorAction Stop
    } catch {
      try {
        Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop
      } catch {
        throw "Windows DPAPI is not available: $($_.Exception.Message)"
      }
    }
  }
}

function Set-BackupPassphrase {
  param([string]$Passphrase)
  if (-not (Test-BackupPassphrase $Passphrase)) {
    throw "The backup passphrase must be 12 to 256 printable ASCII characters on one line."
  }
  Initialize-BackupDpapi
  $entropy = [Text.Encoding]::UTF8.GetBytes($script:secretEntropy)
  $plain = [Text.Encoding]::UTF8.GetBytes($Passphrase)
  $protected = $null
  try {
    $protected = [System.Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
  } finally {
    [Array]::Clear($plain, 0, $plain.Length)
  }

  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
    [Microsoft.Win32.RegistryHive]::LocalMachine,
    [Microsoft.Win32.RegistryView]::Registry64
  )
  $created = $false
  try {
    $existing = $base.OpenSubKey($script:secretRegistryPath, $false)
    if ($null -eq $existing) {
      $created = $true
    } else {
      $existing.Close()
    }
    try {
      # Create the key and restrict its ACL before the secret value is written.
      $key = $base.CreateSubKey($script:secretRegistryPath)
      if ($null -eq $key) { throw "Could not create the backup secret registry key." }
      $key.Close()
      $rights = [System.Security.AccessControl.RegistryRights]::ReadKey -bor [System.Security.AccessControl.RegistryRights]::ChangePermissions
      $aclKey = $base.OpenSubKey(
        $script:secretRegistryPath,
        [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,
        $rights
      )
      if ($null -eq $aclKey) { throw "Could not open the backup secret registry key for permissions." }
      try {
        $acl = $aclKey.GetAccessControl()
        $acl.SetAccessRuleProtection($true, $false)
        $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit
        $prop = [System.Security.AccessControl.PropagationFlags]::None
        $allow = [System.Security.AccessControl.AccessControlType]::Allow
        $full = [System.Security.AccessControl.RegistryRights]::FullControl
        $systemSid = [System.Security.Principal.SecurityIdentifier]::new([System.Security.Principal.WellKnownSidType]::LocalSystemSid, $null)
        $adminSid = [System.Security.Principal.SecurityIdentifier]::new([System.Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid, $null)
        $systemIdentity = [System.Security.Principal.IdentityReference]$systemSid
        $adminIdentity = [System.Security.Principal.IdentityReference]$adminSid
        $acl.AddAccessRule(([System.Security.AccessControl.RegistryAccessRule]::new($systemIdentity, $full, $inherit, $prop, $allow)))
        $acl.AddAccessRule(([System.Security.AccessControl.RegistryAccessRule]::new($adminIdentity, $full, $inherit, $prop, $allow)))
        $aclKey.SetAccessControl($acl)
      } finally {
        $aclKey.Close()
      }
      $valueKey = $base.OpenSubKey($script:secretRegistryPath, $true)
      if ($null -eq $valueKey) { $valueKey = $base.CreateSubKey($script:secretRegistryPath) }
      if ($null -eq $valueKey) { throw "Could not open the backup secret registry key for writing." }
      try {
        $valueKey.SetValue($script:secretValueName, $protected, [Microsoft.Win32.RegistryValueKind]::Binary)
      } finally {
        $valueKey.Close()
      }
    } catch {
      if ($created) {
        try { $base.DeleteSubKeyTree($script:secretRegistryPath, $false) } catch {}
      }
      throw
    }
  } finally {
    $base.Close()
  }
}

function Get-BackupPassphrase {
  Initialize-BackupDpapi
  $blob = $null
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
    [Microsoft.Win32.RegistryHive]::LocalMachine,
    [Microsoft.Win32.RegistryView]::Registry64
  )
  try {
    $key = $base.OpenSubKey($script:secretRegistryPath, $false)
    if ($null -ne $key) {
      try {
        $blob = $key.GetValue($script:secretValueName, $null)
      } finally {
        $key.Close()
      }
    }
  } finally {
    $base.Close()
  }
  if ($null -eq $blob -or -not ($blob -is [byte[]]) -or $blob.Length -eq 0) {
    throw "The backup passphrase is not configured. Run install-service.ps1 -BackupTask or backup.ps1 -SetPassphrase."
  }
  $entropy = [Text.Encoding]::UTF8.GetBytes($script:secretEntropy)
  try {
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect([byte[]]$blob, $entropy, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
    try {
      $text = [Text.Encoding]::UTF8.GetString($plain)
    } finally {
      [Array]::Clear($plain, 0, $plain.Length)
    }
  } catch {
    throw "Could not decrypt the stored backup passphrase with Windows DPAPI: $($_.Exception.Message)"
  }
  if (-not (Test-BackupPassphrase $text)) {
    throw "The stored backup passphrase is invalid."
  }
  return $text
}

# Run backup.mjs with the passphrase on standard input. The passphrase is not
# part of $Arguments, a file, or an environment variable.
function Invoke-BackupNode {
  param(
    [string[]]$Arguments,
    [string]$Passphrase
  )
  if (-not (Test-Path -LiteralPath $script:nodeExe)) {
    throw "Node.js executable not found: $($script:nodeExe)"
  }
  $argLine = ($Arguments | ForEach-Object { ConvertTo-BackupArgument $_ }) -join " "
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $script:nodeExe
  $info.Arguments = $argLine
  $info.WorkingDirectory = $script:chainDir
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $info
  if (-not $process.Start()) {
    throw "Could not start Node.js for the backup."
  }
  try {
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    try {
      # Write the passphrase bytes directly to the underlying stream so no
      # UTF-8 BOM is emitted (the .NET Process StreamWriter adds a BOM on
      # .NET Framework, which would corrupt the passphrase).
      $stdinBytes = [Text.Encoding]::UTF8.GetBytes($Passphrase)
      $stdinStream = $process.StandardInput.BaseStream
      $stdinStream.Write($stdinBytes, 0, $stdinBytes.Length)
      $stdinStream.Flush()
      $stdinStream.Close()
    } catch {
      throw "Could not send the backup passphrase to Node.js: $($_.Exception.Message)"
    }
    $process.WaitForExit()
    return @{
      ExitCode = $process.ExitCode
      StdOut = [string]$outTask.Result
      StdErr = [string]$errTask.Result
    }
  } finally {
    $process.Dispose()
  }
}

function Remove-OldBackups {
  param(
    [string]$Directory,
    [int]$Keep
  )
  $removed = @()
  if ($Keep -lt 1) { $Keep = 1 }
  if (-not (Test-Path -LiteralPath $Directory)) { return $removed }
  $old = @(Get-ChildItem -LiteralPath $Directory -Filter "nightowl-*.bak" -File -ErrorAction SilentlyContinue |
    Sort-Object @{ Expression = "LastWriteTimeUtc"; Descending = $true }, @{ Expression = "Name"; Descending = $true } |
    Select-Object -Skip $Keep)
  foreach ($item in $old) {
    try {
      Remove-Item -LiteralPath $item.FullName -Force -ErrorAction Stop
      $removed += $item.Name
    } catch {
      Write-BackupLog "WARN could not remove old backup $($item.Name): $($_.Exception.Message)"
    }
  }
  return $removed
}

function Invoke-BackupRun {
  try {
    if (-not (Test-Path -LiteralPath $script:backupScript)) {
      throw "Backup script not found: $($script:backupScript)"
    }
    if ($script:backupKeep -lt 1) { throw "BackupKeep must be at least 1." }
    $passphrase = Get-BackupPassphrase
    if (-not (Test-BackupPassphrase $passphrase)) {
      throw "The backup passphrase must be 12 to 256 printable ASCII characters."
    }
    if (-not (Test-Path -LiteralPath $script:backupDir)) {
      New-Item -ItemType Directory -Path $script:backupDir -Force | Out-Null
    }
    $stamp = (Get-BackupNow).ToUniversalTime().ToString("yyyyMMdd-HHmmss")
    $outPath = Join-Path $script:backupDir ("nightowl-" + $stamp + ".bak")
    $suffix = 1
    while (Test-Path -LiteralPath $outPath) {
      $outPath = Join-Path $script:backupDir ("nightowl-" + $stamp + "-" + $suffix + ".bak")
      $suffix++
    }

    $create = Invoke-BackupNode -Arguments @(
      $script:backupScript, "create",
      "--source", $script:dataDir,
      "--out", $outPath,
      "--passphrase-stdin"
    ) -Passphrase $passphrase
    if ($create.ExitCode -ne 0) {
      throw "backup create failed: $($create.StdErr.Trim()) $($create.StdOut.Trim())"
    }
    $check = Invoke-BackupNode -Arguments @(
      $script:backupScript, "check",
      "--in", $outPath,
      "--source", $script:dataDir,
      "--require", "miner.json",
      "--require", "data",
      "--match", "miner.json",
      "--match", "fee-wallets",
      "--passphrase-stdin"
    ) -Passphrase $passphrase
    if ($check.ExitCode -ne 0) {
      try { Remove-Item -LiteralPath $outPath -Force -ErrorAction SilentlyContinue } catch {}
      throw "restore check failed: $($check.StdErr.Trim()) $($check.StdOut.Trim())"
    }
    Write-BackupLog "OK backup written: $outPath"
    Write-BackupLog "OK restore check: $($check.StdOut.Trim())"

    $removed = @(Remove-OldBackups -Directory $script:backupDir -Keep $script:backupKeep)
    if ($removed.Count -gt 0) {
      Write-BackupLog ("OK removed {0} old backup(s): {1}" -f $removed.Count, ($removed -join ", "))
    }
    Write-BackupLog "OK backup run finished"
    return 0
  } catch {
    Write-BackupLog "ERROR backup failed: $($_.Exception.Message)"
    return 1
  }
}

if (-not $LibraryOnly) {
  if ($SetPassphrase) {
    try {
      if ($PassphraseStdin) {
        $newPassphrase = Read-BackupPassphraseFromStdin
      } else {
        $newPassphrase = Read-BackupPassphraseInteractive
      }
      Set-BackupPassphrase $newPassphrase
      Write-Host "Backup passphrase stored with Windows DPAPI."
      exit 0
    } catch {
      Write-Host "ERROR: $($_.Exception.Message)"
      exit 1
    }
  }
  exit (Invoke-BackupRun)
}
