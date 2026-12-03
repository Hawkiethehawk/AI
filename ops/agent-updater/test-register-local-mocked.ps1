$ErrorActionPreference = 'Stop'
# All Task Scheduler commands below are fakes; no real task is read or written.
$global:Registrations = @()
function global:Test-Path { param([string]$LiteralPath) return $true }
function global:New-ScheduledTaskAction {
    param($Execute, $Argument, $WorkingDirectory)
    [pscustomobject]@{ Execute=$Execute; Arguments=$Argument; WorkingDirectory=$WorkingDirectory }
}
function global:New-ScheduledTaskTrigger {
    param([switch]$Daily, [datetime]$At)
    [pscustomobject]@{ Daily=[bool]$Daily; At=$At; StartBoundary=$At.ToString('s') }
}
function global:New-ScheduledTaskSettingsSet {
    param([switch]$StartWhenAvailable, $MultipleInstances, [timespan]$ExecutionTimeLimit,
      [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries)
    [pscustomobject]@{ StartWhenAvailable=[bool]$StartWhenAvailable; MultipleInstances=$MultipleInstances;
      ExecutionTimeLimit=$ExecutionTimeLimit; AllowStartIfOnBatteries=[bool]$AllowStartIfOnBatteries;
      DontStopIfGoingOnBatteries=[bool]$DontStopIfGoingOnBatteries }
}
function global:New-ScheduledTaskPrincipal {
    param($UserId, $LogonType, $RunLevel)
    [pscustomobject]@{ UserId=$UserId; LogonType=$LogonType; RunLevel=$RunLevel }
}
function global:Register-ScheduledTask {
    param($TaskName, $TaskPath, $Action, $Trigger, $Settings, $Principal, [switch]$Force, $Description)
    $global:Registrations += [pscustomobject]@{ TaskName=$TaskName; TaskPath=$TaskPath; Action=$Action;
      Trigger=$Trigger; Settings=$Settings; Principal=$Principal; Force=[bool]$Force; Description=$Description }
}
function global:Get-ScheduledTask {
    param($TaskName)
    if ($global:Registrations.Count -ne 1 -or $TaskName -ne 'Agent Tools Daily Update') { throw 'Unexpected task read' }
    $r=$global:Registrations[0]
    [pscustomobject]@{ TaskName=$r.TaskName; State='Ready'; Principal=$r.Principal;
      Triggers=@($r.Trigger); Settings=$r.Settings }
}
function global:Get-ScheduledTaskInfo {
    param($TaskName)
    if ($TaskName -ne 'Agent Tools Daily Update') { throw 'Unexpected task info read' }
    [pscustomobject]@{ NextRunTime=[datetime]'2026-11-24T08:30:00' }
}

foreach ($check in @($false,$true)) {
    $global:Registrations = @()
    $result = if ($check) { & (Join-Path $PSScriptRoot 'register-local.ps1') -CheckOnly | ConvertFrom-Json }
              else { & (Join-Path $PSScriptRoot 'register-local.ps1') | ConvertFrom-Json }
    if ($global:Registrations.Count -ne 1) { throw 'Expected exactly one main task registration' }
    $r=$global:Registrations[0]
    if ($r.TaskName -ne 'Agent Tools Daily Update' -or $r.TaskPath -ne '\' -or !$r.Force) { throw 'Main task identity changed' }
    if ($r.Trigger.At.Hour -ne 8 -or $r.Trigger.At.Minute -ne 30 -or !$r.Trigger.Daily) { throw 'Daily 08:30 trigger changed' }
    if (!$r.Settings.StartWhenAvailable -or $r.Settings.MultipleInstances -ne 'IgnoreNew' -or
        $r.Settings.ExecutionTimeLimit.TotalMinutes -ne 29 -or !$r.Settings.AllowStartIfOnBatteries -or
        !$r.Settings.DontStopIfGoingOnBatteries) { throw 'Main task settings changed' }
    if ($r.Principal.LogonType -ne 'Interactive' -or $r.Principal.RunLevel -ne 'Limited') { throw 'Main principal changed' }
    if ($r.Action.Arguments -notmatch 'run-local\.ps1' -or $r.Action.Arguments -match 'DshOnly' -or
        (($r.Action.Arguments -match '-CheckOnly') -ne $check)) { throw 'Main task arguments changed' }
    if ($result.Name -ne 'Agent Tools Daily Update' -or $result.CheckOnly -ne $check) { throw 'Unexpected registration result' }
}
Write-Output 'PASS only the main 08:30 task is registered; normal and check-only settings preserved (all Scheduler calls mocked)'
