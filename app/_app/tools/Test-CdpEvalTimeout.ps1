$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'src'
$script:checks = 0
function Assert-Case([bool]$Condition, [string]$Name) {
    if (-not $Condition) { throw "FAIL $Name" }
    $script:checks++; Write-Host "PASS $Name"
}

# --- 1. 応答タイムアウトの判定 -------------------------------------------------------
& {
    . (Join-Path $src 'CopilotClient.ps1')
    $record = { param($e) try { throw $e } catch { $_ } }
    Assert-Case (Test-KoseiCdpResponseTimeout -ErrorRecord (& $record 'CDP応答タイムアウト: Runtime.evaluate')) 'plain timeout text is a response timeout'
    # PR #233 の形（種別付き・秒数入り・さらに段階付きで包み直し）でも判定できる。
    $inner = New-Object System.Exception('CDP応答タイムアウト（20秒）: Runtime.evaluate')
    $wrapped = New-Object System.Exception('Copilot（Edge）との接続でエラーが発生しました（段階: sending）', $inner)
    Assert-Case (Test-KoseiCdpResponseTimeout -ErrorRecord (& $record $wrapped)) 'wrapped timeout is found through InnerException'
    Assert-Case (-not (Test-KoseiCdpResponseTimeout -ErrorRecord (& $record 'CDP WebSocket受信失敗: closed'))) 'socket failure is not a response timeout'
    Assert-Case (-not (Test-KoseiCdpResponseTimeout -ErrorRecord (& $record 'JavaScript evaluation failed: {}'))) 'page-side JS exception is not a response timeout'
    Assert-Case (-not (Test-KoseiCdpResponseTimeout -ErrorRecord $null)) 'null is not a response timeout'
}

& {
    . (Join-Path $src 'Settings.ps1')
    Assert-Case ([string]::IsNullOrEmpty([string](Get-KoseiDefaultSettings).copilot_model)) 'default copilot_model is empty'
    $template = [System.IO.File]::ReadAllText((Join-Path $root 'config\settings.template.json'), [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    Assert-Case ([string]::IsNullOrEmpty([string]$template.copilot_model)) 'settings.template.json copilot_model is empty'

    # 以前の既定値が残っている settings.json は空へ読み替える。利用者が書いた値はそのまま。
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('kosei-v4-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path (Join-Path $tmp 'config') -Force | Out-Null
    try {
        function Get-KoseiRoot { $tmp }
        foreach ($case in @(
            @{ value = 'GPT 最新,Opus,Think Deeper'; expect = '' },
            @{ value = 'GPT 5.6 Think deeper,Opus,Think Deeper'; expect = '' },
            @{ value = 'Opus'; expect = 'Opus' })) {
            $json = '{"copilot_model": ' + (ConvertTo-Json -InputObject $case.value) + '}'
            [System.IO.File]::WriteAllText((Join-Path $tmp 'config\settings.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
            $loaded = [string](Get-KoseiSettings).copilot_model
            Assert-Case ($loaded -eq $case.expect) ("settings.json copilot_model '" + $case.value + "' loads as '" + $case.expect + "'")
        }
    } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host "Test-CdpEvalTimeout: $script:checks checks passed"
