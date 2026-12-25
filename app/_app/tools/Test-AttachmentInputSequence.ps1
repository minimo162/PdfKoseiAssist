$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
. "$root\src\Settings.ps1"
. "$root\src\CopilotClient.ps1"
$settings=Get-KoseiDefaultSettings
$dir=Join-Path ([IO.Path]::GetTempPath()) ('attachments-'+[guid]::NewGuid().ToString('N'))
try {
    $null=New-Item -ItemType Directory -Path $dir
    $files=@("$dir\PROMPT.txt","$dir\TEXT.txt")
    foreach ($f in $files) { [IO.File]::WriteAllText($f,'合成 ⟦#ABC⟧') }
    $request=New-KoseiBridgeRequest $settings '校正' $files 'KOSEI_END_1' 'session'
    if ($request.attachments.Count -ne 2 -or $request.attachments[0] -cne $files[0] -or $request.attachments[1] -cne $files[1]) { throw 'attachment order or path' }
    $limits=$request.completion.timeouts
    if ($limits.Count -ne 3 -or $limits.stuckSec -ne 180 -or $limits.totalSec -ne 600 -or $limits.incompleteStopSec -ne 45) { throw 'default timeouts' }
    $transport=$env:PDF_KOSEI_BRIDGE_TRANSPORT
    try {
        # 設定した秒数は bridge へ届く。短すぎる値は、模擬の接続だけでそのまま使う。
        $settings.request_timeout=155;$settings.response_stable_accept_seconds=20;$env:PDF_KOSEI_BRIDGE_TRANSPORT=''
        $limits=Get-KoseiBridgeTimeouts $settings
        if ($limits.totalSec -ne 155 -or $limits.incompleteStopSec -ne 20 -or $limits.totalSec -isnot [int]) { throw 'configured timeouts were not passed' }
        $settings.request_timeout=20;$settings.response_stable_accept_seconds=2
        $limits=Get-KoseiBridgeTimeouts $settings
        if ($limits.totalSec -ne 60 -or $limits.incompleteStopSec -ne 10) { throw 'production floor' }
        $env:PDF_KOSEI_BRIDGE_TRANSPORT='mock'
        $limits=Get-KoseiBridgeTimeouts $settings
        if ($limits.totalSec -ne 20 -or $limits.incompleteStopSec -ne 2) { throw 'mock timeouts' }
        $settings.request_timeout='abc';$settings.response_stable_accept_seconds=0
        if ((Get-KoseiBridgeTimeouts $settings).Count -ne 1) { throw 'invalid values must fall back to the bridge defaults' }
    } finally { $env:PDF_KOSEI_BRIDGE_TRANSPORT=$transport }
    Write-Host 'PASS masked-text paths and order'
} finally { if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force } }
