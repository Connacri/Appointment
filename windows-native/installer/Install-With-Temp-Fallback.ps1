$ErrorActionPreference = 'Stop'

$sourceDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$installer = Get-ChildItem -LiteralPath $sourceDirectory -Filter 'Appointment-PMS-Setup-v*.exe' -File |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1

if (-not $installer) {
    throw 'Appointment-PMS-Setup-v*.exe was not found. Extract the complete Windows Native ZIP and retry.'
}
if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA) -or [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    throw 'The Windows user profile is unavailable. Sign in with a normal Windows user account and retry.'
}

# Inno SetupLdr creates its IS-*.tmp directory before the installer UI starts.
# Probe candidate locations first; never assume the configured Windows TEMP is writable.
$candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Connacri\Appointment\InstallerTemp'),
    (Join-Path $env:USERPROFILE 'Appointment-PMS-InstallerTemp'),
    (Join-Path $env:LOCALAPPDATA 'Temp\Appointment-PMS-InstallerTemp')
) | Select-Object -Unique

$tempDirectory = $null
$lastError = $null
foreach ($candidate in $candidates) {
    $candidatePath = Join-Path $candidate ([Guid]::NewGuid().ToString('N'))
    $probe = Join-Path $candidatePath '.write-test'
    try {
        New-Item -ItemType Directory -Path $candidatePath -Force | Out-Null
        [System.IO.File]::WriteAllText($probe, 'Appointment PMS installer temp check')
        Remove-Item -LiteralPath $probe -Force
        $tempDirectory = $candidatePath
        break
    }
    catch {
        $lastError = $_
        if (Test-Path -LiteralPath $candidatePath) {
            Remove-Item -LiteralPath $candidatePath -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

if (-not $tempDirectory) {
    throw "No writable per-user temporary directory could be created. Check Windows profile ACLs, Controlled Folder Access and endpoint security. Last error: $lastError"
}

# SetupLdr inherits these process-scoped variables and creates IS-*.tmp below this path.
[Environment]::SetEnvironmentVariable('TMP', $tempDirectory, 'Process')
[Environment]::SetEnvironmentVariable('TEMP', $tempDirectory, 'Process')

Write-Host "Using verified writable installer temp directory: $tempDirectory"
Write-Host "Starting $($installer.Name)..."

$logPath = Join-Path $tempDirectory 'Appointment-Setup.log'
$process = Start-Process -FilePath $installer.FullName -ArgumentList ('/LOG="' + $logPath + '"') -PassThru -Wait

if ($process.ExitCode -ne 0) {
    Write-Warning "Setup exited with code $($process.ExitCode)."
    Write-Warning "Installer log (if Setup started): $logPath"
    Write-Warning 'If every user-writable directory is blocked, run Install-Portable.ps1 from this ZIP or ask the administrator to repair the Windows profile TEMP ACL/security policy.'
    exit $process.ExitCode
}

Write-Host 'Appointment PMS setup completed.'
if (Test-Path -LiteralPath $tempDirectory) {
    Remove-Item -LiteralPath $tempDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
