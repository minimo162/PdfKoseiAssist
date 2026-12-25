# Copilot は bridge、DropReview の独立窓だけはローカル CDP を使う。
. "$PSScriptRoot\..\copilot-bridge\CopilotBridgeClient.ps1"
# BridgeCommon が有効にした StrictMode をアプリの既存スコープへ持ち込まない。
Set-StrictMode -Off
$script:KoseiBridgeState=[hashtable]::Synchronized(@{})
$script:KoseiCdpNextId = 41000
$script:KoseiPageCheckFieldPriority = @('pages_checked','checked_pages','checked_page_summaries')
# PowerShell 5.1 でも例外の文字列を壊さずに、worker/ReviewJob 間で
# 再試行可能な失敗種別を渡すための小さな typed-failure helper。
function New-KoseiFailureException {
    param(
        [Parameter(Mandatory=$true)][string]$Message,
        [Parameter(Mandatory=$true)][string]$Kind,
        [System.Exception]$InnerException = $null
    )
    $exception = if ($null -ne $InnerException) { New-Object System.Exception($Message, $InnerException) } else { New-Object System.Exception($Message) }
    $exception.Data['KoseiFailureKind'] = $Kind
    return $exception
}

# Edge との CDP 接続そのものが壊れた（ソケット切断・応答なし・ターゲット消失・ページ遷移で文脈消滅）ことを示す種別。
# ReviewJob はこの種別だけをページ復旧つきで再試行する。ページ側JSの例外や送信先検査の失敗は含めない。
$script:KoseiCdpTransportKinds = @('cdp_transport', 'cdp_reconnect_required')
$script:KoseiCdpTransportPattern = 'CDP|WebSocket|Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id|No target with given id|Target closed|Session closed|ウィンドウが閉じられた'

# 例外（ErrorRecord / Exception）を CDP 接続障害として扱うべきか判定し、種別を返す。該当しなければ空文字。
# 種別付き例外はその種別を優先する（cdp_transport / cdp_reconnect_required 以外の種別なら空）。
# 種別の無い例外は、既存の生の CDP 例外文から判定する。
function Get-KoseiCdpFailureKind {
    param([AllowNull()]$ErrorRecord)
    $exception = $ErrorRecord
    if ($ErrorRecord -is [System.Management.Automation.ErrorRecord]) { $exception = $ErrorRecord.Exception }
    if ($null -eq $exception) { return '' }
    if ($exception -is [System.OperationCanceledException]) { return '' }
    $walk = $exception
    while ($null -ne $walk) {
        try {
            if ($null -ne $walk.Data -and $walk.Data.Contains('KoseiFailureKind')) {
                $kind = [string]$walk.Data['KoseiFailureKind']
                if ($script:KoseiCdpTransportKinds -contains $kind) { return $kind }
                return ''
            }
        } catch {}
        $walk = $walk.InnerException
    }
    $message = [string]$exception.Message
    if ($message -like 'JavaScript evaluation failed*') { return '' }
    if ($message -match $script:KoseiCdpTransportPattern) { return 'cdp_transport' }
    return ''
}
# ---------------------------------------------------------------------
# Edge / DevTools
# ---------------------------------------------------------------------
function Get-KoseiEdgePath {
    $roots = @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA) | Where-Object { $_ }
    foreach ($root in $roots) {
        $p = Join-Path $root 'Microsoft\Edge\Application\msedge.exe'
        if (Test-Path -LiteralPath $p) { return $p }
    }
    $cmd = Get-Command 'msedge.exe' -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw 'Microsoft Edge が見つかりません。Edge をインストールするか、PATH に msedge.exe を追加してください。'
}

function Test-KoseiDevTools {
    param([int]$Port)
    try {
        $null = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
        return $true
    } catch { return $false }
}

function Wait-KoseiDevTools {
    param([int]$Port, [int]$TimeoutSeconds = 30)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-KoseiDevTools -Port $Port) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Get-KoseiEdgeProfileDir {
    $override = [Environment]::GetEnvironmentVariable('PDF_KOSEI_EDGE_PROFILE_DIR')
    if (![string]::IsNullOrWhiteSpace($override)) { return [IO.Path]::GetFullPath($override) }
    return (Get-KoseiSubDir 'edge-profile')
}

function Start-KoseiCopilotEdge {
    param([Parameter(Mandatory=$true)]$Settings)
    $port = [int]$Settings.cdp_port
    $url='about:blank'
    if (Test-KoseiDevTools -Port $port) { return }
    $edge=Get-KoseiEdgePath
    $userData=Get-KoseiSubDir 'drop-edge-profile'
    $args = @(
        "--remote-debugging-port=$port",
        '--remote-debugging-address=127.0.0.1',
        ('--user-data-dir="{0}"' -f $userData),
        '--no-first-run',
        # この専用プロファイルは Windows のアカウントで自動的にサインインされることがある。同期を許すと、
        # ふだんの Edge の拡張機能・タブが入り込み、「同期しています」の知らせが Copilot の画面をふさぐ（実機で確認）。
        # サインイン（M365 へのシングルサインオン）はそのままにして、同期だけを止める。
        '--disable-sync',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-features=CalculateNativeWinOcclusion,msEdgeTranslate'
    )
    $display = 'minimized'; try { $display = [string]$Settings.browser_display_mode } catch {}
    if ($display -notin @('foreground','offscreen')) { $display = 'minimized' }
    if ($display -in @('minimized','offscreen')) { $args += '--window-position=-32000,-32000'; $args += '--window-size=1280,900' }
    $args += $url
    Write-KoseiLog "Edge起動$(if($display -eq 'minimized'){'(画面外)'}else{''}): port=$port profile=$userData display=$display" 'INFO'
    try {
        if ($display -eq 'offscreen') { Start-Process -FilePath $edge -ArgumentList $args -WindowStyle Hidden | Out-Null }
        elseif ($display -eq 'minimized') { Start-Process -FilePath $edge -ArgumentList $args -WindowStyle Minimized | Out-Null }
        else { Start-Process -FilePath $edge -ArgumentList $args | Out-Null }
    } catch {
        if($display -ne 'minimized'){throw}
        Write-KoseiLog ("Edge画面外起動に失敗。引数なし最小化へフォールバック: "+$_.Exception.Message) 'WARN'
        $fallbackArgs=@($args|Where-Object{$_ -notlike '--window-position=*' -and $_ -notlike '--window-size=*'})
        Start-Process -FilePath $edge -ArgumentList $fallbackArgs -WindowStyle Minimized | Out-Null
    }
    if (!(Wait-KoseiDevTools -Port $port -TimeoutSeconds 30)) {
        throw "Edge DevTools Protocol が起動しませんでした。Port=$port。この専用プロファイルの既存Edgeウィンドウをすべて閉じてから再実行してください。"
    }
}
function Get-KoseiDropEdgeProcess {
    # 「送る」専用の Edge の本体だけを返す。ポートと専用プロファイルの両方が起動引数に一致するものに限り、
    # 利用者のふだんの Edge や、bridge など別プロファイルの Edge は対象にしない。
    param([int]$Port,[string]$ProfileDir)
    $portArg='(?:^|\s)"?--remote-debugging-port='+$Port+'"?(?:\s|$)'
    $profileArg='(?:^|\s)"?--user-data-dir="?'+[regex]::Escape($ProfileDir)+'"?(?:\s|$)'
    return @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction Stop | Where-Object {
        $_.CommandLine -match $portArg -and $_.CommandLine -match $profileArg -and $_.CommandLine -notmatch '\s--type='
    })
}

function Close-KoseiDropEdge {
    # 「送る」専用の Edge に終了を頼み、終了を待つ相手（本体のプロセス）を返す。窓は1秒ほどで消える。
    param(
        [Parameter(Mandatory=$true)]$Settings,
        # 今回起動した Edge ではないとき: 空の画面しか残っていない場合（前回の閉じ残し）だけ閉じる。
        [switch]$OnlyIfBlank,
        [string]$ClosedTargetId=''
    )
    $port=[int]$Settings.cdp_port
    $found=@(Get-KoseiDropEdgeProcess -Port $port -ProfileDir (Get-KoseiSubDir 'drop-edge-profile'))
    # 番号の使い回しで別のプロセスを止めないよう、確かめた時点のハンドルを持ち続ける。
    $owned=@(foreach ($item in $found) { try { $process=[Diagnostics.Process]::GetProcessById([int]$item.ProcessId);$null=$process.Handle;if (!$process.HasExited) { $process } } catch {} })
    if (!$owned.Count) { return }
    if ($OnlyIfBlank) {
        $inUse=@(Get-KoseiCdpTargets -Port $port | Where-Object { $_.type -eq 'page' -and $_.id -ne $ClosedTargetId -and $_.url -notin 'about:blank','edge://newtab/' })
        if ($inUse.Count) { return }
    }
    try {
        $browser=Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 3
        $null=Invoke-KoseiCdpMethod -WebSocketUrl ([string]$browser.webSocketDebuggerUrl) -Method 'Browser.close' -TimeoutSeconds 5
    } catch {} # 応答を返す前に閉じることがある。閉じたかどうかは、プロセスの終了で決める。
    return $owned
}

function Wait-KoseiDropEdgeExit {
    # 本体の終了を待つ（実測4〜11秒、高負荷時は20秒ほど）。自分から終わらないときだけ強制終了する。すべて終われば $true。
    param([Diagnostics.Process[]]$Process=@(),[int]$TimeoutSeconds=15)
    $deadline=(Get-Date).AddSeconds($TimeoutSeconds);$ok=$true
    foreach ($item in $Process) {
        try {
            # 高負荷だと、終了済み（終了コードあり・ハンドル0）のまま Windows の後始末だけが長引くことがある。HasExited ならもう動いていない。
            if (!$item.WaitForExit([int][Math]::Max(0,($deadline-(Get-Date)).TotalMilliseconds)) -and !$item.HasExited) {
                Write-KoseiLog "drop Edge pid=$($item.Id) did not exit by itself; stopping it" 'WARN'
                # 終了処理に入ったプロセスは「アクセス拒否」になる。止まったかどうかは、このあとの待ちで決める。
                try { $item.Kill() } catch { Write-KoseiLog "drop Edge stop request: $($_.Exception.Message)" 'WARN' }
                if (!$item.WaitForExit(10000) -and !$item.HasExited) { $ok=$false }
            }
        } finally { $item.Dispose() }
    }
    return $ok
}

function Get-KoseiCdpTargets {
    param([int]$Port)
    $raw = $null
    try { $raw = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$Port/json" -TimeoutSec 5 } catch { return @() }
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($item in @($raw)) {
        if ($null -eq $item) { continue }
        if ($item -is [System.Array]) {
            foreach ($inner in $item) { if ($null -ne $inner) { $out.Add($inner) } }
        } else {
            $out.Add($item)
        }
    }
    return $out.ToArray()
}

function Receive-KoseiWsMessage {
    param([Parameter(Mandatory=$true)]$WebSocket, [int]$TimeoutSeconds = 30)
    $buffer = New-Object byte[] 65536
    $ms = New-Object System.IO.MemoryStream
    $cts = [System.Threading.CancellationTokenSource]::new()
    $cts.CancelAfter([TimeSpan]::FromSeconds([Math]::Max(1, $TimeoutSeconds)))
    try {
        do {
            $seg = [ArraySegment[byte]]::new($buffer)
            $res = $WebSocket.ReceiveAsync($seg, $cts.Token).GetAwaiter().GetResult()
            if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
                throw (New-KoseiFailureException -Kind 'cdp_transport' -Message 'CDP WebSocketが閉じられました（Edgeのページが閉じられたか、再読み込みされた可能性があります）。')
            }
            if ($res.Count -gt 0) { $ms.Write($buffer, 0, $res.Count) }
        } while (-not $res.EndOfMessage)
        return [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
    } catch {
        # 受信の取り消しは .NET の ClientWebSocket を Aborted にする。呼び出し側は
        # $null（＝時間切れ）を受けたら、このソケットで受信を続けてはいけない。
        if ($cts.IsCancellationRequested) { return $null }
        if ((Get-KoseiCdpFailureKind -ErrorRecord $_) -eq 'cdp_transport' -and $_.Exception.Data.Contains('KoseiFailureKind')) { throw }
        throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ("CDP WebSocket受信失敗: " + $_.Exception.Message) -InnerException $_.Exception)
    } finally {
        try { $cts.Dispose() } catch {}
        try { $ms.Dispose() } catch {}
    }
}

