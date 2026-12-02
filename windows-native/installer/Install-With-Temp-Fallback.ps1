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

    # Inno Setup 6.5+ uses GetTempPath2 where available and creates its own
    # secured IS-*.tmp child under the top-level per-user temp directory.
    # Do not point it at an app-owned GUID subdirectory: endpoint protection or
    # inherited ACLs may allow our probe but deny SetupLdr's secured child.
    # Prefer the Windows-standard LocalAppData\Temp root, then safe user roots.
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Temp'),
        $env:TEMP,
        $env:TMP,
        (Join-Path $env:USERPROFILE 'AppData\Local\Temp'),
        $env:USERPROFILE
    ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique

    $lastError = $null
    foreach ($candidate in $candidates) {
        $candidatePath = [System.IO.Path]::GetFullPath($candidate.Trim('"'))
        $probeDirectory = Join-Path $candidatePath ('.appointment-pms-probe-' + [Guid]::NewGuid().ToString('N'))
        $probe = Join-Path $probeDirectory '.write-test'
        try {
            if (-not (Test-Path -LiteralPath $candidatePath -PathType Container)) {
                New-Item -ItemType Directory -Path $candidatePath -Force | Out-Null
            }
            # Test the same operation SetupLdr needs: creating a child directory,
            # then writing a file inside it. A file-only probe is insufficient.
            New-Item -ItemType Directory -Path $probeDirectory -ErrorAction Stop | Out-Null
            [System.IO.File]::WriteAllText($probe, 'Appointment PMS installer temp check')
            Remove-Item -LiteralPath $probeDirectory -Recurse -Force
            $tempDirectory = $candidatePath
            break
        }
        catch {
            $lastError = $_
            if (Test-Path -LiteralPath $probeDirectory) {
                Remove-Item -LiteralPath $probeDirectory -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    if (-not $tempDirectory) {
        throw "No Windows temporary root allows SetupLdr-style child-directory creation. Check the Windows profile ACLs, Controlled Folder Access and endpoint security. Last error: $lastError"
    }

    # SetupLdr must create its own IS-*.tmp directly below this top-level root.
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
