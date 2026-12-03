# Candidate definition only: dot-sourcing does not register or start any task.
# The referenced runner does not yet exist and the result is not deployable.
function New-DshWatchdogTaskCandidate {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$RunId,
        [Parameter(Mandatory)][string]$UserSid,
        [Parameter(Mandatory)][datetime]$FirstPoll
    )
    if ($RunId -notmatch '^manual-dsh-bootstrap-\d{8}T\d{6}-[a-zA-Z0-9]{8,32}$') {
        throw 'Invalid bootstrap transaction ID'
    }
    if ($UserSid -notmatch '^S-1-5-21-(?:\d+-){3}\d+$') { throw 'Invalid interactive user SID' }
    $runner = 'E:\LLM-Sandbox\Codex\ops\agent-updater\dsh-desktop-watchdog-runner.ps1'
    $powershell = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $name = 'Agent Tools DSH Bootstrap Recovery ' + $RunId
    $arguments = '-NoLogo -NoProfile -NonInteractive -File "' + $runner + '" -RunId "' + $RunId + '"'
    $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments
    $principal = New-ScheduledTaskPrincipal -UserId $UserSid -LogonType Interactive -RunLevel Limited
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $UserSid
    $poll = New-ScheduledTaskTrigger -Once -At $FirstPoll -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Hours 24)
    # The independent watchdog may hold a Job Object for the full bootstrap.
    # Its timeout must exceed the worker's separately enforced 15-minute limit.
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    $definition = New-ScheduledTask -Action $action -Principal $principal -Trigger @($logon, $poll) -Settings $settings
    [pscustomobject]@{ TaskName = $name; Definition = $definition; Runner = $runner; UserSid = $UserSid;
        RunId = $RunId; ReadyForRegistration = $false }
}