function Connect-KoseiWebSocket {
    param([Parameter(Mandatory=$true)][string]$WebSocketUrl, [int]$TimeoutSeconds = 15)
    $ws = [System.Net.WebSockets.ClientWebSocket]::new()
    $cts = [System.Threading.CancellationTokenSource]::new()
    $cts.CancelAfter([TimeSpan]::FromSeconds($TimeoutSeconds))
    try { $null = $ws.ConnectAsync([Uri]$WebSocketUrl, $cts.Token).GetAwaiter().GetResult() }
    catch {
        try { $ws.Dispose() } catch {}
        throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ("CDP WebSocketに接続できません（Edgeが終了したか、ページが閉じられた可能性があります）: " + $_.Exception.Message) -InnerException $_.Exception)
    }
    finally { $cts.Dispose() }
    return $ws
}

# 要求を1つ送り、その id を返す（応答は待たない）。
function Send-KoseiCdpRequest {
    param(
        [Parameter(Mandatory=$true)]$WebSocket,
        [Parameter(Mandatory=$true)][string]$Method,
        [hashtable]$Params = @{}
    )
    $reqId = $script:KoseiCdpNextId
    $script:KoseiCdpNextId = $script:KoseiCdpNextId + 1
    $payload = @{ id = $reqId; method = $Method; params = $Params } | ConvertTo-Json -Depth 30 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $seg = [ArraySegment[byte]]::new($bytes)
    # 状態確認を先に行う。切断済みソケットで CancellationTokenSource を作ってから投げると、Dispose されずに漏れる。
    if ([string]$WebSocket.State -ne 'Open') {
        throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ("CDP WebSocketが使えない状態です（state=" + [string]$WebSocket.State + "）: " + $Method))
    }
    $sendCts = [System.Threading.CancellationTokenSource]::new()
    $sendCts.CancelAfter([TimeSpan]::FromSeconds(15))
    try { $null = $WebSocket.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $sendCts.Token).GetAwaiter().GetResult() }
    catch { throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ("CDP WebSocket送信失敗: " + $Method + ": " + $_.Exception.Message) -InnerException $_.Exception) }
    finally { $sendCts.Dispose() }
    return $reqId
}

function Invoke-KoseiCdpOnSocket {
    param(
        [Parameter(Mandatory=$true)]$WebSocket,
        [Parameter(Mandatory=$true)][string]$Method,
        [hashtable]$Params = @{},
        [int]$TimeoutSeconds = 30,
        # 応答を待つ間に届いたイベント（id の無い通知）を受け取る。Invoke-KoseiCdpNavigate のダイアログ処理用。
        [scriptblock]$OnEvent = $null
    )
    $reqId = Send-KoseiCdpRequest -WebSocket $WebSocket -Method $Method -Params $Params
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $remaining = [int][Math]::Max(1, [Math]::Ceiling(($deadline - (Get-Date)).TotalSeconds))
        $message = Receive-KoseiWsMessage -WebSocket $WebSocket -TimeoutSeconds $remaining
        # $null は受信の時間切れ。取り消されたソケットは Aborted になっており、続けて受信すると
        # 「invalid state ('Aborted')」という紛らわしい失敗になるので、ここで時間切れとして止める。
        if ($null -eq $message) { break }
        if ([string]::IsNullOrWhiteSpace($message)) { continue }
        $obj = $null
        try { $obj = $message | ConvertFrom-Json } catch { continue }
        if ($obj -and ($obj.PSObject.Properties.Name -contains 'id') -and $obj.id -eq $reqId) { return $obj }
        if ($OnEvent -and $obj -and ($obj.PSObject.Properties.Name -contains 'method') -and -not ($obj.PSObject.Properties.Name -contains 'id')) { & $OnEvent $obj }
    }
    throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ("CDP応答タイムアウト（" + $TimeoutSeconds + "秒）: " + $Method))
}

function Invoke-KoseiCdpMethod {
    # 単発CDPメソッド（接続使い捨て。DOM操作の連続には使わないこと=規約3）
    param(
        [Parameter(Mandatory=$true)][string]$WebSocketUrl,
        [Parameter(Mandatory=$true)][string]$Method,
        [hashtable]$Params = @{},
        [int]$TimeoutSeconds = 30
    )
    $ws = Connect-KoseiWebSocket -WebSocketUrl $WebSocketUrl
    try {
        return (Invoke-KoseiCdpOnSocket -WebSocket $ws -Method $Method -Params $Params -TimeoutSeconds $TimeoutSeconds)
    } finally {
        try { $ws.Dispose() } catch {}
    }
}
function Invoke-KoseiCdpEval {
    param(
        [Parameter(Mandatory=$true)][string]$WebSocketUrl,
        [Parameter(Mandatory=$true)][string]$Expression,
        [int]$TimeoutSeconds = 30
    )
    try {
        $resp = Invoke-KoseiCdpMethod -WebSocketUrl $WebSocketUrl -Method 'Runtime.evaluate' -Params @{
            expression    = $Expression
            awaitPromise  = $true
            returnByValue = $true
            userGesture   = $true
        } -TimeoutSeconds $TimeoutSeconds
    } catch {
        $evalError = $_
        # 応答が来ないのは、ページのダイアログ・凍結で止まっているせいかもしれない。
        # 外せるものを外してから元の例外を投げる（やり直すかどうかは呼び出し側が決める）。
        if (Test-KoseiCdpResponseTimeout -ErrorRecord $evalError) {
            $caller = ''
            try { $caller = [string]@(Get-PSCallStack)[1].Command } catch {}
            try { $null = Invoke-KoseiCdpPageUnblock -WebSocketUrl $WebSocketUrl -Caller $caller } catch {}
        }
        throw $evalError
    }
    if ($resp.error) {
        # CDPプロトコルのエラー（ページ遷移で実行文脈が消えた、ターゲットが閉じた等）。ページ側JSの例外とは区別する。
        throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ('CDPエラー: ' + ($resp.error | ConvertTo-Json -Compress)))
    }
    if ($resp.result.exceptionDetails) {
        throw ('JavaScript evaluation failed: ' + ($resp.result.exceptionDetails | ConvertTo-Json -Depth 20 -Compress))
    }
    return $resp.result.result.value
}

# 例外が「CDP応答タイムアウト」（要求は送れたが期限内に応答が無い）かどうか。
# 文言で見るのは、種別付き例外（PR #233 の cdp_transport）でも生の文字列例外でも同じに扱うため。
function Test-KoseiCdpResponseTimeout {
    param([AllowNull()]$ErrorRecord)
    $exception = $ErrorRecord
    if ($ErrorRecord -is [System.Management.Automation.ErrorRecord]) { $exception = $ErrorRecord.Exception }
    while ($null -ne $exception) {
        if ([string]$exception.Message -like '*CDP応答タイムアウト*') { return $true }
        $exception = $exception.InnerException
    }
    return $false
}

# Runtime.evaluate が応答しないページを、ブラウザ側の操作だけで動ける状態へ戻す。
#
# ⚠️ #236 は「ページが一時的にふさがっているだけ」とみて1回やり直したが、それでは戻らない止まり方がある。
#    - JavaScript のダイアログ（Page.navigate 時の「このサイトを離れますか?」など）が出ていると、
#      閉じられるまでページの JS はすべて止まり、何度やり直しても Runtime.evaluate は返らない。
#      依頼文の入力やクリックで利用者操作の扱いになっているので、Copilot の beforeunload は出得る。
#    - 最小化・裏に回った窓は、Edge のスリープ中のタブ・省電力で凍結されることがあり、凍結中も返らない。
#    どちらもレンダラーではなくブラウザ側で処理される CDP メソッドで外せる（ページが止まっていても応答する）。
#      Page.handleJavaScriptDialog  … 出ているダイアログを閉じる（出ていなければエラーが返るだけ）
#        ⚠️ 実測では、開いた時に Page.enable していた接続でないと閉じられない（"No dialog is showing"）。
#      Page.setWebLifecycleState     … 凍結を解く
#    そのあと短い式で応答を確かめ、結果を必ずログへ残す（実機ログが無いまま推測で直すのを繰り返さないため）。
# ⚠️ ここでは Invoke-KoseiCdpEval を呼ばない（タイムアウト時にここへ戻ってきて入れ子になる）。
# ⚠️ 回答待機のように何度も失敗し得る呼び出しで毎回払うと遅くなるので、同じページには30秒に1回まで。
$script:KoseiCdpUnblockIntervalSeconds = 30
$script:KoseiCdpUnblockLastAt = @{}
function Invoke-KoseiCdpPageUnblock {
    param(
        [Parameter(Mandatory=$true)][string]$WebSocketUrl,
        [string]$Caller = '',
        [int]$StepTimeoutSeconds = 5
    )
    $now = Get-Date
    $last = $script:KoseiCdpUnblockLastAt[$WebSocketUrl]
    if ($null -ne $last -and ($now - [datetime]$last).TotalSeconds -lt $script:KoseiCdpUnblockIntervalSeconds) {
        return [pscustomobject]@{ skipped = $true; dialog = ''; lifecycle = ''; probe = '' }
    }
    $script:KoseiCdpUnblockLastAt[$WebSocketUrl] = $now
    $result = [pscustomobject]@{ skipped = $false; dialog = 'unknown'; lifecycle = 'unknown'; probe = 'unknown' }
    $ws = $null
    try {
        $ws = Connect-KoseiWebSocket -WebSocketUrl $WebSocketUrl -TimeoutSeconds $StepTimeoutSeconds
        try {
            $r = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Page.handleJavaScriptDialog' -Params @{ accept = $true } -TimeoutSeconds $StepTimeoutSeconds
            # ⚠️ 'not-reported' は「ダイアログが無い」ではない。開いた時に Page.enable していなかった接続には
            #    ダイアログが通知されず、ここからは閉じられない（Invoke-KoseiCdpNavigate の実測）。
            $result.dialog = if ($r.error) { 'not-reported' } else { 'dismissed' }
        } catch { $result.dialog = 'no-response' }
        try {
            $r = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Page.setWebLifecycleState' -Params @{ state = 'active' } -TimeoutSeconds $StepTimeoutSeconds
            $result.lifecycle = if ($r.error) { 'error' } else { 'active' }
        } catch { $result.lifecycle = 'no-response' }
        try {
            $r = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Runtime.evaluate' -Params @{ expression = '1'; returnByValue = $true } -TimeoutSeconds $StepTimeoutSeconds
            $result.probe = if ($r.error) { 'error' } else { 'responsive' }
        } catch { $result.probe = 'busy' }
    } catch {
        $result.probe = 'connect-failed'
    } finally {
        if ($null -ne $ws) { try { $ws.Dispose() } catch {} }
    }
    Write-KoseiLog ("CDP応答タイムアウトの診断 caller=$Caller dialog=$($result.dialog) lifecycle=$($result.lifecycle) probe=$($result.probe)") 'WARN'
    return $result
}

function Test-KoseiTrustedCopilotUrl {
    param([AllowNull()][string]$Url,[Parameter(Mandatory=$true)]$Settings)
    try {
        $null=Get-BridgeOrigin $Url
        $null=Get-BridgeOrigin ([string]$Settings.copilot_url)
        return $true
    } catch { return $false }
}

