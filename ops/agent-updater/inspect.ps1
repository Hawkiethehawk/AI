$ErrorActionPreference = 'Stop'
$taskNode = 'C:\Program Files\nodejs\node.exe'
$taskStatusScript = Join-Path $PSScriptRoot 'status.mjs'
$taskLocalConfig = Join-Path $PSScriptRoot 'config.local.json'
$taskLocalRaw = & $taskNode $taskStatusScript --config $taskLocalConfig
if ($LASTEXITCODE -ne 0) { throw 'Local updater inspection failed' }
$taskLocal = ($taskLocalRaw -join [Environment]::NewLine) | ConvertFrom-Json
try {
    $taskSchedule = Get-ScheduledTask -TaskName 'Agent Tools Daily Update'
    $taskScheduleInfo = Get-ScheduledTaskInfo -TaskName 'Agent Tools Daily Update'
    $taskLocal | Add-Member NoteProperty scheduler @{
        name=$taskSchedule.TaskName; state=[string]$taskSchedule.State
        enabled=($taskSchedule.State -ne 'Disabled'); startBoundary=$taskSchedule.Triggers[0].StartBoundary
        lastRun=$taskScheduleInfo.LastRunTime; lastResult=$taskScheduleInfo.LastTaskResult
        nextRun=$taskScheduleInfo.NextRunTime; requiresLogin=($taskSchedule.Principal.LogonType -eq 'Interactive')
        checkOnly=($taskSchedule.Actions.Arguments -match '-CheckOnly')
    }
} catch {
    $taskLocal | Add-Member NoteProperty scheduler @{ verified=$false; reason=$_.Exception.Message }
}
$taskRemoteRaw = & 'C:\Windows\System32\OpenSSH\ssh.exe' -o BatchMode=yes -o ConnectTimeout=15 vpshk '/usr/bin/node /home/ubuntu/.local/share/agent-updater/status.mjs --config /home/ubuntu/.local/share/agent-updater/config.cloud.json --timer'
if ($LASTEXITCODE -eq 0) {
    try { $taskRemote = ($taskRemoteRaw -join [Environment]::NewLine) | ConvertFrom-Json }
    catch { $taskRemote = @{ host='vpshk'; verified=$false; reason='Remote response was not valid JSON' } }
} else {
    $taskRemote = @{ host='vpshk'; verified=$false; reason='SSH read-only inspection failed' }
}
@{ local=$taskLocal; cloud=$taskRemote } | ConvertTo-Json -Depth 12
