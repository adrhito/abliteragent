<#
.SYNOPSIS
  Registers a per-user logon task that runs scripts\supervise.ps1. No admin, no stored password.
.DESCRIPTION
  Only creates the task named below, running as the current user, only while logged on.
  Use -WhatIf (or -DryRun) to see what would happen without changing anything.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$TaskName = 'AbliteragentSupervisor',
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$script = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'supervise.ps1'))
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""

Write-Host "Task name : $TaskName"
Write-Host "Runs as   : $user (interactive logon only, limited privileges, no password stored)"
Write-Host "Trigger   : at logon of $user"
Write-Host "Action    : powershell.exe $arguments"
Write-Host "Start in  : $root"
Write-Host 'Restart   : Task Scheduler will not retry; the supervisor handles restarts.'

if ($DryRun) { Write-Host 'DRY RUN: no task registered.'; return }
if ($PSCmdlet.ShouldProcess($TaskName, 'Register per-user logon task')) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Write-Host "A task named $TaskName already exists; it will be replaced."
    }
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $root
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Write-Host "Registered $TaskName. Remove it with scripts\uninstall-startup-task.ps1."
}
