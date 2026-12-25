<#
.SYNOPSIS
  One-time setup of the remote worker INSIDE the disposable VM.
.DESCRIPTION
  Run this inside the VM, as the ordinary VM user (no elevation needed).
  - Checks that Node 24 or newer is installed (installs nothing).
  - Creates the worker data directories under DataRoot.
  - Generates WORKER_TOKEN in the VM (64 hex chars from the OS random generator)
    and stores it in DataRoot\secrets\worker.token, readable only by this user.
    The token is never printed. An existing token is kept unless -RotateToken.
  - Writes DataRoot\start-worker.cmd, a launcher for start-worker.ps1.
  Use -WhatIf to preview every change; nothing is written in that mode.
.PARAMETER WorkerDir
  Folder holding the copied worker\ files (must contain server.js).
.PARAMETER DataRoot
  Where files, logs, browser profile and the token live.
.PARAMETER CopyTokenToClipboard
  Copies the token to the VM clipboard so it can be pasted into the main PC's
  private config by hand. Clear the clipboard afterwards.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$WorkerDir = (Join-Path $env:USERPROFILE 'worker'),
    [string]$DataRoot = (Join-Path $env:USERPROFILE 'worker-data'),
    [int]$Port = 8787,
    [switch]$RotateToken,
    [switch]$CopyTokenToClipboard
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$tokenDir = Join-Path $DataRoot 'secrets'
$tokenPath = Join-Path $tokenDir 'worker.token'
$dirs = @(
    $DataRoot,
    (Join-Path $DataRoot 'files'),
    (Join-Path $DataRoot 'logs'),
    (Join-Path $DataRoot 'browser-profile'),
    $tokenDir
)

function Get-NodeMajor {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    $v = (& node.exe --version) -replace '^v', ''
    return [int]($v.Split('.')[0])
}

Write-Host "Worker folder : $WorkerDir"
Write-Host "Data root     : $DataRoot"
Write-Host "Token file    : $tokenPath (never printed)"

# 1. Node check (informational under -WhatIf; fatal otherwise)
$major = Get-NodeMajor
if ($null -eq $major) {
    $msg = 'node.exe not found. Install Node 24 LTS inside the VM first (see docs\REMOTE_WORKER.md).'
    if ($WhatIfPreference) { Write-Warning $msg } else { throw $msg }
} elseif ($major -lt 24) {
    $msg = "Node $major found; Node 24 or newer is required."
    if ($WhatIfPreference) { Write-Warning $msg } else { throw $msg }
} else {
    Write-Host "Node major version $major OK."
}

if (-not (Test-Path -LiteralPath (Join-Path $WorkerDir 'server.js'))) {
    $msg = "server.js not found in $WorkerDir. Copy the worker folder there first."
    if ($WhatIfPreference) { Write-Warning $msg } else { throw $msg }
}

# 2. Directories
foreach ($d in $dirs) {
    if (-not (Test-Path -LiteralPath $d)) {
        if ($PSCmdlet.ShouldProcess($d, 'Create directory')) {
            New-Item -ItemType Directory -Path $d -Force | Out-Null
        }
    }
}

# 3. Token (generated here, never echoed)
$haveToken = Test-Path -LiteralPath $tokenPath
if ($haveToken -and -not $RotateToken) {
    Write-Host 'Token file already exists; keeping it (use -RotateToken to replace).'
} else {
    if ($PSCmdlet.ShouldProcess($tokenPath, $(if ($haveToken) { 'Replace token with a newly generated one' } else { 'Generate token and write it' }))) {
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        $rng.GetBytes($bytes); $rng.Dispose()
        $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
        [IO.File]::WriteAllText($tokenPath, $token, (New-Object Text.UTF8Encoding($false)))

        # User-only ACL: drop inheritance, grant only the current user (by SID).
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        & icacls.exe $tokenPath /inheritance:r /grant:r "*${sid}:(R,W)" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "icacls failed on token file (exit $LASTEXITCODE)." }
        & icacls.exe $tokenDir /inheritance:r /grant:r "*${sid}:(OI)(CI)F" | Out-Null

        if ($CopyTokenToClipboard) {
            Set-Clipboard -Value $token
            Write-Host 'Token copied to the VM clipboard. Paste it only into the main PC private config, then run: Set-Clipboard -Value $null'
        }
        $token = $null
        Write-Host 'Token written (user-only ACL). Rotate the main PC setting to match.'
    }
}

# 4. Launcher
$startPs1 = Join-Path $here 'start-worker.ps1'
$launcher = Join-Path $DataRoot 'start-worker.cmd'
$launcherText = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$startPs1`" -WorkerDir `"$WorkerDir`" -DataRoot `"$DataRoot`" -Port $Port`r`n"
if ($PSCmdlet.ShouldProcess($launcher, 'Write launcher script')) {
    [IO.File]::WriteAllText($launcher, $launcherText, [Text.Encoding]::ASCII)
}

Write-Host ''
Write-Host 'Next: confirm Tailscale is up in the VM (tailscale ip -4), then'
Write-Host "  .\start-worker.ps1 -DryRun     (preview)"
Write-Host "  .\register-worker-task.ps1 -WhatIf"
