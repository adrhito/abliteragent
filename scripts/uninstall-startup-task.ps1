<#
.SYNOPSIS
  Removes only the per-user logon task created by install-startup-task.ps1.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$TaskName = 'AbliteragentSupervisor',
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) { Write-Host "No task named $TaskName exists. Nothing to do."; return }
Write-Host "Found task $TaskName (state: $($task.State))."
if ($DryRun) { Write-Host 'DRY RUN: task not removed.'; return }
if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister scheduled task')) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed $TaskName. A running supervisor is not stopped; press Ctrl+C in it or end its PID from logs\supervise.pid.log."
}
