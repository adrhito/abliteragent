<#
.SYNOPSIS
  Runs the remote worker with the stored token, restarting it after crashes.
.DESCRIPTION
  - Loads WORKER_TOKEN from DataRoot\secrets\worker.token (never printed or logged).
  - Binds to the Tailscale IPv4 address (or -BindIp). Refuses 0.0.0.0 and
    waits up to WaitForTailscaleSeconds for Tailscale to come up at logon.
  - Restart backoff: 2 s doubling to MaxBackoffSeconds; resets after 2 minutes of uptime.
    A clean exit (code 0) stops the loop.
  - Single instance (lock file in the log directory).
  - Logs: DataRoot\logs\worker-supervisor.log, worker.out.log, worker.err.log
    (rotated at 5 MB, keep 5). The worker's own JSONL operation log goes in the same folder.
  - -DryRun prints the plan and changes nothing.
#>
param(
    [string]$WorkerDir = (Join-Path $env:USERPROFILE 'worker'),
    [string]$DataRoot = (Join-Path $env:USERPROFILE 'worker-data'),
    [string]$BindIp = '',
    [int]$Port = 8787,
    [int]$MaxBackoffSeconds = 60,
    [int]$WaitForTailscaleSeconds = 180,
    [string]$Disable = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$logDir = Join-Path $DataRoot 'logs'
$tokenPath = Join-Path $DataRoot 'secrets\worker.token'
$lockPath = Join-Path $logDir 'worker.lock'
$supLog = Join-Path $logDir 'worker-supervisor.log'
$outLog = Join-Path $logDir 'worker.out.log'
$errLog = Join-Path $logDir 'worker.err.log'
$maxLogBytes = 5MB
$keepLogs = 5

function Write-Log([string]$Message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Write-Host $line
    if (-not $DryRun) { Add-Content -LiteralPath $supLog -Value $line }
}

function Invoke-LogRotation([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    if ((Get-Item -LiteralPath $Path).Length -lt $maxLogBytes) { return }
    for ($i = $keepLogs - 1; $i -ge 1; $i--) {
        $from = "$Path.$i"
        if (Test-Path -LiteralPath $from) { Move-Item -LiteralPath $from -Destination "$Path.$($i + 1)" -Force }
    }
    Move-Item -LiteralPath $Path -Destination "$Path.1" -Force
}

function Get-TailscaleIp {
    $exe = Get-Command tailscale.exe -ErrorAction SilentlyContinue
    if (-not $exe) {
        $fallback = Join-Path ${env:ProgramFiles} 'Tailscale\tailscale.exe'
        if (Test-Path -LiteralPath $fallback) { $exe = $fallback } else { return $null }
    }
    $path = if ($exe -is [string]) { $exe } else { $exe.Source }
    try {
        $ip = (& $path ip -4 2>$null | Select-Object -First 1)
        if ($ip -match '^\d{1,3}(\.\d{1,3}){3}$') { return $ip }
    } catch { }
    return $null
}

function Resolve-BindIp {
    if ($BindIp) { return $BindIp }
    $deadline = (Get-Date).AddSeconds($WaitForTailscaleSeconds)
    do {
        $ip = Get-TailscaleIp
        if ($ip) { return $ip }
        if ($DryRun) { return $null }
        Start-Sleep -Seconds 5
    } while ((Get-Date) -lt $deadline)
    return $null
}

$resolved = Resolve-BindIp

if ($DryRun) {
    Write-Host 'DRY RUN: nothing will be started or written.'
    Write-Host "Worker dir  : $WorkerDir (server.js present: $(Test-Path -LiteralPath (Join-Path $WorkerDir 'server.js')))"
    Write-Host "Token file  : $tokenPath (exists: $(Test-Path -LiteralPath $tokenPath)); value never shown"
    Write-Host "Bind        : $(if ($resolved) { $resolved } else { '(no Tailscale IP yet; would wait up to ' + $WaitForTailscaleSeconds + ' s)' }) port $Port"
    Write-Host "Logs        : $logDir"
    Write-Host "Restart     : backoff 2 s .. $MaxBackoffSeconds s"
    Write-Host "Command     : node server.js   (WORKER_* environment set for the child only)"
    return
}

if (-not $resolved) { throw "No Tailscale IPv4 address after $WaitForTailscaleSeconds s. Is Tailscale connected? Not starting." }
if ($resolved -eq '0.0.0.0' -or $resolved -eq '::') { throw 'Refusing to bind to all interfaces.' }
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { throw 'Node.js 24 or newer is required.' }
if (-not (Test-Path -LiteralPath (Join-Path $WorkerDir 'server.js'))) { throw "server.js not found in $WorkerDir." }
if (-not (Test-Path -LiteralPath $tokenPath)) { throw 'Token file missing. Run install-worker.ps1 first.' }
$token = ([IO.File]::ReadAllText($tokenPath)).Trim()
if ($token.Length -lt 32) { throw 'Token file holds fewer than 32 characters. Run install-worker.ps1 -RotateToken.' }

New-Item -ItemType Directory -Path $logDir -Force | Out-Null
foreach ($sub in 'files', 'browser-profile') { New-Item -ItemType Directory -Path (Join-Path $DataRoot $sub) -Force | Out-Null }

# Single instance
$lockStream = $null
try {
    $lockStream = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch {
    Write-Host 'Another start-worker instance holds the lock. Exiting.'
    exit 2
}

# Environment for the child process (inherited from this process only).
$env:WORKER_TOKEN = $token
$env:WORKER_BIND = $resolved
$env:WORKER_PORT = "$Port"
$env:WORKER_ROOT = (Join-Path $DataRoot 'files')
$env:WORKER_LOG_DIR = $logDir
$env:WORKER_BROWSER_PROFILE = (Join-Path $DataRoot 'browser-profile')
if ($Disable) { $env:WORKER_DISABLE = $Disable }
$token = $null

$proc = $null
try {
    Write-Log "start-worker started (PID $PID); binding ${resolved}:$Port"
    $backoff = 2
    while ($true) {
        Invoke-LogRotation $outLog; Invoke-LogRotation $errLog; Invoke-LogRotation $supLog
        $startedAt = Get-Date
        $proc = Start-Process -FilePath 'node.exe' -ArgumentList 'server.js' -WorkingDirectory $WorkerDir `
            -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
        Write-Log "Worker started (PID $($proc.Id))"
        $proc.WaitForExit()
        $code = $proc.ExitCode
        $uptime = ((Get-Date) - $startedAt).TotalSeconds
        $proc = $null
        if ($code -eq 0) { Write-Log 'Worker exited cleanly (code 0). Stopping.'; break }
        Write-Log ("Worker crashed (exit code $code) after {0:N0}s" -f $uptime)
        if ($uptime -ge 120) { $backoff = 2 }
        Write-Log "Restarting in $backoff s"
        Start-Sleep -Seconds $backoff
        $backoff = [Math]::Min($backoff * 2, $MaxBackoffSeconds)
    }
} finally {
    if ($proc -and -not $proc.HasExited) { & taskkill.exe /PID $proc.Id /T /F | Out-Null }
    Remove-Item Env:WORKER_TOKEN -ErrorAction SilentlyContinue
    Write-Log 'start-worker exiting'
    if ($lockStream) { $lockStream.Dispose(); Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue }
}
