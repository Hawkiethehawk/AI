function Select-VerifiedDshMain {
    param([object[]]$Processes, [string]$ExpectedExecutable)

    if ([string]::IsNullOrWhiteSpace($ExpectedExecutable)) {
        throw 'Expected DSH executable is not verified'
    }
    $result = @()
    foreach ($process in @($Processes)) {
        if ($null -eq $process -or [string]::IsNullOrWhiteSpace([string]$process.ExecutablePath) -or
            [string]::IsNullOrWhiteSpace([string]$process.CommandLine) -or
            $null -eq $process.ProcessId -or [int]$process.ProcessId -le 0) {
            throw 'Cannot verify identity of a DSH-named process'
        }
        if ($process.ExecutablePath -eq $ExpectedExecutable -and
            $process.CommandLine -notmatch '--type=|--expose-internals|runner\.js') {
            $result += $process
        }
    }
    return $result
}
