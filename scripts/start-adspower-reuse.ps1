param(
    [string]$Executable = 'C:\Program Files\AdsPower Global\AdsPower Global.exe',
    [int]$TimeoutSeconds = 90
)

$ErrorActionPreference = 'Stop'

function Test-ReuseBridge {
    try {
        $marker = Join-Path $env:APPDATA 'adspower_global\DevToolsActivePort'
        $lines = Get-Content -LiteralPath $marker
        $port = 0
        if (-not [int]::TryParse($lines[0], [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
            return $false
        }
        $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/list" -TimeoutSec 3 -MaximumRedirection 0
        $pages = @($targets | Where-Object {
            $_.type -eq 'page' -and
            $_.url -match '^https://(app-global\.adspower\.net|app\.adspower\.com|app\.adspower\.net)/'
        })
        return $pages.Count -eq 1
    } catch {
        return $false
    }
}

if (Test-ReuseBridge) {
    Write-Output 'ADSPOWER_REUSE_BRIDGE_READY'
    exit 0
}

$target = (Resolve-Path -LiteralPath $Executable).Path
$running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -eq $target
})
if ($running.Count -gt 0) {
    # Never terminate AdsPower or its running browser profiles automatically.
    throw 'ADSPOWER_REUSE_RESTART_REQUIRED: Close running profiles and exit AdsPower (including the tray), then run this script again.'
}
if ($TimeoutSeconds -lt 1 -or $TimeoutSeconds -gt 300) {
    throw 'ADSPOWER_REUSE_TIMEOUT_INVALID'
}
Start-Process -FilePath $target -ArgumentList '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1' -WindowStyle Hidden
$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
do {
    if (Test-ReuseBridge) {
        Write-Output 'ADSPOWER_REUSE_BRIDGE_READY'
        exit 0
    }
    Start-Sleep -Milliseconds 500
} while ([DateTime]::UtcNow -lt $deadline)
throw 'ADSPOWER_REUSE_STARTUP_TIMEOUT: Open AdsPower and finish login, then run this script again.'
