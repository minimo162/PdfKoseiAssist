$ErrorActionPreference = 'Stop'
# 「CDP応答タイムアウト：Runtime.evaluate」の再発対策（v2）。
#   - 応答タイムアウトのとき、ダイアログ・凍結をブラウザ側から外して診断をログへ残す
#   - 送信前の段（新規チャット・残留添付の削除・送信クリック・添付入力）でパケットを落とさない
#   - ただしクリック・送信・ファイル設定は二重にしない
# 実際の Edge は起動しない。WebSocket の境目だけを差し替え、製品の CopilotClient.ps1 の関数をそのまま通す。
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'src'
$script:checks = 0
function Assert-Case([bool]$Condition, [string]$Name) {
    if (-not $Condition) { throw "FAIL $Name" }
    $script:checks++; Write-Host "PASS $Name"
}

# 偽の CDP 接続。送ったメソッドを接続ごとに記録し、$script:respond で応答を決める
# （$null を返すと応答タイムアウト。本物の Invoke-KoseiCdpOnSocket と同じ文言で投げる）。
# 製品の関数を読み込んだのと同じスコープで `. $installFakeCdp` として差し替える。
$installFakeCdp = {
    $script:connects = 0
    $script:sent = New-Object System.Collections.Generic.List[object]
    function Connect-KoseiWebSocket {
        param($WebSocketUrl, $TimeoutSeconds)
        $script:connects++
        $ws = [pscustomobject]@{ Attempt = $script:connects }
        $ws | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
        return $ws
    }
    function Invoke-KoseiCdpOnSocket {
        param($WebSocket, [string]$Method, [hashtable]$Params = @{}, [int]$TimeoutSeconds = 30)
        $script:sent.Add([pscustomobject]@{ attempt = $WebSocket.Attempt; method = $Method; params = $Params })
        $body = & $script:respond $WebSocket.Attempt $Method $Params
        if ($null -eq $body) { throw "CDP応答タイムアウト: $Method" }
        return ($body | ConvertTo-Json -Depth 8 -Compress | ConvertFrom-Json)
    }
}
function Get-SentMethods { param([string]$Method) @($script:sent | Where-Object { $_.method -eq $Method }) }

# --- 1. 解除: ダイアログを閉じ、凍結を解き、応答を確かめて、結果をログへ残す --------------
& {
    . (Join-Path $src 'CopilotClient.ps1')
    $script:logs = New-Object System.Collections.Generic.List[string]
    function Write-KoseiLog { param($Message, $Level) $script:logs.Add("$Level $Message") }
    . $installFakeCdp
    $script:respond = { param($attempt, $method, $params) @{ result = @{ result = @{ value = 1 } } } }
    $r = Invoke-KoseiCdpPageUnblock -WebSocketUrl 'ws://t/p1' -Caller 'Invoke-KoseiFreshChat'
    Assert-Case ($r.dialog -eq 'dismissed' -and $r.lifecycle -eq 'active' -and $r.probe -eq 'responsive') 'unblock reports a dismissed dialog, an active page and a responsive probe'
    $methods = @($script:sent | ForEach-Object { $_.method }) -join ','
    Assert-Case ($methods -eq 'Page.handleJavaScriptDialog,Page.setWebLifecycleState,Runtime.evaluate') "unblock uses browser-side methods before the probe ($methods)"
    $dialogParams = @(Get-SentMethods 'Page.handleJavaScriptDialog')[0].params
    $lifecycleParams = @(Get-SentMethods 'Page.setWebLifecycleState')[0].params
    Assert-Case ($dialogParams.accept -eq $true -and [string]$lifecycleParams.state -eq 'active') 'dialog is accepted and the lifecycle is set to active'
    Assert-Case (@($script:logs | Where-Object { $_ -like 'WARN*CDP応答タイムアウトの診断*caller=Invoke-KoseiFreshChat*dialog=dismissed*' }).Count -eq 1) 'diagnosis is logged with the caller'

    # 同じページへは30秒に1回まで（回答待機で毎回払わない）。別のページは別に数える。
    $before = $script:connects
    $again = Invoke-KoseiCdpPageUnblock -WebSocketUrl 'ws://t/p1'
    Assert-Case ($again.skipped -eq $true -and $script:connects -eq $before) 'second unblock of the same page within the interval is skipped'
    $script:respond = { param($attempt, $method, $params)
        if ($method -eq 'Page.handleJavaScriptDialog') { return @{ error = @{ code = -32000; message = 'No dialog is showing' } } }
        if ($method -eq 'Runtime.evaluate') { return $null }
        @{ result = @{} }
    }
    $other = Invoke-KoseiCdpPageUnblock -WebSocketUrl 'ws://t/p2' -StepTimeoutSeconds 1
    Assert-Case ($other.skipped -eq $false -and $other.dialog -eq 'not-reported' -and $other.probe -eq 'busy') 'unreported dialog and a still-busy page are reported as such'
}

# --- 2. Invoke-KoseiCdpEval: 応答タイムアウトのときだけ解除を試し、元の例外をそのまま投げる -----
& {
    . (Join-Path $src 'CopilotClient.ps1')
    function Write-KoseiLog {}
    $script:unblocks = New-Object System.Collections.Generic.List[string]
    function Invoke-KoseiCdpPageUnblock { param($WebSocketUrl, $Caller) $script:unblocks.Add([string]$Caller) }
    function Invoke-KoseiCdpMethod { param($WebSocketUrl, $Method, $Params, $TimeoutSeconds) throw (New-KoseiFailureException -Kind 'cdp_transport' -Message 'CDP応答タイムアウト: Runtime.evaluate') }
    function Test-Caller { Invoke-KoseiCdpEval -WebSocketUrl 'ws://t/p' -Expression '1' -TimeoutSeconds 1 }
    $kind = ''; $message = ''
    try { $null = Test-Caller } catch { $kind = [string]$_.Exception.Data['KoseiFailureKind']; $message = $_.Exception.Message }
    Assert-Case ($script:unblocks.Count -eq 1 -and $script:unblocks[0] -eq 'Test-Caller') 'response timeout triggers one unblock naming the caller'
    Assert-Case ($message -like 'CDP応答タイムアウト*' -and $kind -eq 'cdp_transport') 'original timeout (and its #233 failure kind) is rethrown'

    $script:unblocks.Clear()
    function Invoke-KoseiCdpMethod { param($WebSocketUrl, $Method, $Params, $TimeoutSeconds) throw 'CDP WebSocket受信失敗: closed' }
    try { $null = Test-Caller } catch {}
    Assert-Case ($script:unblocks.Count -eq 0) 'socket failures do not trigger the unblock'
    function Invoke-KoseiCdpMethod { param($WebSocketUrl, $Method, $Params, $TimeoutSeconds) [pscustomobject]@{ result = [pscustomobject]@{ exceptionDetails = @{ text = 'boom' } } } }
    try { $null = Test-Caller } catch {}
    Assert-Case ($script:unblocks.Count -eq 0) 'page-side JS exceptions do not trigger the unblock'
}

Write-Host "Test-CdpPageUnblock: $script:checks checks passed"
