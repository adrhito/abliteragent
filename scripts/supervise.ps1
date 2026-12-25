<#
.SYNOPSIS
  Supervises the local agent: ensures Ollama is up, runs the server, restarts it on crash.
.DESCRIPTION
  - Single instance (lock file logs\supervise.pid.log).
  - Restart backoff: 2s doubling, capped at 60s; resets after the server stays up 2 minutes.
  - Crash-loop limit: MaxCrashes within WindowMinutes -> stop and write logs\ALERT.log.
  - Logs under logs\ (git-ignored via *.log) rotate at 5 MB, keeping 5 files.
  - Ctrl+C / exit stops only processes this script started (tracked by PID).
  - -DryRun prints the plan and touches nothing.
#>
param(
    [int]$MaxCrashes = 5,
    [int]$WindowMinutes = 10,
    [int]$MaxBackoffSeconds = 60,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$logDir = Join-Path $projectRoot 'logs'
$lockPath = Join-Path $logDir 'supervise.pid.log'
$alertPath = Join-Path $logDir 'ALERT.log'
$superviseLog = Join-Path $logDir 'supervisor.log'
$serverOut = Join-Path $logDir 'server.out.log'
$serverErr = Join-Path $logDir 'server.err.log'
$maxLogBytes = 5MB
$keepLogs = 5

function Write-Log([string]$Message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Write-Host $line
    if (-not $DryRun) { Add-Content -LiteralPath $superviseLog -Value $line }
}

function Invoke-LogRotation([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    if ((Get-Item -LiteralPath $Path).Length -lt $maxLogBytes) { return }
    for ($i = $keepLogs - 1; $i -ge 1; $i--) {
        $from = "$Path.$i"
        if (Test-Path -LiteralPath $from) { Move-Item -LiteralPath $from -Destination "$Path.$($i + 1)" -Force }
    }
    Move-Item -LiteralPath $Path -Destination "$Path.1" -Force
    $overflow = "$Path.$($keepLogs + 1)"
    if (Test-Path -LiteralPath $overflow) { Remove-Item -LiteralPath $overflow -Force }
}

function Test-LocalOllama {
    try { return [bool](Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/version' -TimeoutSec 2).version }
    catch { return $false }
}

if ($DryRun) {
    Write-Host 'DRY RUN: nothing will be started or written.'
    Write-Host "Project root : $projectRoot"
    Write-Host "Logs         : $logDir (rotate at 5 MB, keep $keepLogs)"
    Write-Host "Lock file    : $lockPath"
    Write-Host "Ollama       : $(if (Test-LocalOllama) { 'already running; would leave it alone' } else { 'not running; would start via scripts\start-local.ps1 -ModelOnly' })"
    Write-Host "Server       : node --env-file-if-exists=.env src/server.js"
    Write-Host "Restart      : backoff 2s..$MaxBackoffSeconds s; stop after $MaxCrashes crashes in $WindowMinutes min (alert: $alertPath)"
    return
}

New-Item -ItemType Directory -Path $logDir -Force | Out-Null

# Single instance: hold an exclusive handle on the lock file for our lifetime.
$lockStream = $null
try {
    $lockStream = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch {
    Write-Host 'Another supervisor already holds the lock (logs\supervise.pid.log). Exiting.'
    exit 2
}
$lockStream.SetLength(0)
$pidBytes = [Text.Encoding]::ASCII.GetBytes("$PID")
$lockStream.Write($pidBytes, 0, $pidBytes.Length); $lockStream.Flush()

$ollamaPid = $null
$serverProc = $null
$crashTimes = New-Object System.Collections.Generic.List[datetime]

function Stop-Tracked([int]$ProcessId, [string]$Name) {
    if (-not $ProcessId) { return }
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($p) {
        Write-Log "Stopping $Name (PID $ProcessId)"
        & taskkill.exe /PID $ProcessId /T /F | Out-Null
    }
}

try {
    Write-Log "Supervisor started (PID $PID)"
    if (Test-LocalOllama) {
        Write-Log 'Ollama already running; will not stop it on exit.'
    } else {
        & (Join-Path $PSScriptRoot 'start-local.ps1') -ModelOnly | Out-Null
        $conn = Get-NetTCPConnection -LocalPort 11434 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($conn) { $ollamaPid = $conn.OwningProcess; Write-Log "Started Ollama (PID $ollamaPid)" }
    }
    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { throw 'Node.js 24 or newer is required.' }
    if (-not (Test-Path -LiteralPath (Join-Path $projectRoot '.env'))) { throw 'Local .env is missing. Run npm.cmd run setup.' }

    $backoff = 2
    while ($true) {
        Invoke-LogRotation $serverOut
        Invoke-LogRotation $serverErr
        Invoke-LogRotation $superviseLog
        $startedAt = Get-Date
        $serverProc = Start-Process -FilePath 'node.exe' -ArgumentList '--env-file-if-exists=.env', 'src/server.js' `
            -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr
        Write-Log "Server started (PID $($serverProc.Id))"
        $serverProc.WaitForExit()   # a Ctrl+C here unwinds into finally
        $code = $serverProc.ExitCode
        $uptime = ((Get-Date) - $startedAt).TotalSeconds
        $serverProc = $null
        if ($code -eq 0) { Write-Log 'Server exited cleanly (code 0). Supervisor stopping.'; break }

        $now = Get-Date
        $crashTimes.Add($now)
        $cutoff = $now.AddMinutes(-$WindowMinutes)
        while ($crashTimes.Count -gt 0 -and $crashTimes[0] -lt $cutoff) { $crashTimes.RemoveAt(0) }
        Write-Log ("Server crashed (exit code $code) after {0:N0}s; {1} crash(es) in window" -f $uptime, $crashTimes.Count)
        if ($crashTimes.Count -ge $MaxCrashes) {
            $msg = "{0} Crash loop: {1} crashes within {2} minutes. Supervisor stopped. See server.err.log." -f (Get-Date -Format 'o'), $crashTimes.Count, $WindowMinutes
            Add-Content -LiteralPath $alertPath -Value $msg
            Write-Log $msg
            exit 1
        }
        if ($uptime -ge 120) { $backoff = 2 }
        Write-Log "Restarting in $backoff s"
        Start-Sleep -Seconds $backoff
        $backoff = [Math]::Min($backoff * 2, $MaxBackoffSeconds)
    }
} finally {
    if ($serverProc -and -not $serverProc.HasExited) { Stop-Tracked $serverProc.Id 'server' }
    if ($ollamaPid) { Stop-Tracked $ollamaPid 'Ollama (started by supervisor)' }
    Write-Log 'Supervisor exiting'
    if ($lockStream) { $lockStream.Dispose(); Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue }
}
