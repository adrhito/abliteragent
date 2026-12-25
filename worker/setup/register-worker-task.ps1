<#
.SYNOPSIS
  Registers a per-user logon task that starts the worker inside the VM.
.DESCRIPTION
  Run inside the VM as the VM user. The task runs as that user, only while
  logged on (interactive session, so desktop control and the visible browser
  work), with no stored password and no elevation. Only the task named below is
  touched. Use -WhatIf to preview, -Remove to delete the task.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'RemoteWorker',
    [string]$WorkerDir = (Join-Path $env:USERPROFILE 'worker'),
    [string]$DataRoot = (Join-Path $env:USERPROFILE 'worker-data'),
    [int]$Port = 8787,
    [int]$DelaySeconds = 20,
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$startScript = Join-Path $PSScriptRoot 'start-worker.ps1'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name

if ($Remove) {
    if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister scheduled task')) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "Removed task $TaskName (a running worker is not stopped)."
    }
    return
}

if (-not (Test-Path -LiteralPath $startScript)) { throw "Missing $startScript" }

$argText = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`" -WorkerDir `"$WorkerDir`" -DataRoot `"$DataRoot`" -Port $Port"
Write-Host "Task      : $TaskName"
Write-Host "Runs as   : $user (interactive, limited, only when logged on)"
Write-Host "Trigger   : at logon of $user, delay $DelaySeconds s"
Write-Host "Action    : powershell.exe $argText"

if ($PSCmdlet.ShouldProcess($TaskName, 'Register scheduled task')) {
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argText
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $trigger.Delay = 'PT{0}S' -f $DelaySeconds
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
        -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
        -Settings $settings -Description 'Starts the remote worker at logon' -Force | Out-Null
    Write-Host "Registered. Start now with: Start-ScheduledTask -TaskName $TaskName"
}
