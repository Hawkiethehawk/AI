param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$taskPwsh = 'C:\Users\cy\AppData\Local\Microsoft\WindowsApps\pwsh.exe'
if (-not (Test-Path -LiteralPath $taskPwsh)) { throw 'Required pwsh.exe is unavailable' }
$taskScript = Join-Path $PSScriptRoot 'run-local.ps1'
$taskArgument = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "' + $taskScript + '"'
if ($CheckOnly) { $taskArgument += ' -CheckOnly' }
$taskAction = New-ScheduledTaskAction -Execute $taskPwsh -Argument $taskArgument -WorkingDirectory $PSScriptRoot
$taskFirstStart = (Get-Date).Date.AddHours(8).AddMinutes(30)
if ($taskFirstStart -le (Get-Date)) { $taskFirstStart = $taskFirstStart.AddDays(1) }
$taskTrigger = New-ScheduledTaskTrigger -Daily -At $taskFirstStart
$taskSettingArgs = @{
    StartWhenAvailable=$true; MultipleInstances='IgnoreNew'; ExecutionTimeLimit=(New-TimeSpan -Minutes 29)
    AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true
}
$taskSettings = New-ScheduledTaskSettingsSet @taskSettingArgs
$taskUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $taskUser -LogonType Interactive -RunLevel Limited
$taskRegistration = @{
    TaskName='Agent Tools Daily Update'; TaskPath='\'; Action=$taskAction; Trigger=$taskTrigger
    Settings=$taskSettings; Principal=$taskPrincipal; Force=$true
    Description='每天北京时间08:30隐藏更新本机Codex、OMP、bili、agy、magpie及AGY插件与配套CLI/MCP；由云端统一汇报开始、异常、结束到ntfy agent-update。'
}
Register-ScheduledTask @taskRegistration | Out-Null
$task = Get-ScheduledTask -TaskName 'Agent Tools Daily Update'
$taskInfo = Get-ScheduledTaskInfo -TaskName 'Agent Tools Daily Update'
[pscustomobject]@{
    Name=$task.TaskName; State=$task.State; User=$task.Principal.UserId; LogonType=$task.Principal.LogonType
    StartBoundary=$task.Triggers[0].StartBoundary; NextRunTime=$taskInfo.NextRunTime
    StartWhenAvailable=$task.Settings.StartWhenAvailable; CheckOnly=[bool]$CheckOnly
} | ConvertTo-Json
