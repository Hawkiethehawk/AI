param(
    [ValidateRange(1024, 65535)]
    [int]$LocalPort = 16080
)

$ErrorActionPreference = 'Stop'
$sshPath = (Get-Command ssh -CommandType Application).Source
$desktopBaseUrl = "http://127.0.0.1:$LocalPort"
$desktopUrl = "$desktopBaseUrl/vnc.html?autoconnect=1&resize=scale&path=websockify"

function Test-DesktopPage {
    try {
        $desktopPage = Invoke-WebRequest -Uri "$desktopBaseUrl/vnc.html" -TimeoutSec 3
        return $desktopPage.StatusCode -eq 200 -and $desktopPage.Content -match 'noVNC'
    }
    catch {
        return $false
    }
}

$existingListener = Get-NetTCPConnection -State Listen -LocalPort $LocalPort -ErrorAction SilentlyContinue
if ($existingListener) {
    if (-not (Test-DesktopPage)) {
        throw "Local port $LocalPort is occupied by another service. Run with -LocalPort to choose a free port."
    }
}
else {
    $desktopLog = Join-Path $PSScriptRoot 'tunnel-error.log'
    $sshArguments = @(
        '-N', '-T',
        '-o', 'BatchMode=yes',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ServerAliveCountMax=3',
        '-L', "127.0.0.1:${LocalPort}:127.0.0.1:6080",
        'vpshk'
    )
    $desktopTunnel = Start-Process -FilePath $sshPath -ArgumentList $sshArguments -WindowStyle Hidden -RedirectStandardError $desktopLog -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(25)
    $desktopReady = $false
    while ([DateTime]::UtcNow -lt $deadline) {
        $desktopTunnel.Refresh()
        if ($desktopTunnel.HasExited) {
            throw "SSH tunnel exited. See $desktopLog."
        }
        if (Test-DesktopPage) {
            $desktopReady = $true
            break
        }
        Start-Sleep -Milliseconds 300
    }
    if (-not $desktopReady) {
        Stop-Process -Id $desktopTunnel.Id -ErrorAction SilentlyContinue
        throw "Desktop did not respond before timeout. See $desktopLog."
    }
    Write-Output "SSH tunnel PID: $($desktopTunnel.Id)"
}

Write-Output "Desktop: $desktopUrl"
Write-Output 'Username: ubuntu'
Write-Output 'Password: your existing ubuntu Linux account password (not the hosting-panel password).'
Write-Output 'The SSH tunnel runs in the background. Run this script again after a PC restart or a disconnected tunnel.'
