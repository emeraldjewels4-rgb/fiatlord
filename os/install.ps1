# Install ByteOS for the current user on Windows PowerShell 5.1 or PowerShell 7.
#
# Examples:
#   .\os\install.ps1
#   .\os\install.ps1 -Prefix C:\ByteOS -BinDir C:\ByteOS\bin -NoPathUpdate
#   pwsh ./os/install.ps1 -NoPathUpdate
[CmdletBinding()]
param(
    [string]$Prefix,
    [string]$BinDir,
    [string]$Python,
    [switch]$NoPathUpdate
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$installer = Join-Path $here 'install.py'
if (-not (Test-Path -LiteralPath $installer)) {
    throw "Missing installer script: $installer"
}

function Resolve-PythonCommand {
    param([string]$Name)
    $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { return $null }
    $source = $command.Path
    if ([string]::IsNullOrWhiteSpace($source)) { $source = $command.Source }
    if ([string]::IsNullOrWhiteSpace($source)) { return $null }
    $output = & $source -c "import sys; print(sys.executable)" 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    $first = @($output) | Select-Object -First 1
    if ([string]::IsNullOrWhiteSpace($first)) { return $null }
    return ([string]$first).Trim()
}

function Find-Python {
    param([string]$Requested)
    if (-not [string]::IsNullOrWhiteSpace($Requested)) {
        $resolved = Resolve-PythonCommand $Requested
        if (-not $resolved) { throw "Python not found: $Requested" }
        return $resolved
    }

    $py = Get-Command 'py' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($py) {
        $source = $py.Path
        if ([string]::IsNullOrWhiteSpace($source)) { $source = $py.Source }
        if (-not [string]::IsNullOrWhiteSpace($source)) {
            $output = & $source -3 -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0) {
                $first = @($output) | Select-Object -First 1
                if (-not [string]::IsNullOrWhiteSpace($first)) {
                    return ([string]$first).Trim()
                }
            }
        }
    }

    foreach ($name in @('python3', 'python')) {
        $resolved = Resolve-PythonCommand $name
        if ($resolved) { return $resolved }
    }

    throw "Python 3.10 or newer was not found. Install Python from https://www.python.org/downloads/ or pass -Python <path>."
}

$pythonExe = Find-Python $Python
$arguments = @($installer)
if (-not [string]::IsNullOrWhiteSpace($Prefix)) {
    $arguments += @('--prefix', $Prefix)
}
if (-not [string]::IsNullOrWhiteSpace($BinDir)) {
    $arguments += @('--bin-dir', $BinDir)
}
if (-not [string]::IsNullOrWhiteSpace($Python)) {
    $arguments += @('--python', $pythonExe)
}
if ($NoPathUpdate) {
    $arguments += '--no-path'
}

& $pythonExe @arguments
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
