$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dsh-desktop-watchdog-task-candidate.ps1')
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$id = 'manual-dsh-bootstrap-20261116T100000-' + [guid]::NewGuid().ToString('N')
$taskName = 'Agent Tools DSH Bootstrap Recovery ' + $id
if (@(Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue).Count -ne 0) { throw 'Unexpected task name collision' }
$candidate = New-DshWatchdogTaskCandidate -RunId $id -UserSid $sid -FirstPoll ((Get-Date).AddMinutes(1))
if ($candidate.ReadyForRegistration -ne $false -or $candidate.TaskName -ne $taskName) { throw 'Candidate was incorrectly marked deployable' }
$task = $candidate.Definition
if ($task.Principal.LogonType -ne 'Interactive' -or $task.Principal.RunLevel -ne 'Limited') { throw 'Unexpected task principal' }
if ($task.Settings.MultipleInstances -ne 'IgnoreNew' -or $task.Settings.ExecutionTimeLimit -ne 'PT30M') { throw 'Unexpected task safety settings' }
if (@($task.Triggers).Count -ne 2 -or @($task.Actions).Count -ne 1) { throw 'Unexpected candidate task shape' }
if ($task.Actions[0].Arguments -notmatch [regex]::Escape($id)) { throw 'Transaction ID missing from task action' }
$rejected = $false
try { New-DshWatchdogTaskCandidate -RunId '../unsafe' -UserSid $sid -FirstPoll (Get-Date) | Out-Null }
catch { $rejected = $_.Exception.Message -match 'Invalid bootstrap transaction' }
if (-not $rejected) { throw 'Unsafe transaction ID was accepted' }
if (@(Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue).Count -ne 0) { throw 'Candidate unexpectedly registered a task' }
Write-Output 'Native task definition validated in memory; no task was registered.'
