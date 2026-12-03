$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dsh-process-safety.ps1')
$expected = 'E:\dsh\DeepSeek Harness.exe'
function Make-Process([int]$id, [string]$exe, [string]$command) {
    [pscustomobject]@{ ProcessId = $id; ExecutablePath = $exe; CommandLine = $command }
}
$main = Make-Process 11 $expected 'DeepSeek Harness.exe'
$renderer = Make-Process 12 $expected 'DeepSeek Harness.exe --type=renderer'
$worker = Make-Process 13 $expected 'DeepSeek Harness.exe --expose-internals updater.cjs'
$other = Make-Process 14 'C:\Other\DeepSeek Harness.exe' 'DeepSeek Harness.exe'
$selected = @(Select-VerifiedDshMain -Processes @($main, $renderer, $worker, $other) -ExpectedExecutable $expected)
if ($selected.Count -ne 1 -or $selected[0].ProcessId -ne 11) { throw 'Incorrect main process selection' }
if (@(Select-VerifiedDshMain -Processes @() -ExpectedExecutable $expected).Count -ne 0) { throw 'Empty list should be valid' }
foreach ($bad in @(
    (Make-Process 15 '' 'DeepSeek Harness.exe'),
    (Make-Process 16 $expected ''),
    (Make-Process 0 $expected 'DeepSeek Harness.exe')
)) {
    $rejected = $false
    try { Select-VerifiedDshMain -Processes @($main, $bad) -ExpectedExecutable $expected | Out-Null }
    catch { $rejected = $_.Exception.Message -match 'Cannot verify identity' }
    if (-not $rejected) { throw 'Unreadable process identity was not rejected' }
}
Write-Output 'Process identity checks passed (synthetic data only).'
