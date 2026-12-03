[CmdletBinding()]
param([switch]$CheckOnly, [switch]$ForceRun)
$ErrorActionPreference = 'Stop'
$taskNode = 'C:\Program Files\nodejs\node.exe'
$taskConfig = 'config.local.json'
$taskArgs = @((Join-Path $PSScriptRoot 'updater.mjs'), '--config', (Join-Path $PSScriptRoot $taskConfig))
if ($CheckOnly) { $taskArgs += '--check-only' }
if ($ForceRun) { $taskArgs += '--force-run' }
$env:PATH = 'C:\Program Files\nodejs;C:\Program Files\Git\cmd;C:\Users\cy\AppData\Roaming\npm;C:\Users\cy\AppData\Local\omp;C:\Users\cy\AppData\Local\agy\bin;C:\Users\cy\AppData\Local\Programs\magpie;C:\Users\cy\AppData\Local\Programs\coderabbit;D:\Android\Sdk\cmdline-tools\latest\bin;C:\Users\cy\.local\bin;C:\Windows\System32;C:\Windows'
$env:NO_COLOR = '1'
# The task uses the existing user's HTTP proxy settings, without saving credentials.
foreach ($taskName in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY')) {
    $taskValue = [Environment]::GetEnvironmentVariable($taskName, 'User')
    if ($taskValue) { [Environment]::SetEnvironmentVariable($taskName, $taskValue, 'Process') }
}
& $taskNode @taskArgs
exit $LASTEXITCODE
