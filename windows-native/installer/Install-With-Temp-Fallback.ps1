[CmdletBinding()]
param(
    [switch]$Silent,
    [string]$InstallDir
)

$ErrorActionPreference = 'Stop'

$exitCode = 1
$tempDirectory = $null
$transcriptStarted = $false
$diagnosticLog = $null
$setupLog = $null

try {
    if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA) -or [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        throw 'The Windows user profile is unavailable. Sign in with a normal Windows user account and retry.'
    }

    $logDirectory = Join-Path $env:LOCALAPPDATA 'Connacri\Appointment\Logs'
    New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null

    $logStamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    $diagnosticLog = Join-Path $logDirectory "installer-$logStamp-transcript.log"
    $setupLog = Join-Path $logDirectory "installer-$logStamp-setup.log"

    try {
        Start-Transcript -LiteralPath $diagnosticLog -Force | Out-Null
        $transcriptStarted = $true
    }
    catch {
        Write-Warning "PowerShell transcript could not be started: $($_.Exception.Message)"
    }

    Write-Host 'Appointment PMS installer diagnostics'
    Write-Host "Diagnostic directory: $logDirectory"

    $sourceDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
    $installer = Get-ChildItem -LiteralPath $sourceDirectory -Filter 'Appointment-PMS-Setup-v*.exe' -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1

    if (-not $installer) {
        throw 'Appointment-PMS-Setup-v*.exe was not found. Extract the complete Windows Native ZIP and retry.'
    }

    # Inno SetupLdr creates its IS-*.tmp directory before the installer UI starts.
    # Probe candidate locations first; never assume the configured Windows TEMP is writable.
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Connacri\Appointment\InstallerTemp'),
        (Join-Path $env:USERPROFILE 'Appointment-PMS-InstallerTemp'),
        (Join-Path $env:LOCALAPPDATA 'Temp\Appointment-PMS-InstallerTemp')
    ) | Select-Object -Unique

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

    $arguments = @('/LOG="' + $setupLog + '"')
    if ($Silent) {
        $arguments += @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-')
    }
    if (-not [string]::IsNullOrWhiteSpace($InstallDir)) {
        $resolvedInstallDir = [System.IO.Path]::GetFullPath($InstallDir)
        $arguments += '/DIR="' + $resolvedInstallDir + '"'
    }

    $process = Start-Process -FilePath $installer.FullName -ArgumentList ($arguments -join ' ') -PassThru -Wait
    if ($process.ExitCode -ne 0) {
        throw "Inno Setup exited with code $($process.ExitCode)."
    }

    $exitCode = 0
    Write-Host 'Appointment PMS setup completed successfully.'
}
catch {
    Write-Host "INSTALLATION FAILED: $($_.Exception.Message)"
    if ($_.ScriptStackTrace) {
        Write-Host $_.ScriptStackTrace
    }
    $exitCode = 1
}
finally {
    if ($transcriptStarted) {
        try {
            Stop-Transcript | Out-Null
        }
        catch {
            Write-Warning "Could not close the diagnostic transcript: $($_.Exception.Message)"
        }
    }

    if ($exitCode -eq 0 -and $tempDirectory -and (Test-Path -LiteralPath $tempDirectory)) {
        Remove-Item -LiteralPath $tempDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($diagnosticLog) {
    Write-Host "PowerShell diagnostics: $diagnosticLog"
}
if ($setupLog -and (Test-Path -LiteralPath $setupLog)) {
    Write-Host "Inno Setup diagnostics: $setupLog"
}
if ($exitCode -ne 0) {
    Write-Host 'The installer temporary directory was retained for diagnosis when it could be created.'
    Write-Host 'If the installer is blocked by Windows security policy, use Install-Portable.ps1 from this extracted ZIP.'
}

exit $exitCode
