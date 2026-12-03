# Pure decisions only; the caller supplies already-verified process identities.
function Test-DshExpectedStop {
    param([object[]]$Current, [int[]]$Expected)
    if (-not $Expected -or @($Expected | Where-Object { $_ -le 0 }).Count -gt 0) { return $false }
    $actualIds = @($Current | ForEach-Object { [int]$_.ProcessId } | Sort-Object)
    $expectedIds = @($Expected | Sort-Object)
    return (($actualIds -join ',') -eq ($expectedIds -join ','))
}
function Test-DshStartPermit {
    param([object[]]$Main, [object[]]$Hosts)
    return (@($Main | Where-Object { $null -ne $_ }).Count -eq 0 -and
        @($Hosts | Where-Object { $null -ne $_ }).Count -eq 0)
}
function Test-DshOnlyOwnedMain {
    param([object[]]$Main, [int]$OwnedPid)
    if ($OwnedPid -le 0) { return $false }
    return (@($Main | Where-Object { $null -ne $_ -and [int]$_.ProcessId -ne $OwnedPid }).Count -eq 0)
}
