$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dsh-session-decision-candidate.ps1')
$original = [pscustomobject]@{ ProcessId = 100 }
$newUserSession = [pscustomobject]@{ ProcessId = 200 }
$hostProcess = [pscustomobject]@{ ProcessId = 300 }
if (-not (Test-DshExpectedStop -Current @($original) -Expected @(100))) { throw 'Original session should match' }
if (Test-DshExpectedStop -Current @($original, $newUserSession) -Expected @(100)) { throw 'New session must not be stopped' }
if (Test-DshExpectedStop -Current @($newUserSession) -Expected @(100)) { throw 'Replacement session must not be stopped' }
if (-not (Test-DshStartPermit -Main @() -Hosts @())) { throw 'Empty process inventory should permit start' }
if (Test-DshStartPermit -Main @($newUserSession) -Hosts @()) { throw 'Existing user window must be preserved' }
if (Test-DshStartPermit -Main @() -Hosts @($hostProcess)) { throw 'Orphan host must block start' }
if (-not (Test-DshOnlyOwnedMain -Main @($original) -OwnedPid 100)) { throw 'Owned process should pass' }
if (Test-DshOnlyOwnedMain -Main @($original, $newUserSession) -OwnedPid 100) { throw 'New session must never be hidden' }
Write-Output 'Session-preservation decisions passed using synthetic identities only.'
