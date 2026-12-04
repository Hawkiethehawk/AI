$ErrorActionPreference = 'Stop'
# Execute a test-local copy with all external commands replaced by fakes.
$global:InspectedTasks = @()
function global:Invoke-FakeNode {
    $global:LASTEXITCODE = 0
    '{"host":"local"}'
}
function global:Invoke-FakeSsh {
    $global:LASTEXITCODE = 0
    '{"host":"vpsjp"}'
}
function global:Get-ScheduledTask {
    param([string]$TaskName)
    $global:InspectedTasks += $TaskName
    if ($TaskName -ne 'Agent Tools Daily Update') { throw 'Unexpected task lookup' }
    [pscustomobject]@{ TaskName=$TaskName; State='Ready'; Triggers=@([pscustomobject]@{StartBoundary='2026-11-24T08:30:00'});
      Principal=[pscustomobject]@{LogonType='Interactive'}; Actions=[pscustomobject]@{Arguments='run-local.ps1'} }
}
function global:Get-ScheduledTaskInfo {
    param([string]$TaskName)
    if ($TaskName -ne 'Agent Tools Daily Update') { throw 'Unexpected task info lookup' }
    [pscustomobject]@{ LastRunTime=[datetime]'2026-11-23T08:30:01'; LastTaskResult=0; NextRunTime=[datetime]'2026-11-24T08:30:00' }
}
$source = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'inspect.ps1')
$nodeOriginal = '$taskNode = ''C:\Program Files\nodejs\node.exe'''
$sshOriginal = '& ''C:\Windows\System32\OpenSSH\ssh.exe'''
if (!$source.Contains($nodeOriginal) -or !$source.Contains($sshOriginal)) { throw 'Unexpected inspection command structure' }
$fixtureRoot = $PSScriptRoot
$source = $source.Replace($nodeOriginal, '$taskNode = ''Invoke-FakeNode''').Replace($sshOriginal, '& Invoke-FakeSsh').Replace('$PSScriptRoot', '$fixtureRoot')
$result = Invoke-Expression $source | ConvertFrom-Json
if ($global:InspectedTasks.Count -ne 1 -or $global:InspectedTasks[0] -ne 'Agent Tools Daily Update') { throw 'Unexpected scheduled task lookup' }
if ($result.local.scheduler.name -ne 'Agent Tools Daily Update' -or $result.local.scheduler.lastResult -ne 0 -or
    $result.cloud.host -ne 'vpsjp' -or $null -ne $result.local.dsh) { throw 'Inspection result mismatch' }
Write-Output 'PASS inspection reports main task and cloud with all external operations mocked'
