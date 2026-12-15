# Issue #137: production request/input/send/reconnect functions, isolated transport.
$ErrorActionPreference = 'Stop'
$src = Join-Path (Split-Path -Parent $PSScriptRoot) 'src'
$script:checks = 0
function Assert-Case([bool]$Condition, [string]$Name) {
    if (-not $Condition) { throw $Name }
    $script:checks++; Write-Host "PASS $Name"
}

& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings=Get-KoseiDefaultSettings
    $page=@{Connection=@{pid=$PID;startTimeUtc=(Get-Process -Id $PID).StartTime.ToUniversalTime()};SessionId='first'}
    $script:submitted=0
    function Start-CopilotBridgeJob { $script:submitted++;throw 'unexpected submit' }
    function New-CopilotBridgeSession { $script:cancel=$true; @{sessionId='second'} }
    function Remove-CopilotBridgeSession { @{ok=$true} }
    function Write-KoseiLog {}
    $script:cancel=$false
    $r=Invoke-KoseiCopilotReviewRequest -Settings $settings -Page $page -Prompt '合成' -ShouldCancel { $script:cancel }
    Assert-Case ($r.completedBy -eq 'cancelled' -and !$r.sent -and !$script:submitted -and $page.SessionId -eq 'second') 'cancelled after session creation before send'
    $caught=$false
    try { $null=Invoke-KoseiCopilotReviewRequest -Settings $settings -Page $page -Prompt '合成' -ChatMode Reuse -AttachPaths @('a.pdf') }
    catch { $caught=$_.Exception.Message -like '*Reuse*' }
    Assert-Case ($caught -and !$script:submitted) 'reject attachment in Reuse'
    foreach ($code in 'security_check','signin_required','input_failed','send_failed') {
        $expected=@{security_check='security_check_required';signin_required='needs_user_visibility';input_failed='send_not_ready';send_failed='send_unconfirmed'}
        $kind=''
        try { $null=ConvertFrom-KoseiBridgeResult @{status='failed';error=@{code=$code;message=$code}} @() '' 1 }
        catch { $kind=$_.Exception.Data['KoseiFailureKind'] }
        Assert-Case ($kind -eq $expected[$code]) $code
    }
    foreach ($case in @(
        @{code='timeout';text='途中';reason='timeout'},
        @{code='stall_timeout';text='途中';reason='generation-stalled'},
        @{code='truncated';text='申し訳ございません。それに応答できませんでした';reason='copilot-refusal'},
        @{code='truncated';text='{"packet_id":"OTHER","checked_pages":[1],"findings":[]}';reason='incomplete-json'}
    )) {
        $record=@{jobId='mock';status='failed';partialText=$case.text;error=@{code=$case.code}}
        $r=ConvertFrom-KoseiBridgeResult $record @(1) 'P1' 1
        Assert-Case (!$r.ok -and $r.completedBy -eq $case.reason -and $r.rawJson -ceq $case.text -and $r.salvageText -ceq $case.text) $case.reason
    }
}
# --- ウォームアップ状態: 一時ファイル＋置換で書き、読み手が途中状態を読まない ---
& {
    $tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ('kosei-warmup-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null
    try {
        . (Join-Path $src 'CopilotClient.ps1')
        function Get-KoseiWarmupStatusPath { Join-Path $tmpRoot 'copilot-warmup.json' }
        Write-KoseiWarmupStatus -State 'preparing' -Detail 'a'
        Write-KoseiWarmupStatus -State 'ready' -Detail 'b'
        $state = Read-KoseiWarmupStatus
        Assert-Case ([string]$state.state -eq 'ready' -and [string]$state.detail -eq 'b') 'warmup status is replaced, not left half-written'
        Assert-Case (@(Get-ChildItem -LiteralPath $tmpRoot -Filter '*.tmp' -Force).Count -eq 0) 'no temporary warmup files remain'
        $text = Get-Content -LiteralPath (Join-Path $src 'CopilotClient.ps1') -Raw -Encoding UTF8
        Assert-Case (-not ($text -match '\[System\.IO\.File\]::Replace\([^)]*\$null\)')) 'File.Replace never passes $null (PS 5.1 turns it into an empty string)'
    } finally { Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue }
}
Write-Host "Test-CopilotSendBoundary: PASS ($script:checks checks)"