function Assert-KoseiWorkEndpoint($Settings) {
    if (!(Test-KoseiTrustedCopilotUrl $Settings.copilot_url $Settings)) {
        throw (New-KoseiFailureException -Kind 'untrusted_origin' -Message '業務版 Microsoft 365 Copilot の URL を確認してください。')
    }
}

function Get-KoseiBridgeConnection($Settings,$BridgeState=$script:KoseiBridgeState) {
    Assert-KoseiWorkEndpoint $Settings
    # warmup と手動 signin は別 runspace から同じ lease を取得する。
    [Threading.Monitor]::Enter($BridgeState.SyncRoot)
    try {
        $current=$BridgeState.Connection
        if ($current -and !(Test-BridgeProcess $current.pid $current.startTimeUtc)) {
            $BridgeState.Connection=$null
        }
        if (!$BridgeState.Connection) {
            if ($env:PDF_KOSEI_VERIFY_MODE -eq 'fast' -and $env:PDF_KOSEI_BRIDGE_TRANSPORT -ne 'mock') { throw 'Fast verification requires bridge mock.' }
            $transport=if ($env:PDF_KOSEI_BRIDGE_TRANSPORT -eq 'mock') { 'mock' } else { 'cdp' }
            $BridgeState.Connection=Connect-CopilotBridge -ClientName PdfKoseiAssist -StateDir (Get-KoseiSubDir 'copilot-bridge') -EdgeProfileDir (Get-KoseiEdgeProfileDir) -PoolSize 1 -Transport $transport
        }
        return $BridgeState.Connection
    } finally { [Threading.Monitor]::Exit($BridgeState.SyncRoot) }
}

function Close-KoseiBridgeConnection {
    $conn=$script:KoseiBridgeState.Connection
    if (!$conn) { return }
    $pending=$script:KoseiBridgeState.Signin
    if ($pending) {
        if ($pending.Async.IsCompleted) {
            try { Complete-KoseiSignin } catch { Write-KoseiLog $_.Exception.Message 'WARN' }
        } else { $null=$pending.Shell.BeginStop($null,$null) }
    }
    $script:KoseiBridgeState.Connection=$null
    $script:KoseiBridgeState.Page=$null
    if (!(Test-BridgeProcess $conn.pid $conn.startTimeUtc)) { return }
    try { Disconnect-CopilotBridge $conn }
    finally {
        if ($conn.owned) {
            # 非常駐ホストは最後の release だけでも終了する。
            try {
                $health=Invoke-BridgeHttp $conn GET health
                if ($health.leases -eq 0) { $null=Invoke-BridgeHttp $conn POST shutdown @{} }
            }
            catch {
                # 確認の直後に別の接続が入った場合、ホストは残す。
                if ($_.Exception.Data['BridgeErrorCode'] -ne 'active_leases' -and (Test-BridgeProcess $conn.pid $conn.startTimeUtc)) {
                    Wait-Process -Id $conn.pid -Timeout 10 -ErrorAction SilentlyContinue
                    if (Test-BridgeProcess $conn.pid $conn.startTimeUtc) { throw }
                }
            }
        }
    }
}

function New-KoseiCopilotWorkerPages {
    param([Parameter(Mandatory=$true)]$Settings,[Parameter(Mandatory=$true)][int]$Count,[int]$ReadyTimeoutSeconds=180)
    if ($Count -lt 1) { throw 'ワーカー数は1以上にしてください。' }
    $conn=Get-KoseiBridgeConnection $Settings
    for ($i=0;$i -lt $Count;$i++) {
        @{Connection=$conn;SessionId=$null;BridgeState=$script:KoseiBridgeState}
    }
}

function Close-KoseiCopilotWorkerPages {
    param([Parameter(Mandatory=$true)]$Settings,$Pages)
    try {
        foreach ($item in $Pages) {
            if ($item.SessionId -and (Test-BridgeProcess $item.Connection.pid $item.Connection.startTimeUtc)) { Remove-KoseiBridgeSession $item }
        }
    } finally { Close-KoseiBridgeConnection }
}

function Remove-KoseiBridgeSession($Page) {
    try { $null=Remove-CopilotBridgeSession $Page.Connection $Page.SessionId }
    catch { if ($_.Exception.Message -ne 'Bridge HTTP 404') { throw } }
    $Page.SessionId=$null
}

function Release-KoseiBridgeSlotForSignin($Page) {
    if ($Page -and $Page.SessionId) {
        try { Remove-KoseiBridgeSession $Page }
        catch {
            $Page.SessionId=$null
            Write-KoseiLog ('サインイン待ちの会話を閉じられませんでした: '+$_.Exception.Message) 'WARN'
        }
    }
    Write-KoseiWarmupStatus -State 'signin_required' -Detail 'Edgeでサインインしてください'
}

function Connect-KoseiWorkerPage($Settings,$Page) {
    # Worker runspaces must renew the lease held by the parent that closes the pages.
    $Page.Connection=Get-KoseiBridgeConnection $Settings $Page.BridgeState
    $Page.SessionId=$null
}

function Restore-KoseiCopilotPage {
    param([Parameter(Mandatory=$true)]$Settings,$Page=$null,[int]$ReadyTimeoutSeconds=180)
    if (!$Page) { $Page=$script:KoseiBridgeState.Page }
    if ($Page -and !(Test-BridgeProcess $Page.Connection.pid $Page.Connection.startTimeUtc)) {
        Connect-KoseiWorkerPage $Settings $Page
        return [pscustomobject]@{page=$Page;replaced=$true;reason='reconnected'}
    }
    if ($Page -and $Page.SessionId) {
        try {
            $session=Get-CopilotBridgeSession $Page.Connection $Page.SessionId
            if ($session.leaseId -eq $Page.Connection.leaseId) {
                return [pscustomobject]@{page=$Page;replaced=$false;reason='session-active'}
            }
        } catch {
            if ($_.Exception.Message -eq 'host_unavailable') {
                Connect-KoseiWorkerPage $Settings $Page
                return [pscustomobject]@{page=$Page;replaced=$true;reason='reconnected'}
            }
            if ($_.Exception.Message -ne 'Bridge HTTP 404') { throw }
        }
        $Page.SessionId=$null
    }
    # 再添付は ReviewJob の New で行う。空の会話に追撃だけを送らない。
    return [pscustomobject]@{page=$Page;replaced=$false;reason='resolve-on-next-request'}
}

function Show-KoseiCopilotEdgeWindow {
    param([Parameter(Mandatory=$true)]$Settings)
    $conn=Get-KoseiBridgeConnection $Settings
    $pending=$script:KoseiBridgeState.Signin
    if ($pending -and !$pending.Async.IsCompleted) { return $true }
    if ($pending) { Complete-KoseiSignin }
    $ps=[powershell]::Create()
    $null=$ps.AddScript({
        param($Root,$Connection)
        $ErrorActionPreference='Stop'
        . "$Root\copilot-bridge\CopilotBridgeClient.ps1"
        Invoke-CopilotBridgeSignin $Connection
    }).AddArgument((Get-KoseiRoot)).AddArgument($conn)
    $script:KoseiBridgeState.Signin=@{Shell=$ps;Async=$ps.BeginInvoke()}
    return $true
}

function Complete-KoseiSignin {
    $pending=$script:KoseiBridgeState.Signin
    if (!$pending) { return }
    try {
        $result=$pending.Shell.EndInvoke($pending.Async)
        if (!$result[0].ok) { throw 'Copilot サインインに失敗しました。' }
        if ($script:KoseiBridgeState.PublishSignin) { Write-KoseiWarmupStatus -State ready }
    } finally {
        $pending.Shell.Dispose()
        $script:KoseiBridgeState.Signin=$null
    }
}

function New-KoseiCancelledRequestResult {
    param([bool]$Sent = $false)
    Write-KoseiLog ("依頼を中止 sent=" + $Sent.ToString().ToLowerInvariant()) 'INFO'
    return [pscustomobject]@{ ok=$false; completedBy='cancelled'; elapsedMs=0; sent=$Sent;
        warning=$(if ($Sent) { '依頼は送信済みです。回答待機を中止しました。' } else { '' }) }
}

# 自動では進められない画面状態の利用者向け案内。
function Get-KoseiBlockingStateMessage {
    param([string]$Kind)
    switch ($Kind) {
        'security_check_required' { return 'Copilotでセキュリティ確認（ロボットでないことの確認など）が表示されています。[Copilot画面を表示]から確認を済ませて、再実行してください。' }
        default { return ('Copilot画面が操作できない状態です（' + $Kind + '）。[Copilot画面を表示]で状態を確認して、再実行してください。') }
    }
}

