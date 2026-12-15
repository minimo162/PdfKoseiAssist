$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
. "$root\src\Paths.ps1"
Set-KoseiRoot $root
. "$root\src\Settings.ps1"
. "$root\src\CopilotClient.ps1"
$settings=Get-KoseiDefaultSettings
$settings.review_max_workers=1
$temp=Join-Path ([IO.Path]::GetTempPath()) ('warmup-'+[guid]::NewGuid().ToString('N'))
$vars=@{PDF_KOSEI_DATA_DIR=$temp;PDF_KOSEI_EDGE_PROFILE_DIR="$temp\profile";PDF_KOSEI_BRIDGE_TRANSPORT='mock'
    COPILOT_BRIDGE_ALLOW_MOCK='1';COPILOT_BRIDGE_MOCK_ORIGIN='https://login.microsoftonline.com/'
    COPILOT_BRIDGE_MOCK_SCENARIO='signin-recover';COPILOT_BRIDGE_MOCK_NEWCHAT_MS='0'}
$old=@{}
try {
    foreach ($k in $vars.Keys) { $old[$k]=[Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k,$vars[$k]) }
    $r=Invoke-KoseiCopilotWarmup -Settings $settings -TimeoutSeconds 30
    if ($r.state -ne 'signin_required' -or (Read-KoseiWarmupStatus).state -ne 'signin_required') { throw 'signin_required missing' }
    $null=Show-KoseiCopilotEdgeWindow -Settings $settings
    $r=Invoke-KoseiCopilotWarmup -Settings $settings -ReuseExisting -PublishStatus:$false -TimeoutSeconds 30
    if ($r.state -ne 'ready' -or (Read-KoseiWarmupStatus).state -ne 'signin_required') { throw ("setup signin recovery or publish isolation: "+$r.state+" "+$r.detail) }
    $r=Invoke-KoseiCopilotWarmup -Settings $settings -ShouldCancel { $true }
    if ($r.state -ne 'cancelled') { throw 'warmup cancellation' }
    $r=Invoke-KoseiCopilotWarmup -Settings $settings -TimeoutSeconds 30
    if ($r.state -ne 'ready' -or (Read-KoseiWarmupStatus).state -ne 'ready') { throw 'ready missing' }
} finally {
    foreach ($k in $old.Keys) { [Environment]::SetEnvironmentVariable($k,$old[$k]) }
    $conn=$script:KoseiBridgeState.Connection
    Close-KoseiBridgeConnection
    if ($conn -and (Test-BridgeProcess $conn.pid $conn.startTimeUtc)) {
        Wait-Process -Id $conn.pid -Timeout 15 -ErrorAction SilentlyContinue
        if (Test-BridgeProcess $conn.pid $conn.startTimeUtc) { throw 'warmup host leaked' }
    }
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
Write-Host 'PASS warmup, signin, cancellation, ready and cleanup'