# ---------------------------------------------------------------------
# 回答JSON抽出（波括弧スキャン。文字列・エスケープを考慮）
# ---------------------------------------------------------------------
function Get-KoseiJsonObjectCandidates {
    param([AllowNull()][string]$Text)
    $out = New-Object System.Collections.Generic.List[string]
    if ([string]::IsNullOrEmpty($Text)) { return $out.ToArray() }
    $len = $Text.Length
    $i = 0
    while ($i -lt $len) {
        if ($Text[$i] -ne '{') { $i++; continue }
        $depth = 0
        $inStr = $false
        $esc = $false
        $start = $i
        $j = $i
        while ($j -lt $len) {
            $c = $Text[$j]
            if ($inStr) {
                if ($esc) { $esc = $false }
                elseif ($c -eq '\') { $esc = $true }
                elseif ($c -eq '"') { $inStr = $false }
            } else {
                if ($c -eq '"') { $inStr = $true }
                elseif ($c -eq '{') { $depth++ }
                elseif ($c -eq '}') {
                    $depth--
                    if ($depth -eq 0) {
                        $out.Add($Text.Substring($start, $j - $start + 1))
                        break
                    }
                }
            }
            $j++
        }
        if ($depth -eq 0 -and $j -lt $len) { $i = $j + 1 } else { $i = $start + 1 }
    }
    return $out.ToArray()
}

# DOM側で長い応答が後端ごと切り詰められた場合の保険。文字列・括弧の走査状態から
# 安全な切断点を求め、未閉鎖の文字列・配列・オブジェクトを閉じまで補う。
# 切り詰められていない（括弧が釣り合う）入力は変更せず $null を返す。
function Repair-KoseiTruncatedJsonTail {
    param([AllowNull()][string]$Text)
    $s = [string]$Text
    if ([string]::IsNullOrWhiteSpace($s)) { return $null }
    $inString = $false; $escape = $false
    $stack = New-Object System.Collections.Generic.List[char]
    # 切断点候補: 位置と、その時点の未閉鎖括弧列。末尾側から順に試す。
    # 直前の `,` / `{` / `[` も候補に入れる。キーの閉じ引用だけを候補にすると、
    # `"checked_pages_all":fal` のように末尾スカラー内で切れた応答が
    # `"checked_pages_all"}` になって全体が無効になり、findings が完全でも
    # 無駄な再試行に流れる (#131)。
    $safePoints = New-Object System.Collections.Generic.List[object]
    $addSafe = { param($index) $safePoints.Add([pscustomobject]@{ index = $index; stack = (-join $stack.ToArray()) }) }
    $len = $s.Length
    for ($i = 0; $i -lt $len; $i++) {
        $c = $s[$i]
        if ($inString) {
            if ($escape) { $escape = $false }
            elseif ($c -eq '\') { $escape = $true }
            elseif ($c -eq '"') { $inString = $false; & $addSafe $i }
        } else {
            if ($c -eq '"') { $inString = $true }
            elseif ($c -eq '{' -or $c -eq '[') { $stack.Add($c); & $addSafe $i }
            elseif ($c -eq '}' -or $c -eq ']') { if ($stack.Count -gt 0) { $stack.RemoveAt($stack.Count - 1) }; & $addSafe $i }
            elseif ($c -eq ',') { & $addSafe $i }
        }
    }
    if (-not $inString -and $stack.Count -eq 0) { return $null }
    $closeWith = {
        param([string]$cut, [string]$open)
        for ($k = $open.Length - 1; $k -ge 0; $k--) {
            $cut += $(if ($open[$k] -eq '{') { '}' } else { ']' })
        }
        return $cut
    }
    $candidates = New-Object System.Collections.Generic.List[object]
    if ($inString) {
        # 値やキーの文字列の途中で切れた場合は、その文字列を閉じてから残りを閉じる。
        # 文字列中に生の改行が含まれる場合はパースに失敗するが、従来の全滅より良い。
        $body = if ($escape) { $s.Substring(0, $len - 1) } else { $s }
        $candidates.Add([pscustomobject]@{ text = (& $closeWith ($body + '"') (-join $stack.ToArray())); depth = $stack.Count })
    }
    # 末尾の切断点は常に試す。それより前へ遡るのはルート直下（未閉鎖が1つ以下）の点だけ。
    # findings 要素の内側で手前の , に戻ると、途中までの finding を完成扱いで残してしまうので、
    # そこは従来どおり Repair-KoseiTruncatedFindingsArray（要素を捨てる）に任せる。
    $tried = 0
    for ($k = $safePoints.Count - 1; $k -ge 0 -and $tried -lt 8; $k--) {
        $point = $safePoints[$k]
        $pointDepth = ([string]$point.stack).Length
        if ($k -lt ($safePoints.Count - 1) -and $pointDepth -gt 1) { break }
        $candidates.Add([pscustomobject]@{ text = (& $closeWith ($s.Substring(0, $point.index + 1)) ([string]$point.stack)); depth = $pointDepth })
        $tried++
    }
    if (-not $candidates.Count) { return $null }
    foreach ($candidate in $candidates) {
        $probe = [regex]::Replace([string]$candidate.text, ',\s*([}\]])', '$1')
        try { $null = $probe | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        # depth>1 はルート直下の配列/オブジェクト（findings など）の内側で切れている。
        return [pscustomobject]@{ text = [string]$candidate.text; nested = ([int]$candidate.depth -gt 1) }
    }
    # どの候補も有効でない場合は従来どおり末尾側の候補を返し、後段の findings 修復に委ねる。
    $first = $candidates[0]
    return [pscustomobject]@{ text = [string]$first.text; nested = ([int]$first.depth -gt 1) }
}

# findings 配列の最後の要素が `"reason":` の直後など、値を補えない位置で切れた場合は、
# 完成済みの finding だけを残して配列とルートを閉じる。checked_pages は保持する。
function Repair-KoseiTruncatedFindingsArray {
    param([AllowNull()][string]$Text)
    $s = [string]$Text
    $match = [regex]::Match($s, '"findings"\s*:\s*\[')
    if (-not $match.Success) { return $null }
    $arrayStart = $match.Index + $match.Length
    $complete = New-Object System.Collections.Generic.List[string]
    $inString = $false; $escape = $false; $depth = 0; $objectStart = -1; $closedArray = $false
    for ($i = $arrayStart; $i -lt $s.Length; $i++) {
        $c = $s[$i]
        if ($inString) {
            if ($escape) { $escape = $false }
            elseif ($c -eq '\') { $escape = $true }
            elseif ($c -eq '"') { $inString = $false }
            continue
        }
        if ($c -eq '"') { $inString = $true; continue }
        if ($c -eq '{') { if ($depth -eq 0) { $objectStart = $i }; $depth++; continue }
        if ($c -eq '}') {
            if ($depth -gt 0) { $depth-- }
            if ($depth -eq 0 -and $objectStart -ge 0) {
                $candidate = $s.Substring($objectStart, $i - $objectStart + 1)
                try { $null = $candidate | ConvertFrom-Json -ErrorAction Stop; $complete.Add($candidate) } catch {}
                $objectStart = -1
            }
            continue
        }
        if ($c -eq ']' -and $depth -eq 0) { $closedArray = $true; break }
    }
    if ($closedArray) { return $null }
    $prefix = $s.Substring(0, $arrayStart)
    $candidate = $prefix + ($complete -join ',') + ']}'
    try { $null = $candidate | ConvertFrom-Json -ErrorAction Stop; return [pscustomobject]@{ text=$candidate } } catch { return $null }
}

function Repair-KoseiQuotedProse {
    param([AllowNull()][string]$Text)
    # Only repair paired quotes inside known prose values. JSON member/array
    # boundaries remain authoritative; never infer missing keys or page data.
    $s = [string]$Text
    $out = New-Object System.Text.StringBuilder
    $keys = 'issue_summary|reason|note|suggestion|quote|reference_quote|no_findings_reason'
    $header = [regex]('"(?:' + $keys + ')"\s*:\s*"')
    $changed = $false
    $previous = [char]0
    for ($i = 0; $i -lt $s.Length; $i++) {
        $c = $s[$i]
        if ($c -ne '"') {
            [void]$out.Append($c)
            if (-not [char]::IsWhiteSpace($c)) { $previous = $c }
            continue
        }
        $match = $header.Match($s, $i)
        $prose = ($previous -eq '{' -or $previous -eq ',') -and $match.Success -and $match.Index -eq $i
        if ($prose) { [void]$out.Append($match.Value); $i += $match.Length - 1 }
        else { [void]$out.Append($c) }
        $escapedQuotes = 0; $closed = $false
        for ($i++; $i -lt $s.Length; $i++) {
            $c = $s[$i]
            if ($c -eq '\') {
                [void]$out.Append($c)
                if ($i + 1 -lt $s.Length) { $i++; [void]$out.Append($s[$i]) }
                continue
            }
            if ($c -eq '"') {
                $tail = $s.Substring($i + 1)
                # A missing comma/key boundary is not a prose typo. Do not
                # swallow the next member into a repaired reason string.
                if ($prose -and ($tail -match '^\s*:' -or $tail -match '^\s*"[^"\\]*"\s*:')) { return $s }
                if (-not $prose -or $tail -match '^\s*(?:,\s*"[^"\\]*"\s*:|[}\]])' -or [string]::IsNullOrWhiteSpace($tail)) {
                    [void]$out.Append($c); $closed = $true; break
                }
                [void]$out.Append('\'); $escapedQuotes++
            }
            [void]$out.Append($c)
        }
        # Odd/unclosed quotes are ambiguous, so leave the whole input alone.
        if ($prose -and (-not $closed -or $escapedQuotes % 2 -ne 0)) { return $s }
        if ($escapedQuotes -gt 0) { $changed = $true }
        $previous = '"'
    }
    if ($changed) { return $out.ToString() }
    return $s
}

function Remove-KoseiJsonTrailingCommas {
    param([string]$Text)
    # Consume complete strings first, including escaped quotes/backslashes.
    # A comma inside a finding is content, not JSON punctuation.
    return [regex]::Replace($Text, '"(?:\\.|[^"\\])*"|,\s*(?=[}\]])', [System.Text.RegularExpressions.MatchEvaluator]{
        param($m)
        if ($m.Value.StartsWith('"')) { $m.Value } else { '' }
    })
}
function Repair-KoseiJsonText {
    param([AllowNull()][string]$Text)
    $source = [string]$Text
    $fixed = $source
    $fixes = New-Object System.Collections.Generic.List[string]
    $next = Repair-KoseiQuotedProse -Text $fixed
    if ($next -cne $fixed) { $fixed=$next; $fixes.Add('unescaped-prose-quote') }
    # LLMが日本語括弧で始まる文字列値の開始ダブルクォートだけを落とす既知パターンに限定する。
    $keys = 'issue_summary|reason|note|suggestion|quote|reference_quote|no_findings_reason'
    $missingQuotePattern = '((?:"(?:' + $keys + ')"\s*:\s*))([「｢『【])'
    $next = [regex]::Replace($fixed, $missingQuotePattern, '$1"$2')
    if ($next -ne $fixed) { $fixed=$next; $fixes.Add('missing-open-quote') }
    $next = Remove-KoseiJsonTrailingCommas -Text $fixed
    if ($next -ne $fixed) { $fixed=$next; $fixes.Add('trailing-comma') }
    # JSONに無いエスケープを落とす。**\* は JSON では不正**である
    # （許されるのは \" \\ \/ \b \f \n \r \t \uXXXX だけ）。
    #
    # ⚠️ これは**こちらが撒いた種**である。依頼文に「* や _ の直前に \ を付けて」と書いた。
    #    Markdown が星印を食う（*2 が消える）のを避けるためだったが、載せ物は JSON なので、
    #    モデルが素直に従うと \*3 と書かれ、**応答まるごとパースできなくなる**。
    #    実測 2026-08-08: SEC_001_STRUCTURE_R2 の1応答に14箇所。脚注記号を扱う
    #    STRUCTURE 観点だけが落ち続けていたのは、これが理由だった。
    #    しかも Markdown はエスケープを解いていなかった（\*3 のまま届いていた）ので、
    #    \ を落とせば *3 に戻る。**記号は失われない。**
    #
    # ⚠️ `\\*`（エスケープ済みの円記号＋星）を壊さないこと。左から2文字ずつ食う書き方にする。
    #    1文字ずつ見る書き方だと、`\\*` の後ろ半分が `\*` に見えて潰れる。
    $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
        param($m)
        if ($m.Groups[1].Value -match '["\\/bfnrtu]') { $m.Value } else { $m.Groups[1].Value }
    }
    $next = [regex]::Replace($fixed, '\\(.)', $evaluator)
    if ($next -ne $fixed) { $fixed=$next; $fixes.Add('invalid-escape') }
    # 既知の局所修復を先に適用する。先にtruncation判定すると、欠落quoteや不正escapeを
    # 「末尾切断」と誤認して、完成しているfindingまで落としてしまう。
    $closure = Repair-KoseiTruncatedJsonTail -Text $fixed
    if ($null -ne $closure) {
        $closureText = [string]$closure.text
        $closedWithoutTrailingComma = Remove-KoseiJsonTrailingCommas -Text $closureText
        if ($closedWithoutTrailingComma -ne $closureText) {
            $closureText = $closedWithoutTrailingComma
            if (-not $fixes.Contains('trailing-comma')) { $fixes.Add('trailing-comma') }
        }
        $closureValid = $false
        try { $null = $closureText | ConvertFrom-Json -ErrorAction Stop; $closureValid = $true } catch {}
        if ($closureValid) {
            $fixed = $closureText
            $fixes.Add('truncated-tail-closure')
            # findings 配列の内側で切れて閉じた場合、それ以降の指摘は失われている。
            # 完全性判定で complete=false にできるよう記録する (#131)。
            if ($closure.nested) { $fixes.Add('truncated-nested-closure') }
        } else {
            $findingsClosure = Repair-KoseiTruncatedFindingsArray -Text $fixed
            if ($null -ne $findingsClosure) { $fixed = [string]$findingsClosure.text; $fixes.Add('truncated-finding-drop') }
            else { $fixed = $closureText; $fixes.Add('truncated-tail-closure') }
        }
    }
    return [pscustomobject]@{ text=$fixed; changed=($fixed -ne $source); fixes=@($fixes) }
}

function Get-KoseiReviewCandidateScore {
    param([Parameter(Mandatory=$true)][string]$Candidate)
    $score=0
    if($Candidate -match '"findings"'){ $score+=20 }
    if($Candidate -match '"packet_id"'){ $score+=8 }
    if($Candidate -match '"(?:pages_checked|checked_pages|checked_page_summaries)"'){ $score+=8 }
    if($Candidate -match '"read_error"'){ $score+=4 }
    return $score
}

# #154: checked_page_summaries の要素からページ番号を取り出す。要素の形はプロンプトで
# 指定していないため、{page} / {page_number} / 数値 / "P.3: …" のいずれも受け付け、
# 解釈できない要素は読み飛ばす（1要素の形の違いで正しい回答全体を捨てない）。
function Get-KoseiSummaryPageValues {
    param($Summaries)
    $out = @()
    foreach ($item in @($Summaries)) {
        if ($null -eq $item) { continue }
        $value = $null
        if ($item -is [string]) {
            if ($item -match '^\s*\d+\s*$') { $value = $item.Trim() }
            elseif ($item -match '^\s*(?:P\.?|p\.?|ページ)\s*(\d+)') { $value = $Matches[1] }
        } elseif ($item -is [ValueType]) {
            $value = [string]$item
        } elseif ($null -ne $item.PSObject) {
            $names = @($item.PSObject.Properties.Name)
            if ($names -contains 'page') { $value = $item.page }
            elseif ($names -contains 'page_number') { $value = $item.page_number }
        }
        if ($null -ne $value -and [string]$value -match '^\d+$') { $out += [string]$value }
    }
    return ,$out
}

function Test-KoseiReviewAnswerSchema {
    param(
        [Parameter(Mandatory=$true)]$Object,
        [string]$ExpectedPacketId = '',
        [int[]]$ExpectedPages = @(),
        $Reason = $null
    )
    $fail = {
        param([string]$Message)
        if ($Reason) { $Reason.Value = $Message }
        return $false
    }
    if ($null -eq $Object -or $null -eq $Object.PSObject) { return & $fail 'top-level objectではありません' }
    $names = @($Object.PSObject.Properties.Name)
    if ($names -notcontains 'findings') { return & $fail 'findingsがありません' }
    if ($Object.findings -isnot [System.Array]) { return & $fail 'findingsが配列ではありません' }
    if (-not [string]::IsNullOrWhiteSpace($ExpectedPacketId)) {
        if ($names -notcontains 'packet_id' -or [string]$Object.packet_id -cne $ExpectedPacketId) {
            return & $fail ("packet_idが一致しません expected={0} actual={1}" -f $ExpectedPacketId, [string]$Object.packet_id)
        }
    } elseif ($names -contains 'packet_id' -and $Object.packet_id -isnot [string]) {
        return & $fail 'packet_idが文字列ではありません'
    }
    # #154: read_error:null は「エラーなし」と同じに扱う。
    if ($names -contains 'read_error' -and $null -ne $Object.read_error -and $Object.read_error -isnot [string]) { return & $fail 'read_errorが文字列ではありません' }

    # 0 以下は実在しないページ（PS 5.1 で target_pages 省略が @(0) に化けた名残）。期待ページに含めない。
    $expected = @($ExpectedPages | Where-Object { $_ -gt 0 } | Sort-Object -Unique)
    $checkedFields = @('pages_checked','checked_pages','checked_page_summaries')
    foreach ($field in $checkedFields) {
        if ($names -notcontains $field) { continue }
        $raw = $Object.$field
        # 任意のページ一覧が null なら「無い」と同じ。要約は形が決まっていないので、
        # 配列でなければ（{"1":"ok"} など）読み飛ばす（#154）。
        if ($null -eq $raw) { continue }
        if ($raw -isnot [System.Array]) {
            if ($field -eq 'checked_page_summaries') { continue }
            return & $fail ("{0}が配列ではありません" -f $field)
        }
        $values = if ($field -eq 'checked_page_summaries') { Get-KoseiSummaryPageValues $raw } else { @($raw) }
        foreach ($value in $values) {
            $page = 0
            if (-not [int]::TryParse([string]$value, [ref]$page) -or [string]$value -notmatch '^\d+$' -or $page -lt 1) {
                return & $fail ("{0}に不正なpageがあります" -f $field)
            }
            if ($expected.Count -and $expected -notcontains $page) { return & $fail ("{0}に対象外page {1}があります" -f $field, $page) }
        }
    }
    foreach ($finding in @($Object.findings)) {
        if ($null -eq $finding -or $null -eq $finding.PSObject -or $finding -is [string]) { return & $fail 'findingがobjectではありません' }
        $findingNames = @($finding.PSObject.Properties.Name)
        if ($findingNames -notcontains 'page') {
            if ($expected.Count) { return & $fail 'finding.pageがありません' }
            continue
        }
        $page = 0
        if (-not [int]::TryParse([string]$finding.page, [ref]$page) -or [string]$finding.page -notmatch '^\d+$' -or $page -lt 1) {
            return & $fail 'finding.pageが正の整数ではありません'
        }
        if ($expected.Count -and $expected -notcontains $page) { return & $fail ("finding.page {0}が対象外です" -f $page) }
    }
    if ($Reason) { $Reason.Value = '' }
    return $true
}

function Get-KoseiReviewAnswerJson {
    # テキストから校正回答らしい最後の有効JSON（findings または read_error を持つ）を抽出
    param([AllowNull()][string]$Text, $Metadata=$null, [string]$ExpectedPacketId='', [int[]]$ExpectedPages=@())
    if($Metadata){$Metadata.Value=[pscustomobject]@{repaired=$false;fixes=@();rawText=[string]$Text;parseErrors=@();candidateHeads=@()}}
    $clean = [string]$Text
    $clean = $clean -replace '```json', '' -replace '```', ''
    $parseErrors=New-Object System.Collections.Generic.List[string]
    # 外側応答を直接パースして、破損時の位置・メッセージを診断用に保持する。
    $probe=$clean
    $markerProbe=$probe.LastIndexOf('KOSEI_END')
    if($markerProbe -ge 0){$probe=$probe.Substring(0,$markerProbe)}
    $probe=$probe.Trim()
    if($probe.StartsWith('{')){try{$null=$probe|ConvertFrom-Json}catch{$parseErrors.Add($_.Exception.Message)}}
    $tryTexts=New-Object System.Collections.Generic.List[object]
    $tryTexts.Add([pscustomobject]@{text=$clean;repaired=$false;fixes=@()})
    $repair=Repair-KoseiJsonText -Text $clean
    if($repair.changed){$tryTexts.Add([pscustomobject]@{text=$repair.text;repaired=$true;fixes=$repair.fixes})}
    $wideBase=if($repair.changed){[string]$repair.text}else{$clean}
    $wide=$wideBase -replace '[“”＂]','"'
    if($wide -ne $wideBase){$tryTexts.Add([pscustomobject]@{text=$wide;repaired=$true;fixes=@(@($repair.fixes)+'fullwidth-quote')})}
    $validCandidates = New-Object System.Collections.Generic.List[object]
    foreach($tryText in $tryTexts){
      $candidateIndex = 0
      $ranked=@(Get-KoseiJsonObjectCandidates -Text ([string]$tryText.text) | ForEach-Object {
        $candidateText = [string]$_
        $item = [pscustomobject]@{text=$candidateText;score=(Get-KoseiReviewCandidateScore -Candidate $candidateText);position=([string]$tryText.text).LastIndexOf($candidateText);order=$candidateIndex}
        $candidateIndex++
        $item
      })
      foreach($candidateInfo in $ranked){
        $c=[string]$candidateInfo.text
        if ($c -notmatch '"findings"' -and $c -notmatch '"read_error"') { continue }
        try {
          $obj=$c|ConvertFrom-Json
           $candidateRepaired=[bool]$tryText.repaired;$candidateFixes=@($tryText.fixes)
           # packet_id が無い（または空の）回答は、こちらで補う。Copilot が添付の指示書のひな型に
           # 従わずに返すことがある（実機 2026-10-23）。別の packet_id を書いた回答は従来どおり受け付けない。
           # 対象ページの検査（ExpectedPages）は下の schema 検査がそのまま行う。
           $packetIdMissing = -not [string]::IsNullOrWhiteSpace($ExpectedPacketId) -and $null -ne $obj -and $null -ne $obj.PSObject -and (
               (@($obj.PSObject.Properties.Name) -notcontains 'packet_id') -or ($obj.packet_id -is [string] -and [string]::IsNullOrWhiteSpace($obj.packet_id)))
           if($packetIdMissing){
             $idJson=$ExpectedPacketId|ConvertTo-Json -Compress
             $c=if(@($obj.PSObject.Properties.Name) -contains 'packet_id'){[regex]::new('"packet_id"\s*:\s*"\s*"').Replace($c,('"packet_id":'+$idJson),1)}else{'{"packet_id":'+$idJson+','+$c.TrimStart().Substring(1)}
             $obj=$c|ConvertFrom-Json
             $candidateRepaired=$true;$candidateFixes=@($candidateFixes+'missing-packet-id')
           }
           $schemaReason=''
           if(Test-KoseiReviewAnswerSchema -Object $obj -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages -Reason ([ref]$schemaReason)){
             $validCandidates.Add([pscustomobject]@{text=$c;position=[int]$candidateInfo.position;order=[int]$candidateInfo.order;repaired=$candidateRepaired;fixes=@($candidateFixes)})
           } elseif($schemaReason) { $parseErrors.Add('schema: ' + $schemaReason) }
        }catch{$parseErrors.Add($_.Exception.Message)}
      }
    }
    if($validCandidates.Count -gt 0){
      # 草稿の撤回・訂正を尊重し、schema-validな候補のうち元回答で最後に現れるものを採用する。
      # 同じ位置に未修復版と修復版がある場合だけ、未修復版を優先する。
      # packet_id を補った候補は、packet_id を正しく書いた候補が1つも無いときだけ使う
      # （本文から引用された JSON 断片などに、こちらが packet_id を与えてしまわないように）。
      $declared=@($validCandidates | Where-Object { @($_.fixes) -notcontains 'missing-packet-id' })
      if($declared.Count){$validCandidates=$declared}
      $ordered=@($validCandidates | Sort-Object -Property @{Expression={$_.position};Descending=$true},@{Expression={$_.repaired};Descending=$false},@{Expression={$_.order};Descending=$true})
      $selected=$ordered[0]
      if($Metadata){$Metadata.Value=[pscustomobject]@{repaired=[bool]$selected.repaired;fixes=@($selected.fixes);rawText=$clean;parseErrors=@($parseErrors);candidateHeads=@($ordered|Select-Object -First 3|ForEach-Object{$h=$_.text -replace '[\r\n]+',' ';if($h.Length -gt 40){$h=$h.Substring(0,40)};$h})}}
      return [string]$selected.text
    }
    # 外側の開き波括弧がDOM切り出しで欠けた場合の保険。最後の主要キーを起点に外側オブジェクトを復元する。
    foreach ($key in @('"findings"', '"read_error"')) {
        $keyPos = $clean.LastIndexOf($key)
        if ($keyPos -lt 0) { continue }
        $searchStart = [Math]::Max(0, $keyPos - 500)
        $openPos = $clean.LastIndexOf('{', $keyPos, $keyPos - $searchStart + 1)
        $keyTexts = New-Object System.Collections.Generic.List[string]
        if ($openPos -ge $searchStart) { $keyTexts.Add($clean.Substring($openPos)) }
        $keyTexts.Add('{' + $clean.Substring($keyPos))
        foreach ($keyText in $keyTexts) {
            foreach ($candidate in @(Get-KoseiJsonObjectCandidates -Text $keyText)) {
                try {
                    $obj = $candidate | ConvertFrom-Json
                    if (Test-KoseiReviewAnswerSchema -Object $obj -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages) { return $candidate }
                } catch {}
            }
        }
    }
    if($Metadata){$Metadata.Value=[pscustomobject]@{repaired=$false;fixes=@();rawText=$clean;parseErrors=@($parseErrors);candidateHeads=@()}}
    return $null
}

function Get-KoseiReviewJsonDiagnostics {
    param([AllowNull()][string]$Text)
    $clean = ([string]$Text) -replace '```json', '' -replace '```', ''
    $candidates = @(Get-KoseiJsonObjectCandidates -Text $clean)
    $reasons = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $candidates.Count; $i++) {
        $candidate = [string]$candidates[$i]
        $preview = ($candidate -replace '[\r\n]+', ' ')
        if ($preview.Length -gt 40) { $preview = $preview.Substring(0, 40) }
        if ($candidate -notmatch '"findings"' -and $candidate -notmatch '"read_error"') {
            $reasons.Add("candidate[$i]: findings/read_error キー無し head=$preview")
            continue
        }
        try {
            $obj = $candidate | ConvertFrom-Json
            if (-not $obj -or (($obj.PSObject.Properties.Name -notcontains 'findings') -and ($obj.PSObject.Properties.Name -notcontains 'read_error'))) {
                $reasons.Add("candidate[$i]: パース後に findings/read_error キー無し head=$preview")
            }
        } catch {
            $reasons.Add("candidate[$i]: パース例外 head=$preview " + $_.Exception.Message)
        }
    }
    return [pscustomobject]@{ count = $candidates.Count; reasons = @($reasons) }
}
# 修復で findings の要素を捨てた／findings の内側で閉じた応答を示す fix 名。
$script:KoseiFindingsTruncatedFixes = @('truncated-finding-drop', 'truncated-nested-closure')
function Test-KoseiFindingsTruncatedFixes {
    param([AllowNull()][string[]]$Fixes)
    foreach ($fix in @($Fixes)) { if ($script:KoseiFindingsTruncatedFixes -contains [string]$fix) { return $true } }
    return $false
}

function Get-KoseiReviewCompleteness {
    param([Parameter(Mandatory=$true)][string]$Json, [int[]]$ExpectedPages = @(), [string]$ExpectedPacketId='', [switch]$Repaired, [string[]]$Fixes = @())
    $findingsCount = 0; $checked = @(); $hasRequired = $false; $readError = $false; $checkedAll = $false
    # findings 途中で切れた応答は、残った findings が有効でも「完全」ではない。
    # 切れた指摘以降が失われているので、再試行対象にする (#131)。
    $findingsTruncated = Test-KoseiFindingsTruncatedFixes -Fixes $Fixes
    try {
        $obj = $Json | ConvertFrom-Json
        $schemaReason = ''
        if (-not (Test-KoseiReviewAnswerSchema -Object $obj -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages -Reason ([ref]$schemaReason))) {
            return [pscustomobject]@{
                complete=$false; legacy_complete=$false; transport_complete=$false; page_complete=$false
                semantic_coverage='unknown'; verification_state='invalid'; repaired=[bool]$Repaired
                findings_truncated=$findingsTruncated
                findingsCount=0; pagesChecked=@(); coverage=0; warning=('回答schemaが不正です: '+$schemaReason)
            }
        }
        $names = @($obj.PSObject.Properties.Name)
        $hasRequired = ($names -contains 'findings') -or ($names -contains 'read_error')
        $readError = ($names -contains 'read_error') -and -not [string]::IsNullOrWhiteSpace([string]$obj.read_error)
        if ($names -contains 'findings') { $findingsCount = @($obj.findings).Count }
        # 回答形式の揺れを吸収する優先順位。最初に存在して値を持つ形式を採用する。
        $rawChecked = @()
        foreach($field in $script:KoseiPageCheckFieldPriority){
            if($names -notcontains $field){continue}
            $values=$(if($field -eq 'checked_page_summaries'){Get-KoseiSummaryPageValues $obj.$field}else{@($obj.$field)})
            if(@($values).Count){$rawChecked=@($values);break}
        }
        $checked = @($rawChecked | ForEach-Object { try { [int]$_ } catch {} } | Sort-Object -Unique)
        # 全ページ確認の明示フラグは、read_errorがない場合だけ展開する。
        # ただし指摘を返した回答の read_error は「図表が画像で数値を読めない」のような確認範囲の注記で、
        # 本文は読めている（実機 2026-10-23）。これを確認ゼロとして扱うと、やり直しても同じ注記が付き、
        # 分割再試行で正しい指摘ごと捨てていた。この場合はフラグを展開し、要確認として残す。
        $readErrorIsNote = $readError -and ($findingsCount -gt 0)
        $checkedAll = ($names -contains 'checked_pages_all') -and ($obj.checked_pages_all -eq $true) -and (-not $readError -or $readErrorIsNote)
    } catch {}
    $expected = @($ExpectedPages | Where-Object { $_ -gt 0 } | Sort-Object -Unique)
    if ($checkedAll) { $checked = $expected }
    $covered = if ($expected.Count) { @($expected | Where-Object { $checked -contains $_ }).Count } else { $checked.Count }
    $coverage = if ($expected.Count) { $covered / [double]$expected.Count } else { 1.0 }
    # transport_complete はschemaを満たす回答を受信したこと、page_completeは
    # read_errorなしで対象ページを100%確認したことを表す。legacy_completeは
    # 回復データの読み取り互換用に残し、通常の完了表示では使わない。
    $transportComplete = $hasRequired
    $pageComplete = $hasRequired -and (-not $readError) -and ($coverage -ge 1.0) -and (-not $findingsTruncated)
    $verificationState = if (-not $hasRequired) { 'invalid' }
        elseif ($readError) { 'needs_review' }
        elseif ($findingsTruncated) { 'incomplete' }
        elseif ($coverage -lt 1.0) { 'incomplete' }
        else { 'page_complete' }
    $warning = ''
    if (-not $hasRequired) { $warning = 'findings または read_error がありません。' }
    elseif ($readError) {
        $note = ([string]$obj.read_error -replace '\s+', ' ').Trim()
        if ($note.Length -gt 200) { $note = $note.Substring(0, 200) + '…' }
        $warning = 'Copilotが確認できない範囲を read_error として返しました。要確認です：' + $note
    }
    elseif ($findingsTruncated) { $warning = '回答が findings の途中で切れ、末尾の指摘が失われています。再試行が必要です。' }
    elseif ($coverage -lt 1.0) { $warning = ('確認済みページが対象の {0:P0} です（必要: 100%）。' -f $coverage) }
    # Paired prose-quote escaping changes representation only. Keep repaired
    # provenance, but do not ask users to recheck an otherwise complete result.
    $formatOnly = @($Fixes).Count -gt 0 -and @($Fixes | Where-Object { $_ -cnotin @('unescaped-prose-quote','trailing-comma','missing-packet-id') }).Count -eq 0
    if ($Repaired -and $transportComplete -and -not $formatOnly) {
        if ($verificationState -eq 'page_complete') { $verificationState = 'needs_review' }
        $repairWarning = '回答の一部を復元したため、この依頼を再試行してください。'
        $warning = if ([string]::IsNullOrWhiteSpace($warning)) { $repairWarning } else { $warning + ' ' + $repairWarning }
    }
    return [pscustomobject]@{
        complete=$pageComplete; legacy_complete=($hasRequired -and ($readError -or $coverage -ge 0.70))
        transport_complete=$transportComplete; page_complete=$pageComplete; semantic_coverage='unknown'
        verification_state=$verificationState; repaired=[bool]$Repaired; findings_truncated=$findingsTruncated
        findingsCount=$findingsCount; pagesChecked=@($checked); coverage=$coverage; warning=$warning
    }
}
# ⚠️ 「問題が発生しました」を落としてはいけない。Copilot が処理そのものに失敗したときの
#    文言で、拒否とは別物だが**こちらから見れば同じく回答が得られない**。
#    実測 2026-08-08: 実物173ページ（テキスト571KB/パケット）を投げると画面に
#      「申し訳ございません。問題が発生しました。もう一度お試しいただけますか?」
#    が出るのに、この関数が拾わないため**ログに何も残らなかった**。
#    その結果 Show-CopilotHealth は「ふつう」と出し、利用者が画面で見ている不調を
#    こちらの道具が一切捉えられていなかった。
# 回答が得られなかった理由の種別。拒否・処理失敗に加えて、レート制限・長さ超過・ファイル非対応・
# セッション切れを見分けてログに残す（Show-CopilotHealth と後からの切り分け用）。該当しなければ空文字。
#   refusal / error / rate_limit / too_long / file_unsupported / session_expired
# ⚠️ 回答JSON（"findings"/"read_error" を含む）と 1200 文字を超える本文は対象外（従来どおり誤検知を避ける）。
function Get-KoseiCopilotRefusalKind {
    param([AllowNull()][string]$Text)
    $value = ([string]$Text).Trim()
    if ([string]::IsNullOrWhiteSpace($value)) { return '' }
    if ($value -match '"(?:findings|read_error)"\s*:' -or $value.Length -gt 1200) { return '' }
    if ($value -match '(?i)too\s+many\s+requests|rate\s*limit|(?:reached|hit|exceeded)\s+(?:your|the|our)\s+(?:daily\s+|message\s+|usage\s+|conversation\s+)?limit|usage\s+limit|リクエストが多すぎ|リクエスト数が上限|(?:利用|使用|メッセージ|会話)(?:の)?(?:回数)?(?:の)?上限に達し|制限に達し|しばらく(?:時間を(?:置|お)いて|して)から') { return 'rate_limit' }
    if ($value -match '(?i)(?:message|prompt|input|request|text)\s+(?:is|was)\s+too\s+long|too\s+long\s+(?:for|to)\b|exceeds?\s+the\s+(?:maximum|max|character|length)|character\s+limit|(?:メッセージ|入力|依頼|テキスト|文章|プロンプト)が長すぎ|長すぎます|文字数(?:の)?(?:上限|制限)|最大文字数') { return 'too_long' }
    if ($value -match '(?i)(?:file|attachment|ファイル|添付)[\s\S]{0,60}(?:not\s+supported|isn''t\s+supported|unsupported|couldn''t\s+be\s+(?:read|opened|processed)|can(?:not|''t)\s+be\s+(?:read|opened|processed)|サポートされていません|対応していません|開けません|読み取れません|処理できません)|can(?:not|''t)\s+(?:read|open|process|access)\s+(?:this|the|that)\s+(?:file|attachment)') { return 'file_unsupported' }
    if ($value -match '(?i)session\s+(?:has\s+)?expired|sign\s*in\s+again|please\s+sign\s*in|re-?authenticate|セッション(?:の有効期限)?が(?:切れ|期限切れ)|再度サインイン|もう一度サインイン|サインインし直して') { return 'session_expired' }
    if ($value -match '^(?:申し訳ございません[。\s]*)?(?:問題が発生しました|エラーが発生しました|something\s+went\s+wrong)[\s\S]{0,500}$') { return 'error' }
    if (Test-KoseiCopilotPlainRefusal -Value $value) { return 'refusal' }
    return ''
}

function Test-KoseiCopilotRefusalText {
    param([AllowNull()][string]$Text)
    return (-not [string]::IsNullOrEmpty((Get-KoseiCopilotRefusalKind -Text $Text)))
}

function Test-KoseiCopilotPlainRefusal {
    param([string]$Value)
    return ($Value -match '^(?:申し訳ございません[\s\S]{0,500}(?:応答|回答)できません(?:でした)?|それに応答できません(?:でした)?|(?:sorry[\s\S]{0,120})?(?:unable|can(?:not|''t))\s+(?:to\s+)?(?:respond|complete|help)[\s\S]{0,500})[。.!?\s]*$')
}

# ---------------------------------------------------------------------
# 応答待機
# ---------------------------------------------------------------------
function Test-KoseiTurnMarkerBoundary {
    # marker が「末尾トークン」として現れるかを判定する（§7.3 / fix F）。
    # 実 Copilot は marker を JSON と同じ行の末尾（スペース区切り）に付けることがあるため、
    # 「独立した最終行」ではなく「末尾の空白を除いた文字列が marker で終わり、直前が
    # 行頭/空白/'}' である」で検知する。JSON文字列値内部の部分一致（末尾が '"}' 等）は弾く。
    # js/turn-complete.mjs の detection と同じ規則（Test-TurnComplete.mjs / Test-ReviewPrimitives.ps1 で検証）。
    param([string]$Text, [string]$Marker)
    if ([string]::IsNullOrEmpty($Text) -or [string]::IsNullOrEmpty($Marker)) { return $false }
    $trimmed = ([string]$Text) -replace '[\s　]+$', ''
    if (-not $trimmed.EndsWith([string]$Marker)) { return $false }
    $beforeIdx = $trimmed.Length - ([string]$Marker).Length
    if ($beforeIdx -eq 0) { return $true }
    $prev = $trimmed[$beforeIdx - 1]
    return ([char]::IsWhiteSpace($prev) -or ([string]$prev -eq '}'))
}

function Get-KoseiWarmupStatusPath {
    return (Join-Path (Get-KoseiSubDir 'runtime') 'copilot-warmup.json')
}

function Invoke-KoseiCopilotWarmup {
    param($Settings=(Get-KoseiSettings),[int]$TimeoutSeconds=300,[switch]$ReuseExisting,
        [bool]$PublishStatus=$true,[scriptblock]$OnState=$null,[scriptblock]$ShouldCancel=$null,[switch]$PromptOnMissingInput)
    function Publish-Warmup([string]$State,[string]$Detail='') {
        if($PublishStatus){Write-KoseiWarmupStatus -State $State -Detail $Detail}
        if($OnState){& $OnState $State $Detail}
    }
    try {
        Publish-Warmup 'preparing' 'Edge起動中'

        if ($ShouldCancel -and (& $ShouldCancel)) { return @{state='cancelled';detail=''} }
        $conn=Get-KoseiBridgeConnection $Settings
        if (!$script:KoseiBridgeState.Signin) {
            $alreadyReady=$ReuseExisting -and (Invoke-BridgeHttp $conn GET health).state -eq 'ready'
            if (!$alreadyReady) { $null=Initialize-CopilotBridge $conn -TargetReadyTabs 1 }
        }
        $watch=[Diagnostics.Stopwatch]::StartNew()
        do {
            if ($ShouldCancel -and (& $ShouldCancel)) { return @{state='cancelled';detail=''} }
            if ($script:KoseiBridgeState.Signin -and !$script:KoseiBridgeState.PublishSignin) {
                if (!$script:KoseiBridgeState.Signin.Async.IsCompleted) { Start-Sleep -Milliseconds 200; continue }
                Complete-KoseiSignin
            }
            $health=Invoke-BridgeHttp $conn GET health
            if ($health.state -eq 'ready' -or $health.pool.warm -gt 0) {
                Publish-Warmup 'ready'
                return @{state='ready';detail=''}
            }
            if ($health.state -eq 'signin_required') {
                $detail='Edgeでサインインしてください'
                Publish-Warmup 'signin_required' $detail
                if (!$PromptOnMissingInput) { return @{state='signin_required';detail=$detail} }
            } elseif ($health.state -in 'error','untrusted_origin') { throw $health.message }
            Start-Sleep -Milliseconds 300
        } while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds)
        throw 'Copilot の準備がタイムアウトしました。'
    } catch {
        Publish-Warmup 'error' $_.Exception.Message
        return @{state='error';detail=$_.Exception.Message}
    }
}

function Write-KoseiWarmupStatus {
    param([Parameter(Mandatory=$true)][string]$State, [string]$Detail = '')
    # pid を残す。この状態は **今のプロセスのCopilot** についてのものなので、
    # 別プロセス（前回起動・落ちた起動）が書いた ready を引き継いではいけない。
    $obj = @{ state = $State; detail = $Detail; updated_at = (Get-Date).ToString('s'); pid = $PID }
    # ⚠️ 直接上書きすると、読み手（/api/ready-state）が書きかけの空・途中のファイルを読み、
    #    JSON解析に失敗して unknown を返す。一時ファイルへ書いてから置き換える（同じボリューム内でアトミック）。
    $temp = ''
    try {
        $path = Get-KoseiWarmupStatusPath
        $json = $obj | ConvertTo-Json -Compress
        $temp = Join-Path (Split-Path -Parent $path) ('.copilot-warmup.' + [guid]::NewGuid().ToString('N') + '.tmp')
        [System.IO.File]::WriteAllText($temp, $json, (New-Object System.Text.UTF8Encoding($false)))
        $replaced = $false
        for ($i = 0; $i -lt 5 -and -not $replaced; $i++) {
            try {
                if ([System.IO.File]::Exists($path)) {
                    # PS 5.1 では $null を渡すと空文字になり、毎回例外になる。[NullString]::Value を使う。
                    [System.IO.File]::Replace($temp, $path, [NullString]::Value)
                } else {
                    [System.IO.File]::Move($temp, $path)
                }
                $replaced = $true
            } catch {
                # 読み手が一瞬開いている等。短く待って置き換え直す。
                Start-Sleep -Milliseconds 20
            }
        }
    } catch {
    } finally {
        if ($temp -and [System.IO.File]::Exists($temp)) { try { [System.IO.File]::Delete($temp) } catch {} }
    }
}

function Read-KoseiWarmupStatus {
    # ⚠️ このファイルは runtime\ に残り続ける。**前回起動の ready をそのまま返してはいけない。**
    #    実測: -NoWarmup で起動したセッションが、前のセッションが書いた
    #    {"state":"ready","updated_at":"06:55:27"} をそのまま返し、
    #    Edge も Copilot も無いのに /api/ready-state が ready を報告した。
    #    さらに /api/review/jobs のゲート（Server.ps1）は preparing の間だけ待つので、
    #    古い ready は素通りし、ジョブが「準備できていないCopilot」に対して走り出す。
    $path = Get-KoseiWarmupStatusPath
    $unknown = [pscustomobject]@{ state = 'unknown'; detail = ''; updated_at = ''; pid = 0 }
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $unknown }
    # 置き換えの瞬間（共有違反）や旧版が書きかけのファイルに当たったときは、短く読み直す。
    $obj = $null
    for ($i = 0; $i -lt 3; $i++) {
        try {
            $obj = ([System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8) | ConvertFrom-Json)
            if ($null -ne $obj) { break }
        } catch { $obj = $null }
        Start-Sleep -Milliseconds 30
    }
    if ($null -eq $obj) { return $unknown }
    # 書いたのが自分のプロセスでなければ、前回起動の残骸とみなす。
    # 唯一の書き手はこのプロセス（起動時の本体と、ウォームアップ用 runspace）である。
    $ownerPid = 0
    if ($obj -and ($obj.PSObject.Properties.Name -contains 'pid')) { $ownerPid = [int]$obj.pid }
    if ($ownerPid -ne $PID) {
        return [pscustomobject]@{ state = 'unknown'; detail = '前回起動の状態のため無視しました'; updated_at = [string]$obj.updated_at; pid = $ownerPid }
    }
    return $obj
}

function Write-KoseiRefusalStat {
    param([string]$CompletedBy,[int]$ElapsedMs)
    # 並列ワーカー（別 runspace）から同時に書かれる。Write-KoseiLog と同じく名前付き Mutex で直列化する
    # （$script: のロックは runspace ごとに別物なので効かない。Add-Content の例外は飲まれて行が静かに消える）。
    $mutex = $null; $held = $false
    try{
        $mutex = New-Object System.Threading.Mutex($false, 'Local\PdfKoseiAssist.RefusalStats')
        try { $held = $mutex.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $held = $true }
        $path=Join-Path (Get-KoseiSubDir 'runtime') 'refusal-stats.csv'
        if(-not (Test-Path -LiteralPath $path)){Add-Content -LiteralPath $path -Value 'timestamp,completed_by,elapsed_ms' -Encoding UTF8}
        Add-Content -LiteralPath $path -Value ((Get-Date).ToString('s')+','+$CompletedBy+','+$ElapsedMs) -Encoding UTF8
    }catch{}
    finally{
        if ($held) { try { $mutex.ReleaseMutex() } catch {} }
        if ($null -ne $mutex) { try { $mutex.Dispose() } catch {} }
    }
}

function Get-KoseiLatestResponseText {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    # 引数名は互換のため維持し、識別には現在の bridge jobId を使う。
    if ($WsUrl -ne $script:KoseiLatestJob.jobId) { throw '回答のジョブが一致しません。' }
    $record=$script:KoseiLatestJob
    $text=if ($record.status -eq 'succeeded') { $record.replyText } else { $record.partialText }
    [pscustomobject]@{text=[string]$text;selectorIndex=0;fallback='';skippedEmpty=0;candidateCount=0;assistantDomKey=$WsUrl}
}

function ConvertFrom-KoseiBridgeResult($Record,$ExpectedPages,$ExpectedPacketId,$ElapsedMs) {
    $code=[string]$Record.error.code
    if ($Record.status -ne 'succeeded' -and $Record.error) {
        Write-KoseiLog ("Bridge job status=$($Record.status) code=$code message=$($Record.error.message)") 'WARN'
    }
    if ($Record.status -eq 'cancelled') { return New-KoseiCancelledRequestResult -Sent $true }
    if ($Record.status -ne 'succeeded' -and $code -notin 'truncated','stall_timeout','timeout','refused') {
        $kind=switch ($code) {
            'security_check' { 'security_check_required' }
            'signin_required' { 'needs_user_visibility' }
            'input_failed' { 'send_not_ready' }
            'send_failed' { 'send_unconfirmed' }
            'cdp_disconnected' { 'cdp_transport' }
            'cdp_error' { 'cdp_transport' }
            default { $code }
        }
        $message=if ($kind -eq 'security_check_required') { Get-KoseiBlockingStateMessage $kind } else { [string]$Record.error.message }
        throw (New-KoseiFailureException -Kind $kind -Message $message)
    }
    $script:KoseiLatestJob=$Record
    try { $text=(Get-KoseiLatestResponseText -WsUrl $Record.jobId).text }
    finally { $script:KoseiLatestJob=$null }
    $refusal=Get-KoseiCopilotRefusalKind $text
    $meta=$null
    $info=$null
    $answer=$null
    if ($code -eq 'timeout') { $reason='timeout' }
    elseif ($refusal -or $code -eq 'refused') { $reason='copilot-refusal' }
    else {
        if ($text) {
            $answer=Get-KoseiReviewAnswerJson -Text $text -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -Metadata ([ref]$meta)
            if ($answer) {
                $info=Get-KoseiReviewCompleteness -Json $answer -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -Fixes @($meta.fixes) -Repaired:$meta.repaired
            }
        }
        $reason=if ($info.transport_complete) {
            if ($Record.status -eq 'succeeded') { 'marker' } else { 'json-stable' }
        } elseif ($code -eq 'stall_timeout') { 'generation-stalled' }
        elseif ($text -notmatch '\{') { 'no-json-idle' }
        else { 'incomplete-json' }
    }
    [pscustomobject]@{
        ok=[bool]$info.transport_complete;completedBy=$reason;refusalKind=$refusal
        json=$answer;rawJson=$text;salvageText=$text;tail=$text.Substring([Math]::Max(0,$text.Length-200))
        diagnostics=$meta;repaired=[bool]$meta.repaired;fixes=@($meta.fixes);elapsedMs=$ElapsedMs
        findingsCount=[int]$info.findingsCount;pagesChecked=@($info.pagesChecked);coverage=[double]$info.coverage;warning=[string]$info.warning;modelUsed=[string]$Record.modelUsed
    }
}

function Get-KoseiBridgeTimeouts($Settings) {
    # 生成中のまま止まった応答を全体期限より先に検知し、既存の自動再試行へ渡す。
    $timeouts=@{stuckSec=180}
    # 短すぎる設定で回答を途中で打ち切らないよう、実際の Copilot では下限を守る。模擬の接続では設定どおりに使う。
    $isMock=$env:PDF_KOSEI_BRIDGE_TRANSPORT -eq 'mock'
    foreach ($item in @(
        @{Name='request_timeout';Key='totalSec';Floor=60},
        @{Name='response_stable_accept_seconds';Key='incompleteStopSec';Floor=10}
    )) {
        $seconds=0
        # 未設定・数値でない・0以下なら渡さず、bridge の既定（600秒・45秒）に任せる。
        if (![int]::TryParse([string]$Settings.($item.Name),[ref]$seconds) -or $seconds -lt 1) { continue }
        if (!$isMock) { $seconds=[Math]::Max($seconds,$item.Floor) }
        $timeouts[$item.Key]=[int]$seconds
    }
    return $timeouts
}

function New-KoseiBridgeRequest($Settings,$Prompt,$AttachPaths,$Marker,$SessionId) {
    $files=@(foreach ($path in $AttachPaths) {
        $file=Get-Item -LiteralPath $path -ErrorAction Stop
        $file.FullName
    })
    $request=@{prompt=$Prompt;promptMode='raw';sessionId=$SessionId;attachments=$files
        completion=@{endMarker=$Marker;appendEndMarkerInstruction=$false;timeouts=(Get-KoseiBridgeTimeouts $Settings)}}
    $models=@(([string]$Settings.copilot_model).Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($models.Count) { $request.modelCandidates=$models;$request.fallbackOnLimit=($models.Count -gt 1) }
    return $request
}

function Invoke-KoseiCopilotReviewRequest {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string]$Prompt,
        [string[]]$AttachPaths = @(),
        # ChatMode（計画書 §7.1）: New=新規チャット+モデル選択+添付 /
        #   Reuse=現チャット維持（添付・モデル選択を省略） / RestartWithContext=新規+再添付
        [ValidateSet('New','Reuse','RestartWithContext')][string]$ChatMode = 'New',
        # 空なら $Settings.response_end_marker。turnごとに一意のマーカーを渡す（§7.3）
        [string]$Marker = '',
        [scriptblock]$OnPhase = $null,
        [scriptblock]$ShouldCancel = $null,
        [scriptblock]$OnWaitProgress = $null,
        [int[]]$ExpectedPages = @(),
        [string]$ExpectedPacketId = '',
        $Page = $null
    )
    $singleLiveTurn = $env:PDF_KOSEI_VERIFY_MODE -eq 'live'
    if ($singleLiveTurn) {
        $budget = Join-Path (Get-KoseiSubDir 'runtime') 'verify-live-turn'
        $textAttachments = @($AttachPaths | Where-Object { [IO.Path]::GetExtension($_) -ieq '.txt' })
        if ([string]$Settings.copilot_url -ne 'https://copilot.cloud.microsoft/' -or
            [string]$Settings.copilot_attach_mode -ne 'masked-text' -or
            @($AttachPaths).Count -ne 1 -or $textAttachments.Count -ne 1) {
            throw 'Live verification requires the dedicated M365 endpoint and the single masked-text review attachment.'
        }
        try {
            $claim = [IO.File]::Open($budget, [IO.FileMode]::CreateNew)
            $claim.Dispose()
        } catch [IO.IOException] { throw 'Live verification already used its single Copilot turn.' }
    }
    # CDP接続エラーを報告するとき「どの段階で切れたか」を添えるために、最後に通知した段階を覚えておく。
    $script:KoseiRequestPhase = 'preparing'
    $report = {
        param([string]$Phase)
        $script:KoseiRequestPhase = $Phase
        if ($OnPhase) { try { & $OnPhase $Phase } catch {} }
    }

    $sent = $false
    try {
        $totalWatch=[System.Diagnostics.Stopwatch]::StartNew();$phaseTimes=[ordered]@{model_select_ms=0;attach_ms=0;input_send_ms=0;response_wait_ms=0};$phaseWatch=[System.Diagnostics.Stopwatch]::StartNew()
        if ($ChatMode -eq 'Reuse' -and $AttachPaths.Count -gt 0) { throw 'ChatMode=Reuse では新規添付を渡せません（§7.1）。' }
        & $report 'preparing'
        if ($ShouldCancel -and (& $ShouldCancel)) { return New-KoseiCancelledRequestResult }
        Assert-KoseiWorkEndpoint $Settings
        if (!$Page) {
            if (!$script:KoseiBridgeState.Page) { $script:KoseiBridgeState.Page=New-KoseiCopilotWorkerPages -Settings $Settings -Count 1 }
            $Page=$script:KoseiBridgeState.Page
        }
        if (!(Test-BridgeProcess $Page.Connection.pid $Page.Connection.startTimeUtc)) {
            Connect-KoseiWorkerPage $Settings $Page
        }
        $conn=$Page.Connection
        if ($ChatMode -ne 'Reuse') {
            & $report 'new_chat'
            if ($Page.SessionId) { Remove-KoseiBridgeSession $Page }
            $Page.SessionId=(New-CopilotBridgeSession $conn).sessionId
        } elseif (!$Page.SessionId) {
            throw (New-KoseiFailureException -Kind cdp_reconnect_required -Message '再利用する会話がありません。')
        }
        if (!$Marker) { $Marker=[string]$Settings.response_end_marker }
        if ($AttachPaths.Count) { & $report 'attaching' }
        $request=New-KoseiBridgeRequest $Settings $Prompt $AttachPaths $Marker $Page.SessionId
        & $report 'sending'
        $phaseWatch.Restart()
        if ($ShouldCancel -and (& $ShouldCancel)) { return New-KoseiCancelledRequestResult }
        $accepted=Start-CopilotBridgeJob $conn $request
        $sent=$true
        $phaseTimes.input_send_ms=[int]$phaseWatch.ElapsedMilliseconds
        & $report 'waiting'
        $phaseWatch.Restart()
        do {
            if ($ShouldCancel -and (& $ShouldCancel)) {
                $null=Stop-CopilotBridgeJob $conn $accepted.jobId
                return New-KoseiCancelledRequestResult -Sent $true
            }
            $record=Get-CopilotBridgeJob $conn $accepted.jobId -WaitMs 400
            if ($ShouldCancel -and (& $ShouldCancel)) {
                $null=Stop-CopilotBridgeJob $conn $accepted.jobId
                return New-KoseiCancelledRequestResult -Sent $true
            }
            if ($OnWaitProgress) {
                $null=& $OnWaitProgress ([pscustomobject]@{elapsedSec=[int]$phaseWatch.Elapsed.TotalSeconds;newTextLen=[int]$record.charCount})
            }
        } while ($record.status -in 'queued','running')
        $phaseTimes.response_wait_ms=[int]$phaseWatch.ElapsedMilliseconds
        $wait=ConvertFrom-KoseiBridgeResult $record $ExpectedPages $ExpectedPacketId $phaseTimes.response_wait_ms
        if (!$singleLiveTurn -and $wait.completedBy -in 'copilot-refusal','no-json-idle') {
            Write-KoseiRefusalStat $wait.completedBy $wait.elapsedMs
        }
        if ($wait.completedBy -eq 'cancelled') { return (New-KoseiCancelledRequestResult -Sent $sent) }
        $wait | Add-Member -NotePropertyName sent -NotePropertyValue $sent -Force
        # 構造化された結果はそのまま返す。throw にすると呼び出し側は例外しか受け取れず、
        # ReviewJob の $recoverable（新規チャット再試行・分割再試行）が一切効かないうえ、
        # rawJson / salvageText / diagnostics も失われて原因が追えなくなる。
        # 実測: generation-stalled がこの一覧に無かったため例外へ化け、
        #       画面には原因に関わらず「（timeout）」と出て、answers に何も残らなかった。
        # 想定外の completedBy だけは throw して気づけるようにする。
        $structured = @('incomplete-json','copilot-refusal','no-json-idle','generation-stalled','timeout')
        if (-not $wait.ok -and $structured -notcontains [string]$wait.completedBy) {
            throw ("Copilot回答を取得できませんでした（" + [string]$wait.completedBy + "）。末尾: " + [string]$wait.tail)
        }
        $wait | Add-Member -NotePropertyName phaseTimings -NotePropertyValue ([pscustomobject]$phaseTimes) -Force
        $wait | Add-Member -NotePropertyName totalElapsedMs -NotePropertyValue ([int]$totalWatch.ElapsedMilliseconds) -Force
        # -NoWarmup 起動などで warmup 状態が unknown のままでも、ジョブが実際に
        # Copilot と往復できたなら接続済みである。バッジ（/api/ready-state）へ反映する。
        # ワーカー runspace も同一プロセスなので pid ガードは通る。
        if ($wait.ok) { Write-KoseiWarmupStatus -State 'ready' -Detail '校正ジョブでCopilot応答を確認しました' }
        Write-KoseiLog ("パケット所要時間 totalMs=$($wait.totalElapsedMs) modelMs=$($phaseTimes.model_select_ms) attachMs=$($phaseTimes.attach_ms) sendMs=$($phaseTimes.input_send_ms) responseMs=$($phaseTimes.response_wait_ms)") 'INFO'
        return $wait
    } catch {
        # Edge との接続障害は、どのフェーズで・送信済みかどうかを付けて種別付きで返す。
        # ReviewJob はこれを見てページを復旧し、同じリクエストを新規チャットでやり直す。
        $bridgeError=$_.Exception
        while ($bridgeError -and !$bridgeError.Data.Contains('BridgeStatusCode') -and !$bridgeError.Data.Contains('BridgeErrorCode')) {
            $bridgeError=$bridgeError.InnerException
        }
        if ($bridgeError) {
            $status=$bridgeError.Data['BridgeStatusCode']
            $code=$bridgeError.Data['BridgeErrorCode']
            Write-KoseiLog ("Bridge HTTP status=$status code=$code error=$($bridgeError.Message) message=$($bridgeError.Data['BridgeErrorMessage'])") 'WARN'
            if ($status -eq 422 -and $code -eq 'invalid_session') {
                if ($Page) { $Page.SessionId=$null }
                $_.Exception.Data['KoseiFailureKind']='cdp_reconnect_required'
            }
        }
        if ($_.Exception.Message -eq 'Bridge HTTP 423' -or [string]$_.Exception.Data['KoseiFailureKind'] -eq 'needs_user_visibility') {
            # プールは1枠なので、会話を持ったまま待つとサインイン画面を開けない。先に枠を返し、サインイン待ちを画面へ伝える。
            Release-KoseiBridgeSlotForSignin $Page
        }
        if ($_.Exception.Message -eq 'Bridge HTTP 423') { throw (New-KoseiFailureException -Kind needs_user_visibility -Message 'Copilotへのサインインが必要です。') }
        if ($_.Exception.Message -eq 'Bridge HTTP 403') { throw (New-KoseiFailureException -Kind untrusted_origin -Message '業務版 Copilot の接続先を確認してください。') }
        if ($_.Exception.Message -match '^(host_unavailable|host_start_failed|host_start_timeout|Bridge HTTP (404|503))$' -or $_.Exception.GetBaseException() -is [Net.WebException]) {
            $_.Exception.Data['KoseiFailureKind']='cdp_transport'
        }
        $cdpKind = Get-KoseiCdpFailureKind -ErrorRecord $_
        if ($cdpKind) {
            $phase = [string]$script:KoseiRequestPhase
            Write-KoseiLog ("Copilotリクエスト中にCDP接続エラー kind=$cdpKind phase=$phase sent=$($sent.ToString().ToLower()) error=$($_.Exception.Message)") 'WARN'
            $wrapped = New-KoseiFailureException -Kind $cdpKind -InnerException $_.Exception -Message ("Copilot（Edge）との接続でエラーが発生しました（段階: " + $phase + "）: " + [string]$_.Exception.Message)
            $wrapped.Data['KoseiCdpPhase'] = $phase
            $wrapped.Data['KoseiPromptSent'] = [bool]$sent
            throw $wrapped
        }
        throw
    }
}
