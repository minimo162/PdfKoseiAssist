# =====================================================================
# CopilotClient.ps1 — M365 Copilot CDP自動操作（自己完結）
#
# Phase 0（Test-CopilotAttach.ps1、2026-07-03 全判定PASS）で実証したCDPコアを
# 基盤に、依頼文入力・送信・応答待機・JSON抽出を実装する。
#
# PS 5.1 実装規約（仕様書 §8）:
#  1. 非同期の .GetAwaiter().GetResult() は必ず $null = または変数代入で受ける
#     （実行時型 Task<VoidTaskResult> が戻り値をパイプライン汚染するため）
#  2. Invoke-RestMethod のJSON配列応答は必ず平坦化してから使う
#  3. CDPの nodeId はセッションスコープ。DOM操作列は同一WebSocket上で実行する
#  4. サインイン中は login.microsoftonline.com へ遷移するため、ターゲット選択は
#     Copilot URL一致 → 通常http(s)ページ の順でフォールバックする
# =====================================================================

$script:KoseiCdpNextId = 41000
$script:KoseiPageCheckFieldPriority = @('pages_checked','checked_pages','checked_page_summaries')
$script:KoseiWindowStateResetDone = @{}
# 添付が進まなくなった窓（WebSocket URL）。次に使うときページごと入れ直すための印。
$script:KoseiAttachStalledWs = @{}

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

# ConvertTo-Json は PS5.1 で単一要素の配列を扱うときに意図せず
# 二重配列化しやすいため、要素ごとに JSON 文字列化して平坦な配列を作る。
function ConvertTo-KoseiJsonStringArray {
    param([AllowEmptyCollection()][string[]]$Values)
    $parts = @(
        foreach ($value in @($Values)) {
            ConvertTo-Json -InputObject ([string]$value) -Compress
        }
    )
    return '[' + ($parts -join ',') + ']'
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

function Set-KoseiEdgeWindowMinimized {
    param([Parameter(Mandatory=$true)]$Settings, [AllowNull()]$Page=$null,[string]$Reason='job-start')
    $display='minimized';try{$display=[string]$Settings.browser_display_mode}catch{}
    if($display -eq 'foreground'){return $false}
    $port=[int]$Settings.cdp_port;$ws=$null
    try{
        if($null -eq $Page){$Page=Get-KoseiCopilotPage -Settings $Settings}
        $version=Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 5
        $browserWs=[string]$version.webSocketDebuggerUrl
        if([string]::IsNullOrWhiteSpace($browserWs)){throw 'browser WebSocket URLなし'}
        $targetId=[string]$Page.id;if([string]::IsNullOrWhiteSpace($targetId)){throw 'targetIdなし'}
        $ws=Connect-KoseiWebSocket -WebSocketUrl $browserWs
        $got=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.getWindowForTarget' -Params @{targetId=$targetId} -TimeoutSeconds 10
        if($got.error){throw ($got.error|ConvertTo-Json -Compress)}
        $windowId=[int]$got.result.windowId
        $bounds=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.getWindowBounds' -Params @{windowId=$windowId} -TimeoutSeconds 10
        if($bounds.error){throw ($bounds.error|ConvertTo-Json -Compress)}
        $state=[string]$bounds.result.bounds.windowState
        if($display -eq 'offscreen') {
            $null=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{windowState='normal'}} -TimeoutSeconds 10
            $null=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{left=-32000;top=0;width=1280;height=900}} -TimeoutSeconds 10
            return $true
        }
        if($state -eq 'minimized'){Write-KoseiLog "Edge最小化スキップ state=minimized reason=$Reason" 'DEBUG';return $true}
        $visibleFlag=Join-Path (Get-KoseiSubDir 'runtime') 'copilot-user-visible.flag'
        if($Reason -ne 'startup' -and (Test-Path -LiteralPath $visibleFlag)){
            Remove-Item -LiteralPath $visibleFlag -Force -ErrorAction SilentlyContinue
            Write-KoseiLog "Edge最小化を1回だけスキップ state=$state reason=user-visible" 'DEBUG';return $false
        }
        # 座標には一切触れず、状態だけを直接最小化する。normal化による画面フラッシュを防ぐ。
        $set=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{windowState='minimized'}} -TimeoutSeconds 10
        if($set.error){throw ($set.error|ConvertTo-Json -Compress)}
        Write-KoseiLog "Edgeウィンドウ最小化($state→minimized) windowId=$windowId reason=$Reason" 'INFO';return $true
    }catch{Write-KoseiLog ("Edgeウィンドウ最小化に失敗（処理は継続）: "+$_.Exception.Message) 'WARN';return $false}
    finally{if($ws){try{$ws.Dispose()}catch{}}}
}

function Show-KoseiCopilotEdgeWindow {
    param([Parameter(Mandatory=$true)]$Settings)
    $port=[int]$Settings.cdp_port;$ws=$null
    if(-not (Test-KoseiDevTools -Port $port)){Start-KoseiCopilotEdge -Settings $Settings}
    try{
        $page=Get-KoseiCopilotPage -Settings $Settings
        $version=Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 5
        $ws=Connect-KoseiWebSocket -WebSocketUrl ([string]$version.webSocketDebuggerUrl)
        $got=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.getWindowForTarget' -Params @{targetId=[string]$page.id} -TimeoutSeconds 10
        if($got.error){throw ($got.error|ConvertTo-Json -Compress)}
        $windowId=[int]$got.result.windowId
        # 状態変更と座標変更は別呼び出しにし、CDP実装差を回避する。
        $normal=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{windowState='normal'}} -TimeoutSeconds 10
        if($normal.error){throw ($normal.error|ConvertTo-Json -Compress)}
        $position=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{left=120;top=120;width=1280;height=900}} -TimeoutSeconds 10
        if($position.error){throw ($position.error|ConvertTo-Json -Compress)}
        [System.IO.File]::WriteAllText((Join-Path (Get-KoseiSubDir 'runtime') 'copilot-user-visible.flag'),(Get-Date).ToString('s'),(New-Object System.Text.UTF8Encoding($false)))
        Write-KoseiLog "Copilot画面を表示 windowId=$windowId bounds=120,120,1280,900" 'INFO'
        return $true
    }finally{if($ws){try{$ws.Dispose()}catch{}}}
}

function Reset-KoseiEdgeWindowStateForDetection {
    param([Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string]$WsUrl)
    if ($script:KoseiWindowStateResetDone.ContainsKey($WsUrl)) { return $false }
    if ([string]$Settings.browser_display_mode -in @('foreground','offscreen')) { return $false }
    $ws=$null
    try {
        # The readiness gate may belong to a parallel worker. Never discover
        # the primary window as a substitute for a vanished worker target.
        $page = @(Get-KoseiCdpTargets -Port ([int]$Settings.cdp_port) | Where-Object {
            [string]$_.webSocketDebuggerUrl -ceq $WsUrl -and
            (Test-KoseiCopilotTargetPage -Target $_ -Settings $Settings -AllowBlankUrl)
        }) | Select-Object -First 1
        if ($null -eq $page) { throw '復旧対象のCopilotウィンドウが見つかりません。' }
        $version=Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/version" -f [int]$Settings.cdp_port) -TimeoutSec 5
        $ws=Connect-KoseiWebSocket -WebSocketUrl ([string]$version.webSocketDebuggerUrl)
        $got=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.getWindowForTarget' -Params @{targetId=[string]$page.id} -TimeoutSeconds 10
        if($got.error){throw ($got.error|ConvertTo-Json -Compress)}
        $windowId=[int]$got.result.windowId
        $r=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{windowState='normal'}} -TimeoutSeconds 10
        if($r.error){throw ($r.error|ConvertTo-Json -Compress)}
        $r=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{left=120;top=120;width=1280;height=900}} -TimeoutSeconds 10
        if($r.error){throw ($r.error|ConvertTo-Json -Compress)}
        $r=Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Browser.setWindowBounds' -Params @{windowId=$windowId;bounds=@{windowState='minimized'}} -TimeoutSeconds 10
        if($r.error){throw ($r.error|ConvertTo-Json -Compress)}
        $script:KoseiWindowStateResetDone[$WsUrl] = $true
        Write-KoseiLog ("ウィンドウ状態リセット実施 targetId=" + [string]$page.id) 'INFO'
        return $true
    } catch { Write-KoseiLog ('ウィンドウ状態リセット失敗（処理は継続）: '+$_.Exception.Message) 'WARN'; return $false }
    finally { if($ws){try{$ws.Dispose()}catch{}} }
}

function Get-KoseiEdgeProfileDir {
    $override = [Environment]::GetEnvironmentVariable('PDF_KOSEI_EDGE_PROFILE_DIR')
    if (![string]::IsNullOrWhiteSpace($override)) { return [IO.Path]::GetFullPath($override) }
    return (Get-KoseiSubDir 'edge-profile')
}

function Get-KoseiCopilotSessionPath {
    return (Join-Path (Get-KoseiSubDir 'runtime') 'copilot-session.json')
}

function Get-KoseiCopilotLaunchContext {
    $raw = [Environment]::GetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID')
    if ([string]::IsNullOrWhiteSpace($raw)) {
        return [pscustomobject]@{ present = $false; valid = $false; id = '' }
    }
    $valid = $raw -match '^[A-Fa-f0-9]{32}$'
    return [pscustomobject]@{
        present = $true
        valid = $valid
        id = if ($valid) { $raw.ToLowerInvariant() } else { '' }
    }
}

function Test-KoseiLocalPageUrl {
    param([AllowNull()][string]$Url)
    $value = [string]$Url
    if ([string]::IsNullOrWhiteSpace($value)) { return $false }
    try {
        $uri = [Uri]$value
        $hostName = [string]$uri.Host
        return @('127.0.0.1', 'localhost', '::1') -contains $hostName.ToLowerInvariant()
    } catch {
        return ($value -like '*://127.0.0.1*' -or $value -like '*://localhost*' -or $value -like '*://[::1]*')
    }
}

function Test-KoseiCopilotTargetPage {
    param(
        [AllowNull()]$Target,
        [Parameter(Mandatory=$true)]$Settings,
        [switch]$AllowBlankUrl
    )
    if ($null -eq $Target -or [string]$Target.type -ne 'page') { return $false }
    if ([string]::IsNullOrWhiteSpace([string]$Target.webSocketDebuggerUrl)) { return $false }
    $url = [string]$Target.url
    if ((Test-KoseiLocalPageUrl -Url $url) -and -not (Test-KoseiVerificationOrigin $url)) { return $false }
    if ([string]::IsNullOrWhiteSpace($url)) { return $false }
    if ($url -eq 'about:blank') { return [bool]$AllowBlankUrl }
    return ($url -match '^https?://')
}

function Test-KoseiCopilotSessionDescriptor {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [AllowNull()]$Descriptor
    )
    if ($null -eq $Descriptor -or [string]$Descriptor.schema -ne 'kosei-copilot-session-v1') { return $false }
    $port = 0
    if (-not [int]::TryParse([string]$Descriptor.cdp_port, [ref]$port) -or $port -lt 1 -or $port -gt 65535) { return $false }
    if ($port -ne [int]$Settings.cdp_port) { return $false }
    $targetId = [string]$Descriptor.target_id
    $launchId = [string]$Descriptor.launch_id
    if ([string]::IsNullOrWhiteSpace($targetId) -or $targetId -notmatch '^[A-Za-z0-9._:-]{1,200}$') { return $false }
    if ([string]::IsNullOrWhiteSpace($launchId) -or $launchId -notmatch '^[A-Fa-f0-9]{32}$') { return $false }
    $createdAt = [DateTime]::MinValue
    try { $createdAt = [DateTime]::Parse([string]$Descriptor.created_at_utc).ToUniversalTime() } catch { return $false }
    $age = [DateTime]::UtcNow - $createdAt
    # A descriptor is only a launch hint.  Old/corrupt state must never be
    # allowed to select a target by itself; callers use safe Copilot discovery.
    if ($age.TotalMinutes -gt 24 * 60 -or $age.TotalMinutes -lt -5) { return $false }
    return $true
}

function Get-KoseiCopilotSessionDescriptor {
    param([Parameter(Mandatory=$true)]$Settings)
    $path = Get-KoseiCopilotSessionPath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try {
        $raw = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        if (-not (Test-KoseiCopilotSessionDescriptor -Settings $Settings -Descriptor $raw)) { return $null }
        $port = [int]$raw.cdp_port
        $targetId = [string]$raw.target_id
        $launchId = [string]$raw.launch_id
        $createdAt = [DateTime]::MinValue
        try { $createdAt = [DateTime]::Parse([string]$raw.created_at_utc).ToUniversalTime() } catch { return $null }
        return [pscustomobject]@{
            schema = 'kosei-copilot-session-v1'
            launch_id = $launchId
            target_id = $targetId
            cdp_port = $port
            created_at_utc = $createdAt.ToString('o')
        }
    } catch {
        return $null
    }
}

function Write-KoseiCopilotSessionDescriptor {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string]$TargetId,
        [Parameter(Mandatory=$true)][string]$LaunchId
    )
    if ($TargetId -notmatch '^[A-Za-z0-9._:-]{1,200}$') { throw 'Copilot target ID が不正です。' }
    if ($LaunchId -notmatch '^[A-Fa-f0-9]{32}$') { throw 'Copilot launch ID が不正です。' }
    $path = Get-KoseiCopilotSessionPath
    $dir = Split-Path -Parent $path
    $temp = Join-Path $dir ('.copilot-session.' + [guid]::NewGuid().ToString('N') + '.tmp')
    $descriptor = [ordered]@{
        schema = 'kosei-copilot-session-v1'
        launch_id = $LaunchId
        target_id = $TargetId
        cdp_port = [int]$Settings.cdp_port
        created_at_utc = [DateTime]::UtcNow.ToString('o')
    }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    try {
        [System.IO.File]::WriteAllText($temp, ($descriptor | ConvertTo-Json -Depth 6 -Compress), $utf8)
        if ([System.IO.File]::Exists($path)) {
            try { [System.IO.File]::Replace($temp, $path, [NullString]::Value) }
            catch { Move-Item -LiteralPath $temp -Destination $path -Force }
        } else {
            [System.IO.File]::Move($temp, $path)
        }
    } finally {
        if ([System.IO.File]::Exists($temp)) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    }
    return $descriptor
}

# 冷間起動時に msedge.exe のコマンドラインURLで開いた窓を「起動所有ターゲット」として
# 吸収する。続く Target.createTarget(newWindow=true) との二重窓を防ぐため。
# 吸収対象が見つからない場合は $null を返し、呼び出し元が新規作成へフォールバックする。
function Register-KoseiExistingCopilotTarget {
    param([Parameter(Mandatory=$true)]$Settings)
    $launchContext = Get-KoseiCopilotLaunchContext
    if (-not $launchContext.present -or -not $launchContext.valid) { return $null }
    $mutex = New-Object System.Threading.Mutex($false, 'Local\PdfKoseiAssist.CopilotSession')
    $held = $false
    try {
        try { $held = $mutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $held = $true }
        if (-not $held) { throw 'Copilotセッションの作成ロックを取得できませんでした。' }
        $url = [string]$Settings.copilot_url
        $host1 = ''
        try { $host1 = ([Uri]$url).Host } catch {}
        # コマンドラインURLのタブは起動直後は about:blank として現れ、実URLへの
        # 遷移が遅れることがある。New-KoseiCopilotLaunchTarget と同じ要領で
        # 上限付きでポーリングしてから諦める。mutex保持時間を約5秒に収める。
        $candidates = @()
        $adoptDeadline = [DateTime]::UtcNow.AddSeconds(5)
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            $candidates = @(Get-KoseiCdpTargets -Port ([int]$Settings.cdp_port) | Where-Object {
                $_ -and (Test-KoseiCopilotTargetPage -Target $_ -Settings $Settings) -and
                ((Test-KoseiTrustedCopilotUrl -Url ([string]$_.url) -Settings $Settings) -or ($host1 -and ([string]$_.url) -like ("*" + $host1 + "*")) -or ([string]$_.url) -like '*copilot*')
            })
            if ($candidates.Count -gt 0) { break }
            if ([DateTime]::UtcNow -ge $adoptDeadline) { break }
            Start-Sleep -Milliseconds 250
        }
        if ($candidates.Count -eq 0) { return $null }
        $exact = @($candidates | Where-Object { [string]$_.url -eq $url })
        # 移行先（copilot.cloud.microsoft）へリダイレクト済みのタブも、信頼オリジンなら完全一致の次に優先する。
        $trustedHost = @($candidates | Where-Object { Test-KoseiTrustedCopilotUrl -Url ([string]$_.url) -Settings $Settings })
        $target = $(if ($exact.Count -gt 0) { $exact[0] } elseif ($trustedHost.Count -gt 0) { $trustedHost[0] } else { $candidates[0] })
        $targetId = [string]$target.id
        if ([string]::IsNullOrWhiteSpace($targetId)) { return $null }
        $null = Write-KoseiCopilotSessionDescriptor -Settings $Settings -TargetId $targetId -LaunchId $launchContext.id
        Write-KoseiLog ("起動コマンドライン由来のCopilotタブを起動所有ターゲットとして登録 targetId=$targetId") 'INFO'
        return $target
    } finally {
        if ($held) { try { $null = $mutex.ReleaseMutex() } catch {} }
        try { $mutex.Dispose() } catch {}
    }
}

function Select-KoseiCopilotTarget {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [AllowEmptyCollection()][object[]]$Targets,
        $SessionDescriptor = $null
    )
    $all = @($Targets | Where-Object { $null -ne $_ })
    $descriptor = if ($null -ne $SessionDescriptor) { $SessionDescriptor } else { Get-KoseiCopilotSessionDescriptor -Settings $Settings }
    $descriptorValid = $descriptor -and (Test-KoseiCopilotSessionDescriptor -Settings $Settings -Descriptor $descriptor)
    $launchContext = Get-KoseiCopilotLaunchContext
    if ($launchContext.present) {
        # An ordinary app launch is strict: only the descriptor written by
        # this process launch may authorize a target.  Missing, corrupt,
        # stale, mismatched, or vanished state returns no page; Get-Page then
        # creates one replacement instead of falling back to an old tab.
        if ($launchContext.valid -and $descriptorValid -and
            ([string]$descriptor.launch_id -ieq [string]$launchContext.id)) {
            $owned = @($all | Where-Object { [string]$_.id -eq [string]$descriptor.target_id })
            if ($owned.Count -gt 0 -and (Test-KoseiCopilotTargetPage -Target $owned[0] -Settings $Settings -AllowBlankUrl)) {
                return $owned[0]
            }
            if (Get-Command Write-KoseiLog -ErrorAction SilentlyContinue) {
                Write-KoseiLog ("現在の起動用Copilotターゲットを利用できないため再作成 targetId=$([string]$descriptor.target_id)") 'WARN'
            }
        } elseif (Get-Command Write-KoseiLog -ErrorAction SilentlyContinue) {
            Write-KoseiLog '現在の起動IDに一致するCopilotセッション記述子がないため再作成' 'WARN'
        }
        return $null
    }
    $url = [string]$Settings.copilot_url
    $host1 = ''
    try { $host1 = ([Uri]$url).Host } catch {}
    # Callers without a launch identity are legacy/tool callers.  Preserve
    # their historical Copilot-first discovery: a persisted descriptor must
    # never make about:blank or an unrelated HTTPS page outrank a real
    # Copilot/configured-host target.
    # 信頼オリジン（設定URLと移行ペア m365/copilot.cloud.microsoft）のホスト完全一致を最優先にする。
    $pages = @($all | Where-Object {
        $_ -and (Test-KoseiCopilotTargetPage -Target $_ -Settings $Settings) -and
        (Test-KoseiTrustedCopilotUrl -Url ([string]$_.url) -Settings $Settings)
    })
    if ($pages.Count -gt 0) { return $pages[0] }
    $pages = @($all | Where-Object {
        $_ -and (Test-KoseiCopilotTargetPage -Target $_ -Settings $Settings) -and
        (($host1 -and ([string]$_.url) -like ("*" + $host1 + "*")) -or ([string]$_.url) -like '*copilot*')
    })
    if ($pages.Count -gt 0) { return $pages[0] }

    # A descriptor may still be useful to a benchmark/tool caller when its
    # target is itself a safe Copilot/configured-host page.  Do not use the
    # descriptor's target merely because the descriptor schema is valid:
    # about:blank is only acceptable in the strict current-launch branch
    # above, and unrelated HTTPS pages are not Copilot authorization.
    if ($descriptorValid) {
        $owned = @($all | Where-Object { [string]$_.id -eq [string]$descriptor.target_id })
        if ($owned.Count -gt 0 -and (Test-KoseiCopilotTargetPage -Target $owned[0] -Settings $Settings)) {
            $ownedUrl = [string]$owned[0].url
            $ownedIsSafe = (Test-KoseiTrustedCopilotUrl -Url $ownedUrl -Settings $Settings) -or ($host1 -and $ownedUrl -like ("*" + $host1 + "*")) -or ($ownedUrl -like '*copilot*')
            if ($ownedIsSafe) { return $owned[0] }
        }
        if (Get-Command Write-KoseiLog -ErrorAction SilentlyContinue) {
            Write-KoseiLog ("記録済みCopilotターゲットを利用できないため安全な探索へ移行 targetId=$([string]$descriptor.target_id)") 'WARN'
        }
    } elseif ($descriptor -and (Get-Command Write-KoseiLog -ErrorAction SilentlyContinue)) {
        Write-KoseiLog 'Copilotセッション記述子が不正または期限切れのため安全な探索へ移行' 'WARN'
    }

    # Sign-in redirects can temporarily leave the configured host.  Preserve
    # the existing fallback, but never allow the app's localhost page.
    $pages = @($all | Where-Object {
        $_ -and (Test-KoseiCopilotTargetPage -Target $_ -Settings $Settings) -and
        ([string]$_.url -match '^https?://') -and
        ([string]$_.url -notlike '*://127.0.0.1*') -and
        ([string]$_.url -notlike '*://localhost*')
    })
    if ($pages.Count -gt 0) { return $pages[0] }
    return $null
}

function New-KoseiCopilotLaunchTarget {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [switch]$Force
    )
    $mutex = New-Object System.Threading.Mutex($false, 'Local\PdfKoseiAssist.CopilotSession')
    $held = $false
    $createdTargetId = ''
    $browserWs = ''
    try {
        try { $held = $mutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $held = $true }
        if (-not $held) { throw 'Copilotセッションの作成ロックを取得できませんでした。' }

        $launchContext = Get-KoseiCopilotLaunchContext
        if ($launchContext.present -and -not $launchContext.valid) {
            throw '現在のCopilot起動IDが不正です。'
        }
        if (-not $Force -and $launchContext.present -and $launchContext.valid) {
            $existingDescriptor = Get-KoseiCopilotSessionDescriptor -Settings $Settings
            if ($existingDescriptor -and [string]$existingDescriptor.launch_id -ieq [string]$launchContext.id) {
                $existing = @(Get-KoseiCdpTargets -Port ([int]$Settings.cdp_port) | Where-Object {
                    [string]$_.id -eq [string]$existingDescriptor.target_id -and
                    (Test-KoseiCopilotTargetPage -Target $_ -Settings $Settings -AllowBlankUrl)
                }) | Select-Object -First 1
                if ($existing) { return $existing }
            }
        }

        $port = [int]$Settings.cdp_port
        if (-not (Test-KoseiDevTools -Port $port)) { throw 'Copilot用EdgeのCDPが起動していません。' }
        $version = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/version" -f $port) -TimeoutSec 5
        $browserWs = [string]$version.webSocketDebuggerUrl
        if ([string]::IsNullOrWhiteSpace($browserWs)) { throw 'ブラウザのWebSocketを取得できません。' }
        $background = $false
        try { $background = ([string]$Settings.browser_display_mode -ne 'foreground') } catch {}
        $launchParams = @{
            url = [string]$Settings.copilot_url
            newWindow = $true
            background = $background
        }
        if ([string]$Settings.browser_display_mode -eq 'offscreen') {
            $launchParams.left=-32000; $launchParams.top=0; $launchParams.width=1280; $launchParams.height=900
            $launchParams.background=$false
        }
        $created = Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Target.createTarget' -Params $launchParams -TimeoutSeconds 30
        if ($created.error) { throw ('起動用Copilotターゲットを作れませんでした: ' + ($created.error | ConvertTo-Json -Compress)) }
        $targetId = [string]$created.result.targetId
        if ([string]::IsNullOrWhiteSpace($targetId)) { throw '起動用CopilotターゲットIDを取得できませんでした。' }
        $createdTargetId = $targetId
        $target = $null
        for ($i = 0; $i -lt 60; $i++) {
            $target = @(Get-KoseiCdpTargets -Port $port | Where-Object { [string]$_.id -eq $targetId -and (Test-KoseiCopilotTargetPage -Target $_ -Settings $Settings -AllowBlankUrl) }) | Select-Object -First 1
            if ($target) { break }
            Start-Sleep -Milliseconds 250
        }
        if ($null -eq $target) { throw ('起動用Copilotターゲットが見つかりません: ' + $targetId) }
        $launchId = if ($launchContext.present) { $launchContext.id } else { [guid]::NewGuid().ToString('N') }
        $null = Write-KoseiCopilotSessionDescriptor -Settings $Settings -TargetId $targetId -LaunchId $launchId
        Write-KoseiLog ("起動用Copilotターゲットを登録 targetId=$targetId launchId=$launchId") 'INFO'
        return $target
    } catch {
        # Roll back only a target created by this invocation. A reused target
        # belongs to the caller and must survive descriptor/discovery errors.
        if (-not [string]::IsNullOrWhiteSpace($createdTargetId)) {
            try {
                $closed = Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Target.closeTarget' -Params @{targetId=$createdTargetId} -TimeoutSeconds 10
                if ($closed.error -or -not $closed.result.success) { throw 'target close failed' }
            } catch { Write-KoseiLog ("起動失敗後の新規target回収に失敗 targetId=$createdTargetId : " + $_.Exception.Message) 'WARN' }
        }
        throw
    } finally {
        if ($held) { try { $null = $mutex.ReleaseMutex() } catch {} }
        try { $mutex.Dispose() } catch {}
    }
}

# 起動のたびに新しい Copilot の窓を用意する（前回の会話や状態を引き継がないため）。前の起動が残した窓は閉じないと、
# 初回セットアップで2つ、「送る」のたびに1つずつ増えていく（実機で3つ重なっていた）。
# 残すのは今回の起動の窓だけ。閉じるのは Copilot・サインインのページだけで、アプリの画面やほかのページには触れない。
function Close-KoseiStaleCopilotWindows {
    param([Parameter(Mandatory=$true)]$Settings,[Parameter(Mandatory=$true)][AllowEmptyString()][string]$KeepTargetId)
    if ([string]::IsNullOrWhiteSpace($KeepTargetId)) { return 0 }
    $port = [int]$Settings.cdp_port
    $host1 = ''
    try { $host1 = ([Uri][string]$Settings.copilot_url).Host } catch {}
    $closed = 0
    foreach ($t in @(Get-KoseiCdpTargets -Port $port)) {
        if ($null -eq $t -or [string]$t.type -ne 'page' -or [string]$t.id -eq $KeepTargetId) { continue }
        $u = [string]$t.url
        if (Test-KoseiLocalPageUrl -Url $u) { continue }
        # 個人用 Copilot のサインインは login.live.com を経由する（実測 2026-12）。途中で止まった窓も閉じる。
        $isCopilot = (Test-KoseiTrustedCopilotUrl -Url $u -Settings $Settings) -or ($host1 -and $u -like ('*' + $host1 + '*')) -or ($u -like '*copilot*') -or ($u -like '*login.microsoftonline.com*') -or ($u -like '*://login.live.com/*')
        if (-not $isCopilot) { continue }
        try { $null = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/close/{1}" -f $port, [string]$t.id) -TimeoutSec 5; $closed++ } catch {}
    }
    if ($closed -gt 0) { Write-KoseiLog ("前の起動が残した Copilot の窓を閉じました: " + $closed + "件") 'INFO' }
    return $closed
}

function Start-KoseiCopilotEdge {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [switch]$FreshLaunchTarget
    )
    $port = [int]$Settings.cdp_port
    $url = [string]$Settings.copilot_url
    if (Test-KoseiDevTools -Port $port) {
        if ($FreshLaunchTarget) {
            $page = New-KoseiCopilotLaunchTarget -Settings $Settings -Force
            try { $null = Close-KoseiStaleCopilotWindows -Settings $Settings -KeepTargetId ([string]$page.id) } catch {}
            try { $null = Set-KoseiEdgeWindowMinimized -Settings $Settings -Page $page -Reason 'startup' } catch {}
        }
        return
    }
    $edge = Get-KoseiEdgePath
    $userData = Get-KoseiEdgeProfileDir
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
    # Only the offline fixture uses a disposable browser. No product or live profile changes.
    if ((Test-KoseiVerificationOrigin $url) -and $userData -match '\\verify-run-[a-f0-9]{32}\\data\\edge-profile$' -and
        $userData.StartsWith(([IO.Path]::GetTempPath().TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) {
        $args += @('--disable-background-mode', '--disable-background-networking', '--disable-component-update',
                   '--disable-extensions', '--disable-breakpad', '--disable-crash-reporter', '--disable-crashpad-for-testing')
    }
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
    if ($FreshLaunchTarget) {
        $page = $null
        try { $page = Register-KoseiExistingCopilotTarget -Settings $Settings } catch {
            Write-KoseiLog ("既存Copilotタブの吸収に失敗しました: " + $_.Exception.Message) 'WARN'
        }
        if ($null -eq $page) { $page = New-KoseiCopilotLaunchTarget -Settings $Settings -Force }
        try { $null = Close-KoseiStaleCopilotWindows -Settings $Settings -KeepTargetId ([string]$page.id) } catch {}
        try { $null = Set-KoseiEdgeWindowMinimized -Settings $Settings -Page $page -Reason 'startup' } catch {}
        return
    }
    # -FreshLaunchTarget 以外の冷間起動経路(-NoWarmup後の初回ジョブ等)でも
    # コマンドラインURL窓とcreateTarget窓の二重化が起きるため、こちらでも先に吸収する。
    try { $null = Register-KoseiExistingCopilotTarget -Settings $Settings } catch {
        Write-KoseiLog ("既存Copilotタブの吸収に失敗しました: " + $_.Exception.Message) 'WARN'
    }
    try{$page=Get-KoseiCopilotPage -Settings $Settings;$null=Set-KoseiEdgeWindowMinimized -Settings $Settings -Page $page -Reason 'startup'}catch{}
}

# ---------------------------------------------------------------------
# CDPターゲット選択（規約2・4）
# ---------------------------------------------------------------------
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

function Get-KoseiCopilotPage {
    param([Parameter(Mandatory=$true)]$Settings)
    $port = [int]$Settings.cdp_port
    $url = [string]$Settings.copilot_url
    $host1 = ([Uri]$url).Host
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        $targets = @(Get-KoseiCdpTargets -Port $port)
        $selected = Select-KoseiCopilotTarget -Settings $Settings -Targets $targets
        if ($null -ne $selected) { return $selected }
        $launchContext = Get-KoseiCopilotLaunchContext
        if ($launchContext.present) {
            try {
                $replacement = New-KoseiCopilotLaunchTarget -Settings $Settings
                if ($null -ne $replacement) { return $replacement }
            } catch {
                Write-KoseiLog ("現在の起動用Copilotターゲットを再作成できないため安全に停止: " + $_.Exception.Message) 'ERROR'
                throw '現在の起動用Copilotターゲットを取得できませんでした。Edge/CDPを確認して再実行してください。'
            }
        }
        $created = $false
        foreach ($method in @('Put', 'Get')) {
            try {
                $null = Invoke-WebRequest -UseBasicParsing -Method $method -Uri ("http://127.0.0.1:$port/json/new?" + [Uri]::EscapeUriString($url)) -TimeoutSec 5
                $created = $true; break
            } catch {}
        }
        Write-KoseiLog "Copilotタブが無いため作成を試行 attempt=$attempt created=$created" 'WARN'
        Start-Sleep -Seconds 2
    }
    throw 'Copilotページ（CDPターゲット）を取得できませんでした。'
}

# 特定のターゲットIDのページを引き直す。
#
# ⚠️ Get-KoseiCopilotPage は「条件に合う最初のページ」を返す。1ウィンドウなら
#    それでよいが、ワーカーごとに別ウィンドウを持たせると**他のワーカーの窓を掴む**。
#    復旧経路（回答取得のCDPエラーが続いたときの再取得）でこれが起きると、
#    2つのワーカーが同じチャットへ書き込み、どちらの回答も壊れる。
#    自分のターゲットを id で引き直せるようにしておく。
function Get-KoseiCopilotPageById {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string]$TargetId
    )
    $port = [int]$Settings.cdp_port
    foreach ($target in @(Get-KoseiCdpTargets -Port $port)) {
        if (([string]$target.id) -eq $TargetId -and (Test-KoseiCopilotTargetPage -Target $target -Settings $Settings -AllowBlankUrl)) {
            return $target
        }
    }
    throw ("CDPターゲット " + $TargetId + " が見つかりません（ウィンドウが閉じられた可能性があります）。")
}

# ワーカー数ぶんの Copilot ページを用意する（引き継ぎ書 §6.4 #1）。
#
# 先頭は既存のページを使い回す（ウォームアップ済みのため）。2つ目以降は
# **必ず別ウィンドウ**として作る。
#
# ⚠️ 同じウィンドウにタブを並べてはいけない。裏のタブは visibilityState=hidden になり、
#    getBoundingClientRect が 0、innerText が空になる。実測で「画面には見えているのに
#    1文字も取れない」に陥った。占有判定は Start-KoseiEdge の
#    --disable-features=CalculateNativeWinOcclusion 等で無効化してある。
function New-KoseiCopilotWorkerPages {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][int]$Count,
        [int]$ReadyTimeoutSeconds = 180
    )
    if ($Count -lt 1) { throw 'ワーカー数は1以上にしてください。' }
    Start-KoseiCopilotEdge -Settings $Settings
    $port = [int]$Settings.cdp_port
    $pages = @()
    $pages += ,(Get-KoseiCopilotPage -Settings $Settings)
    if ($Count -eq 1) { return $pages }

    $version = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/version" -f $port) -TimeoutSec 5
    $browserWs = [string]$version.webSocketDebuggerUrl
    if ([string]::IsNullOrWhiteSpace($browserWs)) { throw 'ブラウザのWebSocketを取得できません。' }

    # ⚠️ ここで作った窓は、呼び出し側が Close-KoseiCopilotWorkerPages で**必ず閉じること**。
    #    途中で失敗した場合は、自分が作った分をここで閉じてから投げ直す（作りかけを残さない）。
    $createdIds = New-Object System.Collections.Generic.List[string]
    try {
        for ($w = 1; $w -lt $Count; $w++) {
            $created = Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Target.createTarget' -Params @{ url = [string]$Settings.copilot_url; newWindow = $true; background = $true } -TimeoutSeconds 30
            if ($created.error) { throw ('ワーカー用ウィンドウを作れませんでした: ' + ($created.error | ConvertTo-Json -Compress)) }
            $newId = [string]$created.result.targetId
            $createdIds.Add($newId)
            $page = $null
            for ($i = 0; $i -lt 60; $i++) {
                Start-Sleep -Milliseconds 500
                try { $page = Get-KoseiCopilotPageById -Settings $Settings -TargetId $newId; break } catch {}
            }
            if ($null -eq $page) { throw ('作ったターゲットが見つかりません: ' + $newId) }
            $ok = Wait-KoseiCopilotInputReady -WsUrl ([string]$page.webSocketDebuggerUrl) -Settings $Settings -TimeoutSeconds $ReadyTimeoutSeconds
            if (-not $ok) { throw ('worker' + $w + ' の Copilot が準備できませんでした（サインインが必要かもしれません）。') }
            $pages += ,$page
        }
    } catch {
        foreach ($leftover in $createdIds) {
            try { $null = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/close/{1}" -f $port, $leftover) -TimeoutSec 5 } catch {}
        }
        throw
    }

    # ⚠️ **窓を重ねてはいけない。完全に覆われた窓は hidden になり、そこに割り当てた
    #    パケットは添付チップすら出ない。**
    #
    #    実測 2026-08-07（10秒ごとに14回サンプル）:
    #      w727298500（元からある窓） visible 2 / hidden 12 / チップ 0
    #      w727299676（ワーカー）     visible 12 / hidden 0
    #      w727299681（ワーカー）     visible 12 / hidden 0
    #      w727299686（ワーカー）     visible 12 / hidden 0 / チップ 2
    #    後から作った窓が元の窓の真上に来て、元の窓だけが完全に隠れていた。
    #    その窓の添付は80秒待っても `chips:0`・アップロード要求ゼロで落ちる。
    #
    #    ⚠️ 起動オプションでは防げない。--disable-backgrounding-occluded-windows も
    #       --disable-features=CalculateNativeWinOcclusion も**入っている**のに hidden になる。
    #       Edge 151 では占有された窓の visibilityState は hidden のままである。
    #       → 位置をずらして「完全に覆われた窓」を作らない、が確実。
    $step = 48
    for ($w = 0; $w -lt $pages.Count; $w++) {
        try {
            $got = Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Browser.getWindowForTarget' -Params @{ targetId = [string]$pages[$w].id } -TimeoutSeconds 10
            if ($got.error) { continue }
            $windowId = [int]$got.result.windowId
            $b = $got.result.bounds
            # 最小化されている窓は触らない（利用者が意図して畳んでいることがある）
            if ([string]$b.windowState -eq 'minimized') { continue }
            $null = Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Browser.setWindowBounds' -Params @{
                windowId = $windowId
                bounds = @{ left = ([int]$b.left + $step * $w); top = ([int]$b.top + $step * $w); windowState = 'normal' }
            } -TimeoutSeconds 10
        } catch { Write-KoseiLog ("ワーカー窓の位置をずらせませんでした worker=$w : " + $_.Exception.Message) 'WARN' }
    }

    # 可視性を必ず記録する。1つでも hidden なら回答本体を読めず、静かに全滅する。
    for ($w = 0; $w -lt $pages.Count; $w++) {
        $vis = ''
        try {
            $js = "(() => JSON.stringify({ state: document.visibilityState, w: innerWidth, h: innerHeight }))()"
            $vis = [string](Invoke-KoseiCdpEval -WebSocketUrl ([string]$pages[$w].webSocketDebuggerUrl) -Expression $js -TimeoutSeconds 15)
        } catch { $vis = 'eval失敗: ' + $_.Exception.Message }
        $level = if ($vis -like '*hidden*') { 'WARN' } else { 'INFO' }
        Write-KoseiLog ("ワーカーページ worker=$w target=$([string]$pages[$w].id) 可視性=$vis") $level
    }
    return $pages
}

# ワーカー用ウィンドウの後始末。New-KoseiCopilotWorkerPages と必ず対で呼ぶ。
#
# ⚠️ 閉じないと、レビュー1回ごとに（ワーカー数−1）個のEdgeウィンドウが残り続ける。
#    実測（2026-08-05）: ベンチマークを6本回した時点で専用プロファイルのウィンドウが**32個**、
#    msedge.exe が**62プロセス**になっていた。CDPの /json では「ページ」に見えるが、
#    newWindow=$true で作っているので実体は別ウィンドウで、利用者からは
#    「アプリを使うほどEdgeの画面が際限なく増える」という形で出る。
#
# 閉じてはいけないもの:
#   - $Pages[0] … 既存のウォームアップ済み画面。アプリが次のジョブでも使い回す
#   - アプリ画面(127.0.0.1 / localhost) … 閉じると beforeunload が /__page-closed を送り、
#     サーバーが2秒後に停止する（§Reset-App と同じ理由）。ここへ来ることは無いはずだが、
#     掴み間違い（Get-KoseiCopilotPage のフォールバック）を考えて念のため弾く
function Close-KoseiCopilotWorkerPages {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        $Pages
    )
    $list = @($Pages)
    if ($list.Count -le 1) { return }
    $port = [int]$Settings.cdp_port
    $closed = 0
    for ($w = 1; $w -lt $list.Count; $w++) {
        $page = $list[$w]
        if ($null -eq $page) { continue }
        $id = [string]$page.id
        if ([string]::IsNullOrWhiteSpace($id)) { continue }
        $url = [string]$page.url
        if ($url -like '*://127.0.0.1*' -or $url -like '*://localhost*') {
            Write-KoseiLog ("ワーカーページの後始末: アプリ画面なので閉じません target=$id url=$url") 'WARN'
            continue
        }
        try {
            $null = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/close/{1}" -f $port, $id) -TimeoutSec 5
            $closed++
        } catch {
            Write-KoseiLog ("ワーカーページを閉じられませんでした target=$id : " + $_.Exception.Message) 'WARN'
        }
    }
    Write-KoseiLog ("ワーカーページを後始末しました closed=$closed/$($list.Count - 1)") 'INFO'
}

# CDP接続が壊れた後に、パケットを続けられるページを用意し直す。
#
# - Edge/DevTools が落ちていれば起動し直す（Start-KoseiCopilotEdge）。
# - $Page が無い（逐次実行）なら、ここでは Edge を起こすだけ。ページは次のリクエストが
#   Get-KoseiCopilotPage で解決する（起動所有ターゲットが消えていれば作り直される）。
# - $Page があり、同じターゲットが生きていて実際に読めるなら、それをそのまま使う。
# - 消えていれば新しい窓を作り、**同じページオブジェクトの id / URL を書き換える**。
#   並列ワーカーの後続パケットと Close-KoseiCopilotWorkerPages の後始末が新しい窓を見るようにするため。
#   古いターゲットは（残っていれば）閉じる。窓を増やし続けない。
# 戻り値: [pscustomobject]@{ page; replaced; reason }
function Restore-KoseiCopilotPage {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        $Page = $null,
        [int]$ReadyTimeoutSeconds = 180
    )
    Start-KoseiCopilotEdge -Settings $Settings
    if ($null -eq $Page) { return [pscustomobject]@{ page = $null; replaced = $false; reason = 'resolve-on-next-request' } }
    $port = [int]$Settings.cdp_port
    $oldId = [string]$Page.id
    $probeError = ''
    if (-not [string]::IsNullOrWhiteSpace($oldId)) {
        try {
            $live = Get-KoseiCopilotPageById -Settings $Settings -TargetId $oldId
            $liveWs = [string]$live.webSocketDebuggerUrl
            # /json に載っているだけではソケットが使える保証にならない。実際に読んでから採用する。
            $null = Get-KoseiMainText -WsUrl $liveWs
            $Page.webSocketDebuggerUrl = $liveWs
            try { $Page.url = [string]$live.url } catch {}
            Write-KoseiLog ("CDP復旧: 同じCopilotターゲットへ再接続しました targetId=$oldId") 'WARN'
            return [pscustomobject]@{ page = $Page; replaced = $false; reason = 'same-target' }
        } catch { $probeError = [string]$_.Exception.Message }
    }
    Write-KoseiLog ("CDP復旧: 元のCopilotターゲットを使えないため新しい窓を用意します targetId=$oldId reason=$probeError") 'WARN'
    if (-not [string]::IsNullOrWhiteSpace($oldId)) {
        try { $null = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/close/{1}" -f $port, $oldId) -TimeoutSec 5 } catch {}
    }
    $version = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/version" -f $port) -TimeoutSec 5
    $browserWs = [string]$version.webSocketDebuggerUrl
    if ([string]::IsNullOrWhiteSpace($browserWs)) { throw (New-KoseiFailureException -Kind 'cdp_transport' -Message 'CDP復旧: ブラウザのWebSocketを取得できません。') }
    $created = Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Target.createTarget' -Params @{ url = [string]$Settings.copilot_url; newWindow = $true; background = $true } -TimeoutSeconds 30
    if ($created.error) { throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ('CDP復旧: 新しいCopilot窓を作れませんでした: ' + ($created.error | ConvertTo-Json -Compress))) }
    $newId = [string]$created.result.targetId
    $newPage = $null
    try {
        for ($i = 0; $i -lt 60; $i++) {
            try { $newPage = Get-KoseiCopilotPageById -Settings $Settings -TargetId $newId; break } catch { Start-Sleep -Milliseconds 500 }
        }
        if ($null -eq $newPage) { throw (New-KoseiFailureException -Kind 'cdp_transport' -Message ('CDP復旧: 作った窓が見つかりません: ' + $newId)) }
        $ok = Wait-KoseiCopilotInputReady -WsUrl ([string]$newPage.webSocketDebuggerUrl) -Settings $Settings -TimeoutSeconds $ReadyTimeoutSeconds
        if (-not $ok) { throw (New-KoseiFailureException -Kind 'cdp_transport' -Message 'CDP復旧: 新しいCopilot窓が準備できませんでした（サインインが必要かもしれません）。') }
    } catch {
        try { $null = Invoke-RestMethod -UseBasicParsing -Uri ("http://127.0.0.1:{0}/json/close/{1}" -f $port, $newId) -TimeoutSec 5 } catch {}
        throw
    }
    # 起動所有ターゲットが消えた場合は、記述子も新しい窓へ付け替える（次の Get-KoseiCopilotPage が別の窓を作らないように）。
    try {
        $launchContext = Get-KoseiCopilotLaunchContext
        $descriptor = Get-KoseiCopilotSessionDescriptor -Settings $Settings
        if ($launchContext.present -and $launchContext.valid -and $descriptor -and [string]$descriptor.target_id -eq $oldId) {
            $null = Write-KoseiCopilotSessionDescriptor -Settings $Settings -TargetId $newId -LaunchId $launchContext.id
        }
    } catch { Write-KoseiLog ("CDP復旧: セッション記述子の付け替えに失敗: " + $_.Exception.Message) 'WARN' }
    $Page.id = $newId
    $Page.webSocketDebuggerUrl = [string]$newPage.webSocketDebuggerUrl
    try { $Page.url = [string]$newPage.url } catch {}
    Write-KoseiLog ("CDP復旧: 新しいCopilot窓へ切り替えました oldTargetId=$oldId newTargetId=$newId") 'WARN'
    return [pscustomobject]@{ page = $Page; replaced = $true; reason = 'new-target' }
}

# ---------------------------------------------------------------------
# WebSocket / CDPメソッド
# ---------------------------------------------------------------------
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

# Copilot のページを別の URL へ入れ直す Page.navigate。
#
# ⚠️ 素の Page.navigate（Invoke-KoseiCdpMethod）は使わない。ページに beforeunload があり、
#    利用者操作の扱い（userGesture:true の評価・クリック）を一度でも受けていると、
#    「このサイトを離れますか?」のダイアログが出て Page.navigate が返らず、
#    **その後の Runtime.evaluate もすべて応答タイムアウトになる**（閉じるまでページの JS が止まる）。
#    実測（2026-11-04, Edge headless, 同一オリジンの検証ページ）:
#      - 素の Page.navigate → 応答なし。以後 Runtime.evaluate は毎回時間切れ
#      - 別の接続からの Page.handleJavaScriptDialog は "No dialog is showing"（開いた時に Page.enable
#        していた接続にしか通知されず、後からは閉じられない）。後から送る Page.enable も返らない
#      - 同じ接続で Page.enable → Page.navigate し、Page.javascriptDialogOpening を受けて
#        Page.handleJavaScriptDialog {accept:true} を送ると、遷移が通り、ページも応答する
#    なのでダイアログは「開く前に、同じ接続で」受ける。入れ直すのが目的なので accept（離れる）でよい。
# ⚠️ Page.enable が返らない（すでにページが止まっている）ときは、接続を張り直して素の Page.navigate に倒す。
#    alert で止まったページは、素の Page.navigate で入れ直せば戻る（同じ実測）。
function Invoke-KoseiCdpNavigate {
    param(
        [Parameter(Mandatory=$true)][string]$WebSocketUrl,
        [Parameter(Mandatory=$true)][string]$Url,
        [int]$TimeoutSeconds = 30,
        [int]$EnableTimeoutSeconds = 5
    )
    $ws = Connect-KoseiWebSocket -WebSocketUrl $WebSocketUrl
    try {
        $enabled = $false
        try {
            $r = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Page.enable' -TimeoutSeconds $EnableTimeoutSeconds
            $enabled = -not $r.error
        } catch {
            if (-not (Test-KoseiCdpResponseTimeout -ErrorRecord $_)) { throw }
        }
        if (-not $enabled) {
            # 時間切れのソケットは使えない（受信の取り消しで Aborted になる）。張り直して素の遷移を送る。
            Write-KoseiLog 'Page.enable が応答しないため、ダイアログ処理なしで Page.navigate を送ります' 'WARN'
            try { $ws.Dispose() } catch {}
            $ws = $null
            $ws = Connect-KoseiWebSocket -WebSocketUrl $WebSocketUrl
            return (Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Page.navigate' -Params @{ url = $Url } -TimeoutSeconds $TimeoutSeconds)
        }
        $socket = $ws
        $onEvent = {
            param($evt)
            if ([string]$evt.method -ne 'Page.javascriptDialogOpening') { return }
            Write-KoseiLog ("Page.navigate 中にダイアログが出たため閉じます type=" + [string]$evt.params.type) 'WARN'
            $null = Send-KoseiCdpRequest -WebSocket $socket -Method 'Page.handleJavaScriptDialog' -Params @{ accept = $true }
        }
        return (Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'Page.navigate' -Params @{ url = $Url } -TimeoutSeconds $TimeoutSeconds -OnEvent $onEvent)
    } finally {
        if ($null -ne $ws) { try { $ws.Dispose() } catch {} }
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
#           自分の遷移で出るものは Invoke-KoseiCdpNavigate が開く前に受ける。ここで閉じられない
#           ダイアログで止まったページは、準備ゲートが cdp_transport で投げ、ReviewJob の CDP 復旧（窓の作り直し）に任せる。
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

# ページを変えない読み取り専用の式（と、何度実行しても同じ結果になるフォーカス）だけに使う Runtime.evaluate。
#
# ⚠️ Copilot は長い回答の描画・新しいチャットの読み込み直後に、メインスレッドが十数秒ふさがることがある。
#    その間の Runtime.evaluate は応答が返らず「CDP応答タイムアウト：Runtime.evaluate」になるが、
#    ページもソケットも生きているので、少し待って接続を張り直せば読める。
#    1回の詰まりでパケット（送信先の確認・送信直前の基準長など）を落とさないよう、
#    **応答タイムアウトのときだけ**1回やり直す。2回目も応答が無ければそのまま投げる（接続の復旧は呼び出し側）。
# ⚠️ クリック・入力などページを変える式には使わない。1回目が遅れて実行されると二重操作になる。
function Invoke-KoseiCdpReadEval {
    param(
        [Parameter(Mandatory=$true)][string]$WebSocketUrl,
        [Parameter(Mandatory=$true)][string]$Expression,
        [int]$TimeoutSeconds = 30,
        [string]$Label = 'read',
        [int]$TimeoutRetries = 1,
        [int]$RetryDelayMilliseconds = 1000
    )
    for ($attempt = 0; ; $attempt++) {
        try {
            return (Invoke-KoseiCdpEval -WebSocketUrl $WebSocketUrl -Expression $Expression -TimeoutSeconds $TimeoutSeconds)
        } catch {
            if ($attempt -ge $TimeoutRetries -or -not (Test-KoseiCdpResponseTimeout -ErrorRecord $_)) { throw }
            Write-KoseiLog ("CDP応答タイムアウト（読み取り）。ページが一時的にふさがっているとみて、接続を張り直して再試行します label=$Label timeoutSec=$TimeoutSeconds retry=$($attempt + 1)/$TimeoutRetries") 'WARN'
            if ($RetryDelayMilliseconds -gt 0) { Start-Sleep -Milliseconds $RetryDelayMilliseconds }
        }
    }
}

# Fast explicitly binds one loopback origin. The same application still checks
# the origin before reading, attaching or sending through CDP.
function Test-KoseiVerificationOrigin([string]$Url) {
    if ($env:PDF_KOSEI_VERIFY_MODE -ne 'fast' -or $env:PDF_KOSEI_VERIFY_ORIGIN -notmatch '^http://127\.0\.0\.1:\d{4,5}$') { return $false }
    $uri = $null
    return ([Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri) -and !$uri.UserInfo -and
        $uri.GetLeftPart([UriPartial]::Authority) -ceq $env:PDF_KOSEI_VERIFY_ORIGIN)
}

function Get-KoseiCanonicalHttpsOrigin {
    param([Parameter(Mandatory=$true)][string]$Url)
    $uri = $null
    try { $uri = [Uri]$Url } catch { throw ("URLが不正です: " + $Url) }
    if (-not $uri.IsAbsoluteUri -or [string]::IsNullOrWhiteSpace([string]$uri.Host)) {
        throw ("絶対URLではありません: " + $Url)
    }
    if (Test-KoseiVerificationOrigin $Url) { return $env:PDF_KOSEI_VERIFY_ORIGIN }
    if ([string]$uri.Scheme -ne 'https') {
        throw ("HTTPSではありません: " + $Url)
    }
    if (-not [string]::IsNullOrWhiteSpace([string]$uri.UserInfo)) {
        throw ("ユーザー情報を含むURLは許可されません: " + $Url)
    }
    $hostName = ([string]$uri.IdnHost).ToLowerInvariant()
    return ('https://{0}:{1}' -f $hostName, [int]$uri.Port)
}

# M365 Copilot Web のプライマリURLは m365.cloud.microsoft → copilot.cloud.microsoft へ移行中
# （Message Center MC1462915）。m365.cloud.microsoft/chat/ は新URLへリダイレクトされ得るので、
# この2オリジンは「同じ信頼グループ」として扱う。前方一致・部分一致・サブドメインは許可しない。
# https・標準ポート(443)の完全一致だけ。設定URLがこのグループ外なら従来どおり単一オリジン一致。
#
# 個人用 Copilot（copilot.microsoft.com）は copilot.com へ 301 リダイレクトされる（実測 2026-12）。
# この2オリジンは**職場グループとは別の**信頼グループにする。グループ内の相互リダイレクトだけを信頼し、
# グループをまたぐ遷移（職場設定で個人 Copilot へ着地／個人設定で職場 M365 へ着地）は信頼しない。
# 職場の資料を個人アカウントの Copilot へ送らない（逆も同じ）ための境界。
$script:KoseiCopilotTrustedOriginGroups = @(
    ,@('https://m365.cloud.microsoft:443', 'https://copilot.cloud.microsoft:443')
    ,@('https://copilot.microsoft.com:443', 'https://copilot.com:443')
)

# 設定 trusted_copilot_origins（任意）を検証して正規形の配列にする。
# https のオリジンだけを受け付ける（パス・クエリ・フラグメント・ユーザー情報つきは捨てる）。
function Get-KoseiConfiguredTrustedOrigins {
    param([AllowNull()]$Settings)
    $out = New-Object System.Collections.Generic.List[string]
    if ($null -eq $Settings) { return @() }
    $raw = $null
    try { $raw = $Settings.trusted_copilot_origins } catch {}
    foreach ($value in @($raw)) {
        $text = [string]$value
        if ([string]::IsNullOrWhiteSpace($text)) { continue }
        $ok = $false
        try {
            $uri = [Uri]$text.Trim()
            $ok = $uri.IsAbsoluteUri -and [string]$uri.Scheme -eq 'https' -and [string]::IsNullOrEmpty([string]$uri.UserInfo) -and
                (@('', '/') -contains [string]$uri.AbsolutePath) -and [string]::IsNullOrEmpty([string]$uri.Query) -and
                [string]::IsNullOrEmpty([string]$uri.Fragment) -and -not $text.Contains('*')
        } catch { $ok = $false }
        if (-not $ok) {
            if (Get-Command Write-KoseiLog -ErrorAction SilentlyContinue) { Write-KoseiLog ("設定 trusted_copilot_origins の値 '$text' は https オリジンではないため無視します。") 'WARN' }
            continue
        }
        $canonical = Get-KoseiCanonicalHttpsOrigin -Url $text.Trim()
        if (-not $out.Contains($canonical)) { $out.Add($canonical) }
    }
    return @($out.ToArray())
}

# 設定URLから信頼するオリジン（正規形 https://host:port）の一覧を返す。
function Get-KoseiTrustedCopilotOrigins {
    param(
        [Parameter(Mandatory=$true)][string]$ConfiguredUrl,
        [AllowEmptyCollection()][string[]]$AdditionalOrigins = @()
    )
    $list = New-Object System.Collections.Generic.List[string]
    $configured = ''
    try { $configured = Get-KoseiCanonicalHttpsOrigin -Url $ConfiguredUrl } catch { return @() }
    if (Test-KoseiVerificationOrigin $ConfiguredUrl) { return @($configured) }
    $list.Add($configured)
    foreach ($group in $script:KoseiCopilotTrustedOriginGroups) {
        if (@($group) -contains $configured) {
            foreach ($member in @($group)) { if (-not $list.Contains([string]$member)) { $list.Add([string]$member) } }
        }
    }
    foreach ($extra in @($AdditionalOrigins)) {
        if ([string]::IsNullOrWhiteSpace([string]$extra)) { continue }
        try { $c = Get-KoseiCanonicalHttpsOrigin -Url ([string]$extra) } catch { continue }
        if (-not $list.Contains($c)) { $list.Add($c) }
    }
    return @($list.ToArray())
}

# ページ内JSの location.origin と同じ表記（既定ポートは省略）で返す。JSON配列文字列。
function Get-KoseiTrustedCopilotOriginsJson {
    param([Parameter(Mandatory=$true)]$Settings)
    $origins = @(Get-KoseiTrustedCopilotOrigins -ConfiguredUrl ([string]$Settings.copilot_url) -AdditionalOrigins @(Get-KoseiConfiguredTrustedOrigins -Settings $Settings))
    $browser = @($origins | ForEach-Object { ([string]$_) -replace ':443$', '' })
    return (ConvertTo-KoseiJsonStringArray -Values $browser)
}

# URL のホストが信頼オリジン（https・標準ポート）のどれかと完全一致するか。ターゲット探索用。
function Test-KoseiTrustedCopilotUrl {
    param([AllowNull()][string]$Url, [Parameter(Mandatory=$true)]$Settings)
    if ([string]::IsNullOrWhiteSpace($Url)) { return $false }
    $origin = ''
    try { $origin = Get-KoseiCanonicalHttpsOrigin -Url $Url } catch { return $false }
    $trusted = @(Get-KoseiTrustedCopilotOrigins -ConfiguredUrl ([string]$Settings.copilot_url) -AdditionalOrigins @(Get-KoseiConfiguredTrustedOrigins -Settings $Settings))
    return ($trusted -contains $origin)
}

function Test-KoseiTrustedCopilotOrigin {
    param(
        [Parameter(Mandatory=$true)][string]$ConfiguredUrl,
        [Parameter(Mandatory=$true)][AllowEmptyString()][string]$ActualOrigin,
        [AllowEmptyCollection()][string[]]$AdditionalOrigins = @()
    )
    try {
        $actual = Get-KoseiCanonicalHttpsOrigin -Url $ActualOrigin
        # 実オリジンにパス等が付いていても、比較はオリジン部分だけで行う（従来どおり）。
        return (@(Get-KoseiTrustedCopilotOrigins -ConfiguredUrl $ConfiguredUrl -AdditionalOrigins $AdditionalOrigins) -contains $actual)
    } catch {
        return $false
    }
}

function Assert-KoseiTrustedCopilotOrigin {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings
    )
    $actualOrigin = [string](Invoke-KoseiCdpReadEval -WebSocketUrl $WsUrl -Expression '(() => location.origin)()' -TimeoutSeconds 15 -Label 'origin')
    $configuredUrl = [string]$Settings.copilot_url
    if (-not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $configuredUrl -ActualOrigin $actualOrigin -AdditionalOrigins @(Get-KoseiConfiguredTrustedOrigins -Settings $Settings))) {
        throw ("送信を中止しました。Copilotの送信先が設定と一致しません（expected={0}, actual={1}）。" -f $configuredUrl, $actualOrigin)
    }
    return $actualOrigin
}

function Assert-KoseiTrustedCopilotOriginOnSocket {
    param(
        [Parameter(Mandatory=$true)]$WebSocket,
        [Parameter(Mandatory=$true)]$Settings
    )
    $response = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Runtime.evaluate' -Params @{
        expression = '(() => location.origin)()'
        returnByValue = $true
    } -TimeoutSeconds 15
    if ($response.error -or $response.result.exceptionDetails) {
        throw '添付直前の送信先確認に失敗しました。'
    }
    $actualOrigin = [string]$response.result.result.value
    $configuredUrl = [string]$Settings.copilot_url
    if (-not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $configuredUrl -ActualOrigin $actualOrigin -AdditionalOrigins @(Get-KoseiConfiguredTrustedOrigins -Settings $Settings))) {
        throw ("添付を中止しました。Copilotの送信先が添付直前に変わりました（expected={0}, actual={1}）。" -f $configuredUrl, $actualOrigin)
    }
    return $actualOrigin
}

# Discovery may follow sign-in redirects; it never authorizes sending data.
function Assert-KoseiPromptSendAllowed {
    param([string]$WsUrl, $Settings, [scriptblock]$ShouldCancel = $null)
    if ($ShouldCancel -and (& $ShouldCancel)) {
        throw (New-KoseiFailureException -Message '送信前に中止しました。' -Kind 'send_cancelled')
    }
    $null = Assert-KoseiTrustedCopilotOrigin -WsUrl $WsUrl -Settings $Settings
    # The origin query itself can take time; observe cancellation again.
    if ($ShouldCancel -and (& $ShouldCancel)) {
        throw (New-KoseiFailureException -Message '送信前に中止しました。' -Kind 'send_cancelled')
    }
}

function New-KoseiCancelledRequestResult {
    param([bool]$Sent = $false)
    Write-KoseiLog ("依頼を中止 sent=" + $Sent.ToString().ToLowerInvariant()) 'INFO'
    return [pscustomobject]@{ ok=$false; completedBy='cancelled'; elapsedMs=0; sent=$Sent;
        warning=$(if ($Sent) { '依頼は送信済みです。回答待機を中止しました。' } else { '' }) }
}

# ---------------------------------------------------------------------
# ページ側JavaScript
# ---------------------------------------------------------------------
function ConvertTo-KoseiJsString {
    param([AllowNull()][string]$Value)
    if ($null -eq $Value) { $Value = '' }
    return (ConvertTo-Json ([string]$Value))
}

# ページ内JSの共通部品。テンプレート中の /*__KOSEI_DOM__*/ を Expand-KoseiPageJs で置き換えて使う。
#
#  kRoots  … document と、そこから辿れる same-origin iframe（再帰）・open Shadow DOM の根。
#            走査ノード数に上限を置く（巨大なチャット履歴で毎回の評価が重くならないように）。
#  kAll    … 全ての根で querySelectorAll した結果（重複なし・根の順）。
#  kFirst  … 全ての根で最初に見つかった要素。
#  visible … 共通の可視判定（最小化中は実寸0でも style が見えていれば true）。
#  kShown  … visible に加えて [hidden]/[aria-hidden="true"]/[inert] の祖先を除く（ダイアログ・ボタン用）。
#            ⚠️ 回答本文の読み取りには使わない。生成中の markdown-reply は aria-hidden="true" になる。
#  kIsStopLabel … 「停止」ボタンの文言判定（Stop generating / 応答の生成を停止 なども拾う。共有停止・録音停止などは除く）。
#  kFindInput / kEditable / kComposer … 入力欄と、その入力欄を含むコンポーザー（送信・添付ボタンの探索範囲）。
#            kFindInput は未サインインのランディングの textarea#unauth-prompt-input を入力欄として採らない。
#  kIsTextEntry / kIsRealButton … 入力欄（textarea・role=textbox・contenteditable）はボタンではない。ボタン探索は
#            button / role=button に限り、入力欄を包む要素（div[tabindex] のラッパー等）も除く。
#  kIsSendButton … 実際の送信ボタン（.fai-SendButton・aria-label 送信/Send 等）。停止ボタン（生成を停止する）は除く。
#  kAttachButtonState … 添付ボタンの状態。'placeholder'（入力欄直後の仮ボタン chat-input-attach-button「追加」）/
#            'loading'（PlusMenuButtonLoading・aria-busy）/ 'ready'（PlusMenuButton「ソースの追加と管理」等）/ 'disabled' / ''（添付ボタンでない）。
#  kBlockingDialog … 可視のセキュリティ確認／CAPTCHA 系ダイアログ（自動突破はしない）。
$script:KoseiPageJsPrelude = @'
/* kosei-dom:begin */
  const kRoots=(()=>{const out=[],seen=new Set();let budget=30000;const walk=(root,depth)=>{if(!root||seen.has(root)||depth>8)return;seen.add(root);out.push(root);let all=[];try{all=root.querySelectorAll('*');}catch(x){return;}for(const el of all){if(--budget<0)return;try{if(el&&el.shadowRoot)walk(el.shadowRoot,depth+1);}catch(x){}const tag=String((el&&el.tagName)||'').toUpperCase();if(tag==='IFRAME'||tag==='FRAME'){try{const d=el.contentDocument;if(d)walk(d,depth+1);}catch(x){}}}};walk(document,0);return out;})();
  const kAll=sel=>{const r=[],seen=new Set();for(const root of kRoots){let found=[];try{found=root.querySelectorAll(sel);}catch(x){continue;}for(const e of found){if(!seen.has(e)){seen.add(e);r.push(e);}}}return r;};
  const kFirst=sel=>{for(const root of kRoots){try{const e=root.querySelector(sel);if(e)return e;}catch(x){}}return null;};
  const kDocs=kRoots.filter(r=>r&&r.nodeType===9);
  const visible=e=>{if(!e)return false;const d=e.ownerDocument,w=d.defaultView,cs=w.getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden')return false;const r=e.getBoundingClientRect();if(r.width>0&&r.height>0)return true;/* 最小化中はレイアウトが止まり実寸が0になる。ウィンドウが隠れているときだけサイズ要件を外す */if(!(d.visibilityState==='hidden'||w.innerWidth===0||w.innerHeight===0))return false;try{if(typeof e.checkVisibility==='function')return e.checkVisibility({visibilityProperty:true});}catch(x){}return true;};
  const kShown=e=>{if(!visible(e))return false;try{if(e.closest&&e.closest('[hidden],[aria-hidden="true"],[inert]'))return false;}catch(x){}return true;};
  const kLabelOf=e=>{if(!e||!e.getAttribute)return '';return String(e.getAttribute('aria-label')||e.getAttribute('title')||e.innerText||e.textContent||'').replace(/\s+/g,' ').trim();};
  const kIsStopLabel=l=>{const s=String(l||'').replace(/\s+/g,' ').trim();if(!s||s.length>60)return false;if(/共有|shar(?:e|ing)|録音|録画|record|音声|voice|マイク|microphone|読み上げ|read\s*aloud|speak|dictat|ディクテーション/i.test(s))return false;return /\bstop\b|停止|中止/i.test(s);};
  const kStopButtons=()=>kAll('button,[role="button"]').filter(b=>!b.disabled&&b.getAttribute('aria-disabled')!=='true'&&kShown(b)&&[b.getAttribute('aria-label'),b.getAttribute('title'),b.innerText||b.textContent].some(kIsStopLabel));
  const kEditable=e=>{if(!e)return false;if(e.disabled||e.readOnly)return false;if(e.getAttribute('aria-disabled')==='true'||e.getAttribute('aria-readonly')==='true')return false;const tag=String(e.tagName||'').toUpperCase();return tag==='TEXTAREA'||tag==='INPUT'||e.isContentEditable===true||String(e.getAttribute('contenteditable')||'').toLowerCase()==='true'||e.getAttribute('contenteditable')==='';};
  const kIsUnauthInput=e=>{try{return /^unauth/i.test(String(e.id||''));}catch(x){return false;}};
  const kFindInput=sels=>{for(const s of sels){let found=[];try{found=kAll(s);}catch(x){}for(const el of found){if(kIsUnauthInput(el))continue;if(visible(el))return {s,el};}}return null;};
  const kIsTextEntry=e=>{if(!e)return false;const tag=String(e.tagName||'').toUpperCase();if(tag==='TEXTAREA'||tag==='INPUT')return true;if(String(e.getAttribute&&e.getAttribute('role')||'').toLowerCase()==='textbox')return true;if(e.isContentEditable===true)return true;const ce=e.getAttribute?e.getAttribute('contenteditable'):null;return ce!==null&&String(ce).toLowerCase()!=='false';};
  const kIsRealButton=(e,input)=>{if(!e||kIsTextEntry(e))return false;const tag=String(e.tagName||'').toUpperCase();if(tag!=='BUTTON'&&String(e.getAttribute('role')||'').toLowerCase()!=='button')return false;try{if(input&&e!==input&&typeof e.contains==='function'&&e.contains(input))return false;}catch(x){}return true;};
  const kSendSelectors=['.fai-SendButton[type="submit"]','.fai-SendButton','button[data-testid*="send" i]','button[aria-label="送信"]','button[aria-label="Send"]','button[aria-label="Send message to Copilot"]','button[type="submit"][aria-label*="送信"]','button[type="submit"][aria-label*="send" i]'];
  const kIsSendButton=(e,input)=>{if(!kIsRealButton(e,input))return false;const label=kLabelOf(e);if(kIsStopLabel(label))return false;let bySel=false;for(const s of kSendSelectors){try{if(e.matches(s)){bySel=true;break;}}catch(x){}}return bySel||/^(?:送信|send|send message(?: to copilot)?)$/i.test(String(e.getAttribute('aria-label')||e.title||e.textContent||'').trim());};
  const kAttachButtonState=e=>{if(!e||!e.getAttribute)return '';const tid=String(e.getAttribute('data-testid')||'');const l=String(e.getAttribute('aria-label')||e.title||'').trim();const known=/^(?:PlusMenuButton|PlusMenuButtonLoading|chat-input-attach-button)$/.test(tid);if(!known&&/削除|取り除|remove|delete|dismiss/i.test(l))return '';if(!known&&!(/添付|attach|ファイルを追加|add file|upload|アップロード|コンテンツを追加|add content|ソースの追加|add (?:a )?sources?/i.test(l)||/^(?:追加|add)$/i.test(l)))return '';if(tid==='PlusMenuButtonLoading'||e.getAttribute('aria-busy')==='true'||(known&&(e.disabled||e.getAttribute('aria-disabled')==='true')))return 'loading';if(tid==='chat-input-attach-button')return 'placeholder';if(e.disabled||e.getAttribute('aria-disabled')==='true')return 'disabled';return 'ready';};
  const kComposer=input=>{if(!input)return null;for(const s of ['#m365-chat-input-shared-container','[data-testid*="chat-input" i]','form']){try{const c=input.closest(s);if(c)return c;}catch(x){}}let e=input;for(let i=0;i<8&&e&&e.parentElement;i++){e=e.parentElement;try{if(e.querySelector('button,input[type="file"]'))return e;}catch(x){}}return input.parentElement||null;};
  const kBlockingDialog=()=>{for(const d of kAll('[role="dialog"],[role="alertdialog"],dialog[open]')){if(!kShown(d))continue;const label=String((d.getAttribute('aria-label')||'')+' '+String(d.innerText||d.textContent||'').slice(0,400)).replace(/\s+/g,' ').trim();if(/security\s*check|verify\s+(?:that\s+)?you(?:'re|\s+are)\s+(?:a\s+)?human|captcha|are\s+you\s+a\s+robot|not\s+a\s+robot|unusual\s+activity|セキュリティ\s*(?:チェック|確認)|ロボットではない|人間であることを確認|本人確認が必要|不審なアクティビティ/i.test(label))return {kind:'security_check_required',label:label.slice(0,120)};}return null;};
/* kosei-dom:end */
'@

function Expand-KoseiPageJs {
    param([Parameter(Mandatory=$true)][string]$Template)
    return $Template.Replace('/*__KOSEI_DOM__*/', $script:KoseiPageJsPrelude)
}

# 停止ボタン文言の判定（ページ内 kIsStopLabel と同じ規則）。単体テストと診断用。
function Test-KoseiStopButtonLabel {
    param([AllowNull()][string]$Label)
    $s = ([string]$Label -replace '\s+', ' ').Trim()
    if ([string]::IsNullOrEmpty($s) -or $s.Length -gt 60) { return $false }
    if ($s -match '(?i)共有|shar(?:e|ing)|録音|録画|record|音声|voice|マイク|microphone|読み上げ|read\s*aloud|speak|dictat|ディクテーション') { return $false }
    return ($s -match '(?i)\bstop\b|停止|中止')
}

function Get-KoseiChatInputSelectorsJson {
    param([Parameter(Mandatory=$true)]$Settings)
    $sels = @([string[]](Get-KoseiSelector -Settings $Settings -Name 'chat_input_any'))
    return (ConvertTo-Json $sels -Compress)
}

function Wait-KoseiCopilotInputReady {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [int]$TimeoutSeconds = 120,
        [scriptblock]$OnWaiting = $null,
        [scriptblock]$ShouldCancel = $null
    )
    $tpl = @'
(() => {
  const sels = __INPUT_SELS__;
/*__KOSEI_DOM__*/
  const hit = kFindInput(sels);
  if (hit) return JSON.stringify({ ready: true, sel: hit.s, url: location.href });
  return JSON.stringify({ ready: false, url: location.href, title: document.title });
})()
'@
    $js = (Expand-KoseiPageJs -Template $tpl).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings))
    $deadline = (Get-Date).AddSeconds([Math]::Max(10, $TimeoutSeconds))
    while ((Get-Date) -lt $deadline) {
        if($ShouldCancel -and (& $ShouldCancel)){throw '準備を中止しました。'}
        $state = $null
        try { $state = (Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 15) | ConvertFrom-Json } catch {}
        if ($state -and $state.ready -eq $true) { return $true }
        if ($OnWaiting) {
            $u = ''
            if ($state) { $u = [string]$state.url }
            try { & $OnWaiting $u } catch {}
        }
        Start-Sleep -Seconds 2
    }
    return $false
}

$script:KoseiCopilotPacketReadyTimeoutSeconds = 60
$script:KoseiCopilotWarmupWaitTimeoutSeconds = 120
# 準備ゲートでサインイン要と確定するまでの持続時間（秒）。SSO のリダイレクト通過を誤って止めないため。
$script:KoseiSigninConfirmSeconds = 8

# サインイン要の持続を測る。準備ゲートとウォームアップで同じ判定を使う。
#   $Watch: 前回の戻り値（初回は $null）。サインイン要でなくなったら $null に戻す。
# 戻り値: @{ watch=次回へ渡す値; pending=猶予中（まだ確定しない）; confirmed=猶予を超えて続いた }
function Update-KoseiSigninWatch {
    param([AllowNull()]$Watch, [bool]$SigninRequired)
    if (-not $SigninRequired) { return [pscustomobject]@{ watch=$null; pending=$false; confirmed=$false } }
    if ($null -eq $Watch) { $Watch = [System.Diagnostics.Stopwatch]::StartNew() }
    $confirmed = ($Watch.Elapsed.TotalSeconds -ge [double]$script:KoseiSigninConfirmSeconds)
    return [pscustomobject]@{ watch=$Watch; pending=(-not $confirmed); confirmed=$confirmed }
}

function Get-KoseiCopilotScreenState {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings
    )
    $fileSels=@([string](Get-KoseiSelector -Settings $Settings -Name 'file_input'),[string](Get-KoseiSelector -Settings $Settings -Name 'file_input_fallback'))|Where-Object{$_}
    $fileSelsJson=ConvertTo-Json -InputObject @($fileSels) -Compress
    # ⚠️ 準備判定（2026-12 改訂）:
    #   以前は「タイトルに chat/チャット」かつ「有効な送信ボタン or 添付要素」を要求していた。
    #   新しい M365 Copilot は入力が空の間は送信ボタンを出さない／disabled にするのが正常挙動で、
    #   タイトルも変わり得る（copilot.cloud.microsoft への移行）。そのため入力欄が見えて編集可能なら、
    #     (a) URL が /chat 系、または信頼オリジン上である
    #     (b) コンポーザー内に送信ボタン（disabled 含む）・添付ボタン・file input のどれかがある
    #   のどちらかを満たせば ready とする。
    $tpl = @'
(() => {
  const sels = __INPUT_SELS__;
  const fileSels = __FILE_SELS__;
  const allowedOrigins = __ALLOWED_ORIGINS__;
/*__KOSEI_DOM__*/
  const frameInfo=[]; for(const f of kAll('iframe')){let same=false;try{same=!!f.contentDocument;}catch(e){}frameInfo.push({src:String(f.src||'').slice(0,60),sameOrigin:same});if(frameInfo.length>=8)break;}
  const input=kFindInput(sels);
  const inputEl=input?input.el:null;
  // ⚠️ ボタン探索に [tabindex] を含めない。入力欄（role=textbox, aria-label「Copilot にメッセージを送信する」）や
  //    ページ全体のラッパー（div[tabindex="-1"]）が「送信」に誤一致し、送信ボタンが無い空欄でも sendExists=true になった（実測 2026-12）。
  const buttons = kAll('button,[role="button"]').filter(el=>visible(el)&&kIsRealButton(el,inputEl));
  const sendButton=buttons.find(el=>kIsSendButton(el,inputEl)&&!el.disabled&&el.getAttribute('aria-disabled')!=='true');
  let attachElement=null;for(const s of fileSels){const e=kFirst(s);if(e){attachElement=e;break;}}
  const modelSwitcher=kFirst('#gptModeSwitcher');
  const attachStates=buttons.map(el=>kAttachButtonState(el)).filter(Boolean);
  const attachButton=buttons.find(el=>!!kAttachButtonState(el));
  const attachLoading=attachStates.indexOf('loading')>=0||attachStates.indexOf('placeholder')>=0;
  const composer=input?kComposer(input.el):null;
  let composerSend=false,composerAttach=false,composerFile=false;
  if(composer){
    try{composerSend=Array.from(composer.querySelectorAll('button,[role="button"]')).some(el=>kIsRealButton(el,inputEl)&&(kIsSendButton(el,inputEl)||(()=>{try{return el.matches('.fai-SendButton');}catch(x){return false;}})()));}catch(x){}
    try{composerAttach=Array.from(composer.querySelectorAll('button,[role="button"]')).some(el=>kIsRealButton(el,inputEl)&&(!!kAttachButtonState(el)||/添付|attach|ファイル|file|upload|アップロード|コンテンツを追加|add content/i.test((el.getAttribute('aria-label')||el.title||'').trim())));}catch(x){}
    try{composerFile=!!composer.querySelector('input[type="file"]');}catch(x){}
  }
  const signIn = kAll('button,a,[role="button"]').filter(visible).find(el => !kIsTextEntry(el) && /sign\s*in|log\s*in|サインイン|ログイン/i.test((el.innerText || el.textContent || el.getAttribute('aria-label') || el.title || '').trim()));
  const url = String(location.href || '');
  const title = String(document.title || '');
  let path=''; try{path=String(location.pathname||'');}catch(x){}
  const onChatPath=/^\/chat(?:\/|$)/i.test(path)||/\/conversation\//i.test(path);
  const onTrustedOrigin=allowedOrigins.indexOf(String(location.origin||''))>=0;
  const surface=(onChatPath||/\/conversation\//i.test(url)||/チャット|chat/i.test(title))?'chat':(/copilot/i.test(title)||onTrustedOrigin?'home':'unknown');
  const bodyPreview = String((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  let host=''; try{host=String(location.hostname||'').toLowerCase();}catch(x){}
  const authHost=/^(?:login\.microsoftonline\.com|login\.microsoft\.com|login\.live\.com|login\.windows\.net|account\.live\.com|account\.microsoft\.com|aadcdn\.msauth\.net)$/.test(host);
  // 信頼オリジン上の URL は ?auth=2 / ?es=UnauthClick / login_hint= のようなクエリを持つので、
  // URL の login/auth 判定は信頼オリジン外だけに使い、しかも URL 全体の部分一致ではなく
  // パスのセグメントとクエリの「名前」を語単位で見る（UnauthClick の auth・クエリ値には反応しない）。
  const authWordRe=/^(?:login|logon|logout|signin|signon|sign|auth|oauth|oauth2|oauth20|authorize|saml|saml2|sso|adfs|wsfed)$/i;
  const hasAuthWord=s=>String(s||'').split(/[^a-z0-9]+/i).some(w=>authWordRe.test(w)||/^sign-?in$/i.test(w));
  let authUrl=false;
  try{
    const segs=String(location.pathname||'').split('/').filter(Boolean);
    authUrl=segs.some(s=>hasAuthWord(s.replace(/sign-in/ig,'signin')));
    if(!authUrl){const names=[];try{new URLSearchParams(String(location.search||'')).forEach((v,k)=>names.push(k));}catch(x){}authUrl=names.some(n=>hasAuthWord(n));}
  }catch(x){}
  const inputEditable=!!input&&kEditable(input.el);
  // 信頼オリジン上で編集できる入力欄が見えていれば、サインイン済み（未サインインのランディングの
  // textarea#unauth-prompt-input は kFindInput が入力欄として採らない）。
  const signinRequired = authHost || (!onTrustedOrigin && authUrl) || (!input && !!signIn);
  const blocking=kBlockingDialog();
  const editor=kFirst('#m365-chat-editor-target-element'), er=editor?editor.getBoundingClientRect():null;
  const shadowHosts=kRoots.filter(r=>r&&r.nodeType===11).length;
  const composerControls=!!(composerSend||composerAttach||composerFile);
  const legacyReady=!!input&&!!(sendButton||attachElement||attachButton)&&surface==='chat';
  const composerReady=!blocking&&(legacyReady||(inputEditable&&(onChatPath||onTrustedOrigin||composerControls)));
  return JSON.stringify({ ready: composerReady, inputVisible:!!input, inputEditable, sendExists:!!sendButton, attachExists:!!attachElement, attachButtonExists:!!attachButton, modelSwitcherExists:!!modelSwitcher, surface,
    composerSend, composerAttach, composerFile, attachLoading, onChatPath, onTrustedOrigin,
    blocking: blocking?blocking.kind:'', blockingLabel: blocking?blocking.label:'',
    selector: input ? input.s : '', signin_required: signinRequired, url, title, bodyPreview,
    buttons:kAll('button').length, editorExists:!!editor, editorRect:er?{w:Math.round(er.width),h:Math.round(er.height)}:null,
    iframes:frameInfo.length, iframeInfo:frameInfo, shadowHosts:shadowHosts, roots:kRoots.length });
})()
'@
    $js = (Expand-KoseiPageJs -Template $tpl).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings)).Replace('__FILE_SELS__',$fileSelsJson).Replace('__ALLOWED_ORIGINS__', (Get-KoseiTrustedCopilotOriginsJson -Settings $Settings))
    try {
        $raw = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 15
        return ($raw | ConvertFrom-Json)
    } catch {
        # cdpFailure: 画面の中身ではなく Edge との接続（応答タイムアウト・切断）で読めなかった。準備ゲートが見分けに使う。
        return [pscustomobject]@{ ready=$false; selector=''; signin_required=$false; url=''; title=''; bodyPreview=('診断取得失敗: ' + $_.Exception.Message)
            cdpFailure=[string](Get-KoseiCdpFailureKind -ErrorRecord $_); cdpError=[string]$_.Exception.Message }
    }
}

function Format-KoseiCopilotScreenDiagnostic {
    param($State)
    if ($null -eq $State) { return 'url= title= bodyPreview=' }
    $preview = ([string]$State.bodyPreview -replace '[\r\n]+',' ')
    if ($preview.Length -gt 200) { $preview = $preview.Substring(0, 200) }
    $frames='';try{$frames=($State.iframeInfo|ConvertTo-Json -Compress -Depth 4)}catch{}
    return ('surface={0} url={1} title={2} bodyPreview={3} buttons={4} inputVisible={5} sendExists={6} attachExists={7} attachButtonExists={8} modelSwitcherExists={9} editorExists={10} editorRect={11} iframes={12} iframeInfo={13} shadowHosts={14} inputEditable={15} composerSend={16} composerAttach={17} composerFile={18} onChatPath={19} onTrustedOrigin={20} blocking={21} roots={22}' -f [string]$State.surface,[string]$State.url,[string]$State.title,$preview,[string]$State.buttons,[string]$State.inputVisible,[string]$State.sendExists,[string]$State.attachExists,[string]$State.attachButtonExists,[string]$State.modelSwitcherExists,[string]$State.editorExists,($State.editorRect|ConvertTo-Json -Compress),[string]$State.iframes,$frames,[string]$State.shadowHosts,[string]$State.inputEditable,[string]$State.composerSend,[string]$State.composerAttach,[string]$State.composerFile,[string]$State.onChatPath,[string]$State.onTrustedOrigin,[string]$State.blocking,[string]$State.roots)
}

# 自動では進められない画面状態の利用者向け案内。
function Get-KoseiBlockingStateMessage {
    param([string]$Kind)
    switch ($Kind) {
        'security_check_required' { return 'Copilotでセキュリティ確認（ロボットでないことの確認など）が表示されています。[Copilot画面を表示]から確認を済ませて、再実行してください。' }
        default { return ('Copilot画面が操作できない状態です（' + $Kind + '）。[Copilot画面を表示]で状態を確認して、再実行してください。') }
    }
}

function Wait-KoseiCopilotScreenReady {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [int]$TimeoutSeconds = 60,
        [scriptblock]$ShouldCancel = $null
    )
    $deadline = (Get-Date).AddSeconds([Math]::Max(10, $TimeoutSeconds))
    $last = $null; $sw=[System.Diagnostics.Stopwatch]::StartNew(); $allDeadCount=0; $homeTransitionAttempted=$false; $blockingCount=0; $signinSince=$null
    while ((Get-Date) -lt $deadline) {
        if ($ShouldCancel -and (& $ShouldCancel)) {
            return [pscustomobject]@{ ok=$false; cancelled=$true; signin_required=$false; state=$last; message='処理を中止しました。' }
        }
        $last = Get-KoseiCopilotScreenState -WsUrl $WsUrl -Settings $Settings
        if ($last.ready -eq $true) {
            Write-KoseiLog ("準備ゲート通過 elapsedMs="+[int]$sw.ElapsedMilliseconds) 'INFO'
            return [pscustomobject]@{ ok=$true; cancelled=$false; signin_required=$false; state=$last; message='' }
        }
        # セキュリティ確認／CAPTCHA は自動で突破しない。一瞬だけ出る表示を誤検知しないよう3回連続で確定する。
        if (-not [string]::IsNullOrWhiteSpace([string]$last.blocking)) { $blockingCount++ } else { $blockingCount = 0 }
        if ($blockingCount -ge 3) {
            $diag = Format-KoseiCopilotScreenDiagnostic -State $last
            Write-KoseiLog ('準備ゲート不通過 reason=' + [string]$last.blocking + ' label=' + [string]$last.blockingLabel + ' elapsedMs=' + [int]$sw.ElapsedMilliseconds + ' ' + $diag) 'ERROR'
            return [pscustomobject]@{ ok=$false; cancelled=$false; signin_required=$false; blocked=[string]$last.blocking; state=$last
                message=(Get-KoseiBlockingStateMessage -Kind ([string]$last.blocking)) }
        }
        # ⚠️ 自動サインイン（SSO）はサインインページ（login.microsoftonline.com / login.live.com）を数秒通って戻る。
        #    個人用 Copilot は /chat/ へ入れ直すたびに /login?es=SSR → login.* → 元のページを通る（実測 約2.7秒）。
        #    一瞬の通過で止めないよう、サインイン要の状態が続いたときだけ確定する（セキュリティ確認と同じ考え方）。
        $signin = Update-KoseiSigninWatch -Watch $signinSince -SigninRequired ($last.signin_required -eq $true)
        $signinSince = $signin.watch
        if ($signin.confirmed) {
            $diag = Format-KoseiCopilotScreenDiagnostic -State $last
            Write-KoseiLog ('準備ゲート不通過 reason=signin-required elapsedMs=' + [int]$sw.ElapsedMilliseconds + ' ' + $diag) 'ERROR'
            return [pscustomobject]@{ ok=$false; cancelled=$false; signin_required=$true; state=$last; message='Copilotへのサインインが必要です。[Copilot画面を表示]からサインインして、再実行してください。' }
        }
        # ⚠️ 猶予中は待つだけ。下の「ホームから新しいチャットへ」（ボタンが無ければ Page.navigate で /chat/ へ入れ直す）や
        #    ウィンドウ状態リセットへ落とすと、SSO のリダイレクト途中（login.microsoftonline.com 等）を強制遷移で潰す。
        if ($signin.pending) {
            Start-Sleep -Milliseconds 500
            continue
        }
        if([string]$last.surface -eq 'home' -and -not $homeTransitionAttempted){
            $homeTransitionAttempted=$true
            Write-KoseiLog '準備ゲート: surface=home のため新しいチャットへ遷移' 'INFO'
            try{$null=Invoke-KoseiFreshChat -WsUrl $WsUrl -Settings $Settings}catch{Write-KoseiLog ('ホームからチャットへの遷移に失敗（ゲート内で再待機）: '+$_.Exception.Message) 'WARN'}
        }
        if($last.editorExists -ne $true -and $last.ready -ne $true){$allDeadCount++}else{$allDeadCount=0}
        if($allDeadCount -ge 2){$null=Reset-KoseiEdgeWindowStateForDetection -Settings $Settings -WsUrl $WsUrl;$allDeadCount=0}
        Start-Sleep -Milliseconds 500
    }
    if ($null -eq $last) { $last = Get-KoseiCopilotScreenState -WsUrl $WsUrl -Settings $Settings }
    $diag = Format-KoseiCopilotScreenDiagnostic -State $last
    # 期限までサインイン要のまま（確定待ちの途中で期限が来た）なら、「準備できない」ではなくサインインを案内する。
    if ($null -ne $signinSince -and $last.signin_required -eq $true) {
        Write-KoseiLog ('準備ゲート不通過 reason=signin-required elapsedMs=' + [int]$sw.ElapsedMilliseconds + ' ' + $diag) 'ERROR'
        return [pscustomobject]@{ ok=$false; cancelled=$false; signin_required=$true; state=$last; message='Copilotへのサインインが必要です。[Copilot画面を表示]からサインインして、再実行してください。' }
    }
    # ⚠️ 最後まで画面を読めなかったのが接続（CDP応答タイムアウト・切断）のせいなら、「画面が準備できない」ではない。
    #    以前はここで「Copilot画面が準備できませんでした」を返し、ReviewJob はそれを画面の致命的失敗として
    #    ジョブごと止めていた（#233 の CDP 復旧＝窓の作り直しが一度も走らない）。止まったページ（閉じられない
    #    ダイアログなど）では「CDP応答タイムアウト（15秒）: Runtime.evaluate」がこの形で残っていた。
    #    種別付き（cdp_transport）で投げ、呼び出し側の CDP 復旧に任せる。
    if (-not [string]::IsNullOrWhiteSpace([string]$last.cdpFailure)) {
        Write-KoseiLog ('準備ゲート不通過 reason=cdp-unresponsive elapsedMs=' + [int]$sw.ElapsedMilliseconds + ' ' + $diag) 'ERROR'
        throw (New-KoseiFailureException -Kind ([string]$last.cdpFailure) -Message ('Copilot画面の状態をCDPで読めませんでした: ' + [string]$last.cdpError))
    }
    Write-KoseiLog ('準備ゲート不通過 reason=ui-not-ready elapsedMs=' + [int]$sw.ElapsedMilliseconds + ' ' + $diag) 'ERROR'
    return [pscustomobject]@{ ok=$false; cancelled=$false; signin_required=$false; state=$last; message=('Copilot画面が準備できませんでした（URL={0} Title={1}）。[Copilot画面を表示]で状態を確認して、再実行してください。' -f [string]$last.url, [string]$last.title) }
}

function Get-KoseiMainText {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    # innerText はレイアウト結果を読む。タブが非アクティブ（別タブが手前）や最小化中は
    # レイアウトが更新されず空になることがあるため、textContent へ落とす。
    # 本体の document で読めなければ、same-origin iframe（再帰）の main/body も見る（チャットが iframe 内へ移った場合の保険）。
    $js = "(() => { const e = document.querySelector('main') || document.body; const own = (e && (e.innerText || e.textContent)) || ''; if (own.trim()) return own; const seen = new Set(); const walk = (d, depth) => { if (!d || seen.has(d) || depth > 4) return ''; seen.add(d); for (const f of d.querySelectorAll('iframe,frame')) { let cd = null; try { cd = f.contentDocument; } catch (x) {} if (!cd) continue; const m = cd.querySelector('main') || cd.body; const t = (m && (m.innerText || m.textContent)) || ''; if (t.trim()) return t; const deeper = walk(cd, depth + 1); if (deeper) return deeper; } return ''; }; return walk(document, 0) || own; })()"
    $text = Invoke-KoseiCdpReadEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 20 -Label 'main-text'
    if ($null -eq $text) { return '' }
    return [string]$text
}

# ---------------------------------------------------------------------
# 新規チャット
# ---------------------------------------------------------------------
# ⚠️ 既定の「新しいチャット」はボタンを押すだけなので、**SPA のまま**でページのJSは動き続ける。
#    添付が進まなくなった窓では、チャットを変えても同じ壊れたJSが担当するので直らない。
#    実測 2026-08-07: 同じパケットを3回取り直して3回とも同じ80秒タイムアウトになった。
#    -HardReset を付けると Page.navigate でページごと入れ直す（JSの状態が消える）。
# 新規チャットへ入れ直す URL。現在のページが信頼オリジン（例: 移行先 copilot.cloud.microsoft）なら
# そのオリジンに設定URLのパスを付けて使う（m365 側へ戻して余計なリダイレクトを挟まない）。
# 現在のオリジンが不明・信頼外なら設定URLそのもの。
function Resolve-KoseiFreshChatUrl {
    param([Parameter(Mandatory=$true)]$Settings, [AllowEmptyString()][string]$CurrentOrigin = '')
    $configured = [string]$Settings.copilot_url
    if ([string]::IsNullOrWhiteSpace($CurrentOrigin)) { return $configured }
    if (-not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $configured -ActualOrigin $CurrentOrigin -AdditionalOrigins @(Get-KoseiConfiguredTrustedOrigins -Settings $Settings))) { return $configured }
    try {
        $cfg = [Uri]$configured
        $cur = [Uri]$CurrentOrigin
        if ([string]$cfg.Host -ieq [string]$cur.Host -and [int]$cfg.Port -eq [int]$cur.Port) { return $configured }
        $path = [string]$cfg.AbsolutePath
        if ([string]::IsNullOrWhiteSpace($path) -or $path -eq '/') { $path = '/chat/' }
        $origin = ([string]$CurrentOrigin).TrimEnd('/')
        return ($origin + $path)
    } catch { return $configured }
}

function Get-KoseiFreshChatNavigateUrl {
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings, [string]$CurrentOrigin = '')
    $origin = $CurrentOrigin
    if ([string]::IsNullOrWhiteSpace($origin)) {
        try { $origin = [string](Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression '(() => location.origin)()' -TimeoutSeconds 10) } catch { $origin = '' }
    }
    return (Resolve-KoseiFreshChatUrl -Settings $Settings -CurrentOrigin $origin)
}

function Invoke-KoseiFreshChat {
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings, [switch]$HardReset)
    if ($HardReset) {
        $navUrl = Get-KoseiFreshChatNavigateUrl -WsUrl $WsUrl -Settings $Settings
        Write-KoseiLog ('新規チャット(HardReset): Page.navigate でページごと入れ直します url=' + $navUrl) 'WARN'
        $null = Invoke-KoseiCdpNavigate -WebSocketUrl $WsUrl -Url $navUrl -TimeoutSeconds 30
        Start-Sleep -Seconds 3
        $null = Wait-KoseiCopilotInputReady -WsUrl $WsUrl -Settings $Settings -TimeoutSeconds $script:KoseiCopilotWarmupWaitTimeoutSeconds
        return [pscustomobject]@{ clicked = $true; label = 'HardReset(Page.navigate)'; hardReset = $true }
    }
    # ⚠️ 新規チャット候補（2026-12 改訂・個人用 Copilot の実測）:
    #    以前は [tabindex] を含む全要素を拾い、文言に「チャット/chat」を含むだけで +80 していた。
    #    そのためサイドバーの履歴セクション開閉「チャット」、コンポーザーの「新しいボイス チャットを開始」
    #    （音声チャットが始まる）、ページ全体のラッパー div[tabindex="-1"] が候補になった。
    #    いまは a / button / role=button だけを見て、data-testid の new-chat 系・文言の「新しいチャット/New chat」・
    #    「新しいチャット」と名乗る /chat へのリンクだけを候補にする。ボイス・一時的なチャット・履歴・検索・共有は除く。
    #    見つからなければ Page.navigate（下）で入れ直す。
    # already_fresh: すでに /chat（会話IDなし）で、会話・添付・入力が空の新規画面なら押さずにそのまま使う。
    # untrusted_origin: 信頼オリジン外（サインインページ・別サイト）のタブでは何も押さない。
    #    そのページの「新しいチャット」らしき要素は Copilot のものではない。
    $js = @'
(() => {
  const inputSels = __INPUT_SELS__;
  const allowedOrigins = __ALLOWED_ORIGINS__;
/*__KOSEI_DOM__*/
  const origin = String(location.origin||'');
  if (allowedOrigins.indexOf(origin) < 0) {
    return JSON.stringify({ clicked: false, untrustedOrigin: true, label: 'untrusted_origin', origin, candidates: [] });
  }
  let path = ''; try { path = String(location.pathname||''); } catch (x) {}
  const exclude = /その他|履歴|検索|ライブラリ|削除|共有|delete|remove|share|more|history|search|library|一時的|フィードバック|temporary|ephemeral|feedback|ボイス|voice|音声|マイク|microphone|dictat|ディクテーション|折りたた|展開|collapse|expand/i;
  // 空の新規画面か（会話・添付・入力・一時的なチャットの有効化がない /chat）。
  const onFreshPath = /^\/chat\/?$/i.test(path);
  const messageCount = kAll('[data-testid="markdown-reply"],[data-testid="chatQuestion"],.fai-UserMessage,.fai-CopilotMessage,[data-content="ai-message"],[data-message-author-role]').length;
  const attachmentCount = kAll('[data-overflow-item="true"][aria-label],.fx-Attachment,.fai-BebopAttachment,.fai-Attachment').length;
  const hit = kFindInput(inputSels);
  const inputText = hit ? String((hit.el.value !== undefined && hit.el.tagName && /^(?:TEXTAREA|INPUT)$/i.test(hit.el.tagName)) ? hit.el.value : (hit.el.innerText || hit.el.textContent || '')).replace(/[​-‍﻿\s]+/g, '') : '';
  const temporaryOn = kAll('button,[role="button"],[role="switch"],[role="menuitemcheckbox"]').some(b => /一時的|temporary|ephemeral/i.test(kLabelOf(b)) && (b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-checked') === 'true'));
  if (onFreshPath && hit && kEditable(hit.el) && messageCount === 0 && attachmentCount === 0 && !inputText && !temporaryOn) {
    return JSON.stringify({ clicked: false, alreadyFresh: true, label: 'already_fresh', origin, candidates: [] });
  }
  const buttons = kAll('a, button, [role="button"]');
  const candidates=[];
  for (const b of buttons) {
    if (kIsTextEntry(b)) continue;
    const label = String(b.getAttribute('aria-label') || b.title || b.textContent || '').replace(/\s+/g, ' ').trim();
    const testId = String(b.getAttribute('data-testid') || b.getAttribute('data-test-id') || b.id || '');
    if (!label && !testId) continue;
    if (exclude.test(label + ' ' + testId)) continue;
    const href = String(b.getAttribute('href') || '');
    let score = 0;
    // 属性（data-testid）を文言より優先する。UI言語や文言の変更に左右されない。
    if (/new[-_]?chat|new[-_]?conversation|start[-_]?new[-_]?chat/i.test(testId)) score += 1500;
    if (/^(新しいチャット|New chat)$/i.test(label)) score += 1000;
    else if (/新しいチャット|New chat/i.test(label)) score += 400;
    // 「新しいチャット」と名乗る /chat へのリンク（会話・一覧ではない）を少し優先する（サイドバーの開閉どちらでも残る）。
    if (score > 0 && /^\/chat(?:\/)?(?:[?#]|$)/i.test(href) && !/\/(?:all|conversation)\b/i.test(href)) score += 200;
    if (score <= 0) continue;
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
    if (!visible(b)) continue;
    const r=b.getBoundingClientRect();candidates.push({el:b,label,score,rect:{x:r.x,y:r.y,w:r.width,h:r.height}});
  }
  candidates.sort((a,b)=>b.score-a.score);const best=candidates[0];
  if (best) { best.el.click(); return JSON.stringify({ clicked: true, label: best.label.slice(0,80), score:best.score, rect:best.rect, origin, candidates:candidates.slice(0,6).map(x=>({label:x.label.slice(0,80),score:x.score,rect:x.rect})) }); }
  return JSON.stringify({ clicked: false, origin, candidates:[] });
})()
'@
    $js = (Expand-KoseiPageJs -Template $js).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings)).Replace('__ALLOWED_ORIGINS__', (Get-KoseiTrustedCopilotOriginsJson -Settings $Settings))
    # ⚠️ 前の回答の描画直後などでページがふさがり、クリックの式が応答タイムアウトになることがある。
    #    ここで投げるとパケットが送信前にエラーになる（実機で「CDP応答タイムアウト：Runtime.evaluate」）。
    #    「新しいチャット」は遅れてクリックされても、下の Page.navigate と重なっても行き着く先は同じ
    #    （新しいチャット）なので、ボタンが無かったときと同じく入れ直しへ倒す。準備は呼び出し側のゲートが確かめる。
    $result = $null
    try {
        $raw = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 20
        $result = $raw | ConvertFrom-Json
    } catch {
        if (-not (Test-KoseiCdpResponseTimeout -ErrorRecord $_)) { throw }
        Write-KoseiLog ('新規チャットボタンのクリックが応答タイムアウト。Page.navigateで初期化します: ' + $_.Exception.Message) 'WARN'
        $result = [pscustomobject]@{ clicked = $false; candidates = @(); timedOut = $true }
    }
    if ($result.alreadyFresh -eq $true) {
        Write-KoseiLog '新規チャット: すでに空の新しいチャット画面のためクリックしません（already_fresh）' 'INFO'
        return $result
    }
    if ($result.untrustedOrigin -eq $true) {
        # クリックも Page.navigate もしない。サインイン途中（SSO のリダイレクト）を潰さず、準備は呼び出し側のゲートに任せる。
        Write-KoseiLog ('新規チャット: 信頼外のオリジンのためクリックしません origin=' + [string]$result.origin) 'WARN'
        return [pscustomobject]@{ clicked=$false; ok=$false; untrustedOrigin=$true; reason='untrusted_origin'; label='untrusted_origin'; origin=[string]$result.origin; candidates=@()
            message=('新しいチャットを開けませんでした。Copilot以外のページが表示されています（origin=' + [string]$result.origin + '）。') }
    }
    if (-not $result.clicked) {
        # ボタンが見つからない場合はCopilot URLへ再ナビゲート
        # クリックの式が返した現在のオリジンを使う（応答タイムアウト時は不明なので設定URL）。ここで追加の評価はしない。
        $navUrl = Resolve-KoseiFreshChatUrl -Settings $Settings -CurrentOrigin ([string]$result.origin)
        Write-KoseiLog ('新規チャットボタン未検出のためPage.navigateで初期化 url=' + $navUrl) 'WARN'
        $null = Invoke-KoseiCdpNavigate -WebSocketUrl $WsUrl -Url $navUrl -TimeoutSeconds 20
    }
    Start-Sleep -Milliseconds 800
    return $result
}

# ---------------------------------------------------------------------
# モデルセレクター優先度選択
# ---------------------------------------------------------------------
# 注意: 現在 Set-KoseiCopilotModel はどこからも呼び出されない（Invoke-KoseiCopilotReviewRequest は
# モデル選択をせず Copilot の既定モデルのまま進める）。将来戻せるよう関数と照合部分は残している。
# モデル選択の式がページ内で使ってよい時間と、CDP 応答待ちに上乗せする余裕（秒）。
$script:KoseiModelSelectBudgetMs = 15000
$script:KoseiModelSelectCdpMarginSeconds = 15
function Set-KoseiCopilotModel {
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings)
    $rawSetting = ''
    try { $rawSetting = [string]$Settings.copilot_model } catch {}
    $priority = @($rawSetting -split '[,、\r\n]+' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($priority.Count -eq 0) { return $null }
    $switcherSel = [string](Get-KoseiSelector -Settings $Settings -Name 'model_switcher')
    if ([string]::IsNullOrWhiteSpace($switcherSel)) { $switcherSel = '#gptModeSwitcher' }
    $candidatesJson = if ($priority.Count -eq 1) { '[' + (ConvertTo-KoseiJsString $priority[0]) + ']' } else { ConvertTo-Json -InputObject @($priority) -Compress }
    $jsTpl = @'
(async () => {
  const candidates = __CANDIDATES__;
  const switcherSelector = __SWITCHER__;
  // 全体の持ち時間。CDP 側の待ち（Runtime.evaluate の応答タイムアウト）より必ず先に打ち切って結果を返す。
  const deadlineAt = Date.now() + __BUDGET_MS__;
  const late = () => Date.now() >= deadlineAt;
  const docs=[document];for(const f of document.querySelectorAll('iframe')){try{if(f.contentDocument)docs.push(f.contentDocument)}catch(e){}}
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  /* model-match:begin */
  const norm = s => (s || '').replace(/\s+/g, ' ').trim();
  const stripTail = s => norm(s).replace(/[…‥]|\.{3}$/g, '');
  const eq = (a,b) => a.toLowerCase() === b.toLowerCase();
  const has = (a,b) => a.toLowerCase().indexOf(b.toLowerCase()) !== -1;
  const matchesModel = (shown,cand,picked) => {
    const a = stripTail(shown); if (!a) return false;
    if (eq(a,cand) || has(a,cand)) return true;
    if (picked && (eq(a,picked) || has(a,picked))) return true;
    return a.length >= 6 && (has(cand,a) || (picked && has(picked,a)));
  };
  // 「GPT 最新」「GPT latest」は版番号を固定せず、メニューに並ぶ GPT のうち版が最も新しいものを選ぶ。
  // 同じ版に複数あるときは、候補の後ろに書いた語（例: 「GPT 最新 Think Deeper」）→ Think Deeper → 無印 → クイック応答 の順。
  const latestGptPattern = /^GPT[\s-]*(?:最新|latest|newest)\s*/i;
  const isLatestGptCand = c => latestGptPattern.test(norm(c));
  const gptVersionOf = l => { const m = /GPT[\s-]*(\d+(?:\.\d+)*)/i.exec(l || ''); return m ? m[1].split('.').map(Number) : null; };
  const cmpVersion = (a,b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };
  const variantRank = (l,pref) => { if (pref && has(l,pref)) return 3; if (/think\s*deeper/i.test(l)) return 2; if (/クイック|quick/i.test(l)) return 0; return 1; };
  const pickLatestGpt = (xs,cand) => {
    const pref = norm(cand).replace(latestGptPattern, '');
    let best = null;
    for (const x of xs) { const v = gptVersionOf(x.label); if (!v) continue; const r = variantRank(x.label, pref), d = best ? cmpVersion(v, best.v) : 1; if (d > 0 || (d === 0 && r > best.r)) best = { x, v, r }; }
    return best ? best.x : null;
  };
  /* model-match:end */
  const visible=e=>{if(!e)return false;const d=e.ownerDocument,w=d.defaultView,cs=w.getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden')return false;const r=e.getBoundingClientRect();if(r.width>0&&r.height>0)return true;/* 最小化中はレイアウトが止まり実寸が0になる。ウィンドウが隠れているときだけサイズ要件を外す */if(!(d.visibilityState==='hidden'||w.innerWidth===0||w.innerHeight===0))return false;try{if(typeof e.checkVisibility==='function')return e.checkVisibility({visibilityProperty:true});}catch(x){}return true;};
  const primaryLabel = el => { const p=el.querySelector('.fai-CapabilityPickerMenuItem__primaryContentWrapper'); if(p)return norm(p.innerText); const c=el.querySelector('.fui-MenuItem__content > span:first-child'); if(c)return norm(c.innerText); return norm((el.innerText||'').split('\n')[0]); };
  const subTextOf = el => { const s=el.querySelector('.fai-CapabilityPickerMenuItem__subText'); return s?norm(s.innerText):''; };
  const itemSelector='[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"]';
  const menuRoot=()=>{for(const d of docs){const r=d.querySelector('.fui-MenuPopover')||d.querySelector('[data-portal-node] [role="menu"]');if(r)return r;}return null;};
  const collectItems=()=>{const r=menuRoot();return r?Array.from(r.querySelectorAll(itemSelector)).filter(visible):[];};
  const collectItemsAll=()=>{const roots=docs.flatMap(d=>Array.from(d.querySelectorAll('.fui-MenuPopover, [data-portal-node] [role="menu"]'))).filter(visible);return Array.from(new Set(roots.flatMap(r=>Array.from(r.querySelectorAll(itemSelector)).filter(visible))));};
  const pressEscape=()=>{try{const o={key:'Escape',code:'Escape',keyCode:27,which:27,bubbles:true,cancelable:true};const t=document.activeElement||document.body;t.dispatchEvent(new KeyboardEvent('keydown',o));t.dispatchEvent(new KeyboardEvent('keyup',o));}catch(e){}};
  const fireEnter=el=>{try{el.focus();const o={key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true};el.dispatchEvent(new KeyboardEvent('keydown',o));el.dispatchEvent(new KeyboardEvent('keyup',o));return true;}catch(e){return false;}};
  const fireMenuClick=async el=>{try{const r=el.getBoundingClientRect(),cx=r.x+r.width/2,cy=r.y+r.height/2,base={bubbles:true,cancelable:true,view:window,clientX:cx,clientY:cy};el.dispatchEvent(new PointerEvent('pointerover',{...base,pointerType:'mouse'}));el.dispatchEvent(new MouseEvent('mouseover',base));el.dispatchEvent(new PointerEvent('pointermove',{...base,pointerType:'mouse'}));el.dispatchEvent(new MouseEvent('mousemove',base));try{el.focus();}catch(e){}await sleep(60);el.dispatchEvent(new PointerEvent('pointerdown',{...base,pointerType:'mouse',button:0}));el.dispatchEvent(new MouseEvent('mousedown',{...base,button:0}));el.dispatchEvent(new PointerEvent('pointerup',{...base,pointerType:'mouse',button:0}));el.dispatchEvent(new MouseEvent('mouseup',{...base,button:0}));el.dispatchEvent(new MouseEvent('click',{...base,button:0}));try{el.click();}catch(e){}return true;}catch(e){return false;}};
  const findSwitcher=()=>{for(const d of docs){let b=d.querySelector(switcherSelector);if(b&&visible(b))return b;b=Array.from(d.querySelectorAll('button[aria-haspopup="menu"]')).find(x=>visible(x)&&(/モデル/.test(x.getAttribute('aria-label')||'')||/model/i.test(x.getAttribute('aria-label')||'')));if(b)return b;}return null;};
  const labelItems=xs=>xs.map(el=>({el,label:primaryLabel(el),submenu:el.getAttribute('aria-haspopup')==='menu',testId:el.getAttribute('data-test-id')||'',checked:el.getAttribute('aria-checked')==='true'})).filter(x=>x.label);
  const diagnostics=xs=>xs.slice(0,16).map(x=>({label:x.label,testId:x.testId,submenu:x.submenu,checked:x.checked,raw:norm(x.el.innerText).slice(0,60)}));
  const isGptTrigger=x=>/^gptSubMenuModelTrigger/i.test(x.testId)||(x.submenu&&/^gpt/i.test(x.label))||(x.submenu&&has(subTextOf(x.el),'OpenAI'));
  const findHit=(xs,c)=>isLatestGptCand(c)?(pickLatestGpt(xs.filter(x=>!x.submenu),c)||xs.find(isGptTrigger)||null):xs.find(x=>eq(x.label,c))||xs.find(x=>has(x.label,c))||(/^gpt/i.test(c)?xs.find(isGptTrigger):null);
  const btn=findSwitcher();
  if(!btn)return JSON.stringify({ok:true,changed:false,reason:'switcher_not_found',menuItems:[],subMenuItems:[],skipped:[],clickMethod:null,confirmSamples:[]});
  const current=norm(btn.innerText);
  if(candidates.length&&matchesModel(current,candidates[0],''))return JSON.stringify({ok:true,changed:false,reason:'already_selected',current,picked:candidates[0],priorityIndex:0,menuItems:[],subMenuItems:[],skipped:[],clickMethod:null,confirmSamples:[]});
  await fireMenuClick(btn);
  let items=[];for(let i=0;i<30&&!late();i++){items=collectItems();if(items.length)break;await sleep(100);}if(items.length){await sleep(150);const a=collectItems();if(a.length)items=a;}
  if(!items.length){pressEscape();return JSON.stringify({ok:true,changed:false,reason:'menu_not_found',current,menuItems:[],subMenuItems:[],skipped:[],clickMethod:null,confirmSamples:[]});}
  let labeled=labelItems(items),menuItems=diagnostics(labeled),skipped=[],observedSubMenuItems=[];
  const clickAndConfirm=async(hit,cand)=>{
    const before=new Set(collectItemsAll());await fireMenuClick(hit.el);let picked=hit.label,clicked=hit.el,subMenuItems=[],clickMethod='pointer';
    if(hit.submenu){let fresh=[];for(let i=0;i<20&&!late();i++){fresh=collectItemsAll().filter(x=>!before.has(x));if(fresh.length)break;await sleep(100);}if(fresh.length){const sub=fresh.map(el=>({el,label:primaryLabel(el)})).filter(x=>x.label);subMenuItems=sub.map(x=>x.label).slice(0,16);const suffix=cand.replace(/^GPT[\s-]*[\d.]*\s*/i,'');const h=isLatestGptCand(cand)?pickLatestGpt(sub,cand):sub.find(x=>eq(x.label,cand))||sub.find(x=>has(x.label,cand))||sub.find(x=>eq(x.label,suffix))||sub.find(x=>suffix&&has(x.label,suffix))||sub.find(x=>has(cand,x.label)&&x.label.length>=4);if(!h)return{applied:false,reason:'submenu_no_match',picked,subMenuItems,confirmSamples:[],menuStillOpen:menuRoot()!==null,clickMethod};picked=h.label;clicked=h.el;await fireMenuClick(clicked);}}
    const timeout=hit.submenu?5000:2000,t0=Date.now(),confirmSamples=[];let keyboard=false,menuStillOpen=false,first=true,after='';
    while(Date.now()-t0<timeout&&!late()){await sleep(first?50:100);first=false;after=norm((findSwitcher()||{innerText:''}).innerText);const t=Date.now()-t0;if(confirmSamples.length<10)confirmSamples.push({t,text:after});if(matchesModel(after,cand,picked))return{applied:true,after,picked,waitedMs:t,subMenuItems,confirmSamples,menuStillOpen:false,clickMethod};menuStillOpen=menuRoot()!==null;if(hit.submenu&&menuStillOpen&&!keyboard&&t>=800){keyboard=true;clickMethod='keyboard';fireEnter(clicked);}}
    return{applied:false,reason:late()?'deadline_exceeded':'confirm_failed',after,picked,waitedMs:Date.now()-t0,subMenuItems,confirmSamples,menuStillOpen:menuRoot()!==null,clickMethod};
  };
  for(let pi=0;pi<candidates.length;pi++){if(late()){pressEscape();return JSON.stringify({ok:true,changed:false,reason:'deadline_exceeded',current,tried:candidates.slice(0,pi),menuItems,subMenuItems:observedSubMenuItems,skipped,clickMethod:null,confirmSamples:[]});}const cand=candidates[pi],hit=findHit(labeled,cand);if(!hit){skipped.push({cand,reason:'not_matched'});continue;}if(hit.checked){pressEscape();return JSON.stringify({ok:true,changed:false,reason:'already_selected',current,picked:hit.label,priorityIndex:pi,menuItems,subMenuItems:observedSubMenuItems,skipped});}const r=await clickAndConfirm(hit,cand);if(r.subMenuItems&&r.subMenuItems.length)observedSubMenuItems=r.subMenuItems;if(r.applied)return JSON.stringify({ok:true,changed:true,reason:'selected',before:current,after:r.after,picked:r.picked,priorityIndex:pi,waitedMs:r.waitedMs,menuItems,subMenuItems:observedSubMenuItems,skipped,confirmSamples:r.confirmSamples,menuStillOpen:r.menuStillOpen,clickMethod:r.clickMethod});pressEscape();await sleep(150);pressEscape();await sleep(700);const after2=norm((findSwitcher()||{innerText:''}).innerText);if(matchesModel(after2,cand,r.picked||''))return JSON.stringify({ok:true,changed:true,reason:'selected_late',before:current,after:after2,picked:r.picked,priorityIndex:pi,waitedMs:r.waitedMs+700,menuItems,subMenuItems:observedSubMenuItems,skipped,confirmSamples:r.confirmSamples,menuStillOpen:r.menuStillOpen,clickMethod:r.clickMethod});skipped.push({cand,reason:r.reason||'confirm_failed',confirmSamples:r.confirmSamples||[],menuStillOpen:r.menuStillOpen===true,clickMethod:r.clickMethod||'pointer'});const b=findSwitcher();if(!b)break;await fireMenuClick(b);await sleep(300);items=collectItems();if(!items.length)break;labeled=labelItems(items);menuItems=diagnostics(labeled);}
  pressEscape();return JSON.stringify({ok:true,changed:false,reason:'model_not_in_menu',current,tried:candidates,menuItems,subMenuItems:observedSubMenuItems,skipped,clickMethod:null,confirmSamples:[]});
})()
'@
    try {
        # ⚠️ この式は awaitPromise で待つ非同期処理で、候補ごとにメニュー待ち・確認待ちの sleep が積み重なる。
        #    候補が3つ以上・メニューが開かない・窓が非表示でタイマーが間引かれる、が重なると20秒を超え、
        #    「CDP応答タイムアウト：Runtime.evaluate」になったうえ、ページ側では打ち切られずにメニュー操作が
        #    続いて添付・入力と競合していた。ページ側に持ち時間を持たせ、CDP の待ちはそれより長くとる。
        $budgetMs = [int]$script:KoseiModelSelectBudgetMs
        $js = $jsTpl.Replace('__CANDIDATES__', $candidatesJson).Replace('__SWITCHER__', (ConvertTo-KoseiJsString $switcherSel)).Replace('__BUDGET_MS__', [string]$budgetMs)
        $raw = [string](Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds ([int][Math]::Ceiling($budgetMs / 1000) + $script:KoseiModelSelectCdpMarginSeconds))
        $result = $raw | ConvertFrom-Json
        Write-KoseiLog ("モデル選択結果: " + $raw) 'INFO'
        if ([string]$result.reason -in @('switcher_not_found','menu_not_found','model_not_in_menu','deadline_exceeded')) { Write-KoseiLog ("モデル切替未実施（処理は継続）: " + [string]$result.reason) 'WARN' }
        return $result
    } catch {
        Write-KoseiLog ("モデル切替エラー（処理は継続）: " + $_.Exception.Message) 'WARN'
        return $null
    }
}

# ---------------------------------------------------------------------
# ファイル添付（Phase 0 実証ロジック）
# ---------------------------------------------------------------------
function Get-KoseiAttachmentSnapshot {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [string[]]$ExpectedNames = @(),
        [switch]$IncludeHtml
    )
    $selectors = $Settings.selectors
    $itemSels = New-Object System.Collections.Generic.List[string]
    $nameSels = New-Object System.Collections.Generic.List[string]
    $listSels = New-Object System.Collections.Generic.List[string]
    try { if (-not [string]::IsNullOrWhiteSpace([string]$selectors.attachment_item)) { $itemSels.Add([string]$selectors.attachment_item) } } catch {}
    try { foreach ($s in @($selectors.attachment_item_any)) { if ($s -and -not $itemSels.Contains([string]$s)) { $itemSels.Add([string]$s) } } } catch {}
    try { if (-not [string]::IsNullOrWhiteSpace([string]$selectors.attachment_name)) { $nameSels.Add([string]$selectors.attachment_name) } } catch {}
    try { foreach ($s in @($selectors.attachment_name_any)) { if ($s -and -not $nameSels.Contains([string]$s)) { $nameSels.Add([string]$s) } } } catch {}
    try { if (-not [string]::IsNullOrWhiteSpace([string]$selectors.attachment_list)) { $listSels.Add([string]$selectors.attachment_list) } } catch {}
    try { foreach ($s in @($selectors.attachment_list_any)) { if ($s -and -not $listSels.Contains([string]$s)) { $listSels.Add([string]$s) } } } catch {}
    $toJsonArray = { param($list) if ($list.Count -eq 1) { '[' + (ConvertTo-KoseiJsString $list[0]) + ']' } else { ConvertTo-Json -InputObject @($list.ToArray()) -Compress } }
    $expectedJson = if (@($ExpectedNames).Count -gt 0) { ConvertTo-Json -InputObject @($ExpectedNames) -Compress } else { '[]' }
    $tpl = @'
(() => {
  const itemSels = __ITEM_SELS__, nameSels = __NAME_SELS__, listSels = __LIST_SELS__, expectedNames = __EXPECTED_NAMES__;
/*__KOSEI_DOM__*/
  // 日本語 aria-label は完全一致にしない（「添付ファイル」「添付ファイル (2)」などの揺れを吸収する）。
  const semanticListSels = [
    '[focusgroup^="toolbar"][aria-label="添付ファイル"]',
    '[focusgroup^="toolbar"][aria-label*="添付"]',
    '[focusgroup^="toolbar"][aria-label*="attach" i]'
  ];
  const semanticItemSel = '[data-overflow-item="true"][aria-label]';
  const fallbackItemSels = [
    semanticItemSel,
    '[data-filename]', '[data-file-name]', '[data-attachment-file-name]',
    '.fai-BebopAttachment', '.fai-Attachment', '[class*="Attachment" i]',
    '[role="listitem"]'
  ];
  const fileSuffix = /\.(?:pdf|txt|md|docx?|xlsx?|csv|pptx?|zip)(?:[…‥]|\.)?$/iu;
  const statusOnly = /(?:upload|アップロード|processing|処理中|pending|準備中|loading|読み込み|添付中|進行中|progress|spinner|完了|complete|failed|失敗|error|エラー)/iu;
  const fileTokenRe = /[^\s"'<>()[\]{}、。,:：;；!?！？|]+?\.(?:pdf|txt|md|docx?|xlsx?|csv|pptx?|zip)(?:[…‥])?(?![A-Za-z0-9._-])/igu;
  const knownPrefixRe = /^(?:添付ファイル|ファイル名|filename|file\s*name|attachment|attached|file|name)\s*[:：]?\s*/iu;
  const knownSuffixRe = /(?:\s*(?:[-–—:：|]\s*)?\(?\s*(?:アップロード(?:完了|済み|中)?|uploaded?|uploading|complete(?:d)?|processing|pending|準備中|処理中|完了|失敗|failed|error)\s*\)?\s*)$/iu;
  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const normalize = value => {
    const text = clean(value);
    try { return text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' '); }
    catch { return text.toLocaleLowerCase().replace(/\s+/g, ' '); }
  };
  const expected = expectedNames.map(raw => ({ raw: clean(raw), norm: normalize(raw) })).filter(x => x.raw && x.norm);
  const stripDecorations = value => clean(value)
    .replace(/[.…‥]+$/g, '')
    .replace(knownPrefixRe, '')
    .replace(knownSuffixRe, '')
    .replace(/[.…‥]+$/g, '')
    .trim();
  const extractFileTokens = value => {
    const text = clean(value);
    const tokenMatches = text.match(fileTokenRe) || [];
    return [...new Set(tokenMatches.map(stripDecorations).filter(token => fileSuffix.test(token)))];
  };
  const extractNames = value => {
    const text = clean(value);
    if (!text) return [];
    const tokens = extractFileTokens(text);
    if (!expected.length) return tokens;
    const decorated = stripDecorations(text);
    const decoratedNorm = normalize(decorated);
    if (!decoratedNorm || !fileSuffix.test(decorated)) return [];
    return expected.filter(entry => entry.norm === decoratedNorm).map(entry => entry.raw);
  };
  const addNodeValues = (node, values) => {
    if (!node) return;
    values.push(node.textContent);
    try {
      for (const attr of node.getAttributeNames()) {
        if (attr === 'title' || attr.startsWith('aria-') || attr.startsWith('data-')) {
          values.push(node.getAttribute(attr));
        }
      }
    } catch {}
  };
  const nameCandidates = el => {
    if (!el) return [];
    const values = [];
    for (const selector of nameSels) {
      if (!selector) continue;
      try { for (const node of el.querySelectorAll(selector)) addNodeValues(node, values); } catch {}
    }
    addNodeValues(el, values);
    try { for (const node of el.querySelectorAll('*')) addNodeValues(node, values); } catch {}
    // /home renders the basename twice for accessibility, and the file type separately.
    // Reconstruct only unambiguous types inside an individual composer chip.
    if (el.matches('.fx-Attachment,[data-testid="attachment-chip"],[data-testid*="attachment"][role="listitem"]')) {
      const typeLabels = new Map([['テキスト ファイル', '.txt'], ['text file', '.txt'], ['pdf ファイル', '.pdf'], ['pdf file', '.pdf']]);
      const types = [...el.querySelectorAll('.fx-Attachment__secondaryContent')];
      const extensions = new Set(types.map(node => typeLabels.get(normalize(node.textContent))).filter(Boolean));
      if (extensions.size === 1) {
        const [ext] = extensions;
        for (const node of el.querySelectorAll('.fx-Attachment__content > span')) {
          if (!node.childElementCount && clean(node.textContent)) values.push(clean(node.textContent) + ext);
        }
      }
    }
    return [...new Set(values.flatMap(extractNames).filter(Boolean))];
  };
  const styleOk = x => {
    if (!x) return false;
    const s = x.ownerDocument.defaultView.getComputedStyle(x);
    return s.display !== 'none' && s.visibility !== 'hidden';
  };
  const strict = x => {
    if (!x || !styleOk(x)) return false;
    const r = x.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const loose = x => {
    if (!x || !styleOk(x)) return false;
    try { if (typeof x.checkVisibility === 'function') return x.checkVisibility({ visibilityProperty: true }); } catch {}
    for (let e = x; e && e.nodeType === 1; e = e.parentElement) if (!styleOk(e)) return false;
    return true;
  };
  // 現行M365の .fai-BebopLiteChatInput__attachments は複数チップを包むだけの
  // aggregate wrapper。これを1アイテムとして数えると一対一照合がタイムアウトするため、
  // semantic item の子を持つ wrapper は候補から除外する。
  // 複数形・List の入れ物（fai-BebopLiteChatInput__attachments / fai-AttachmentList など）は、
  // 子チップが無い空のときもチップではない（実測 2026-12: 添付0件の /chat に空の __attachments が残り、
  // [class*="Attachment" i] の fallback で名前なし1件と数えて毎パケット「残留添付を削除」していた）。
  const aggregateClassRe = /(?:attachments|attachment-?list)$/i;
  const isAggregateWrapper = x => {
    if (!x || !x.matches) return false;
    try { if (x.matches(semanticItemSel)) return false; } catch {}
    try { if (String(x.getAttribute('class') || '').split(/\s+/).some(c => aggregateClassRe.test(c))) return true; } catch {}
    try { return !!x.querySelector(semanticItemSel); } catch { return false; }
  };
  const isItemCandidate = x => !!x && !isAggregateWrapper(x);
  // 汎用 fallback（クラス名の部分一致など）では、子要素・文字・名前の入りうる属性（title / aria-* / data-*）の
  // どれも無い空ノードをチップにしない。
  const isEmptyNode = x => {
    try {
      if (x.children && x.children.length) return false;
      if (clean(x.textContent)) return false;
      for (const attr of x.getAttributeNames()) {
        if ((attr === 'title' || attr.startsWith('aria-') || attr.startsWith('data-')) && clean(x.getAttribute(attr))) return false;
      }
      return true;
    } catch { return false; }
  };
  // querySelectorAll() は root 自身を含めない。現行M365では semantic list selector が
  // 個々の添付チップ自身に一致することがあるため、root も同じ判定経路に含める。
  const queryIncludingRoot = (root, selector) => {
    const found = [];
    try { if (root && root.matches && root.matches(selector)) found.push(root); } catch {}
    try { found.push(...root.querySelectorAll(selector)); } catch {}
    return [...new Set(found)];
  };
  let laxUsed = false;
  const pick = (root, selectors, itemCandidates = false) => {
    for (const selector of selectors) {
      if (!selector) continue;
      let found = [];
      try { found = queryIncludingRoot(root, selector).filter(x => strict(x) && (!itemCandidates || isItemCandidate(x))); } catch {}
      if (found.length) return { found, sel: selector };
    }
    for (const selector of selectors) {
      if (!selector) continue;
      let found = [];
      try { found = queryIncludingRoot(root, selector).filter(x => loose(x) && (!itemCandidates || isItemCandidate(x))); } catch {}
      if (found.length) { laxUsed = true; return { found, sel: selector }; }
    }
    return { found: [], sel: '' };
  };
  const docs = kDocs.length ? kDocs : [document];
  let list = null, usedListSelector = '';
  for (const doc of docs) {
    const result = pick(doc, [...new Set([...listSels, ...semanticListSels])]);
    if (result.found.length) { list = result.found[result.found.length - 1]; usedListSelector = result.sel; break; }
  }
  const scope = list || document;
  let els = [], usedItemSelector = '';
  { const result = pick(scope, itemSels, true); els = result.found; usedItemSelector = result.sel; }
  const appendVisibleNodes = (selector, seen) => {
    if (!selector) return 0;
    let found = [];
    try { found = queryIncludingRoot(scope, selector).filter(x => strict(x) && isItemCandidate(x) && !isEmptyNode(x)); } catch {}
    if (!found.length) {
      try {
        found = queryIncludingRoot(scope, selector).filter(x => loose(x) && isItemCandidate(x) && !isEmptyNode(x));
        if (found.length) laxUsed = true;
      } catch {}
    }
    let added = 0;
    for (const el of found) {
      if (seen.has(el)) continue;
      seen.add(el);
      els.push(el);
      added++;
    }
    return added;
  };
  if (expected.length) {
    const seen = new Set(els);
    const expectedCovered = () => expected.every(entry =>
      els.some(el => nameCandidates(el).some(name => normalize(name) === entry.norm)));
    const fallbackUsed = [];
    for (const selector of fallbackItemSels) {
      if (expectedCovered()) break;
      if (appendVisibleNodes(selector, seen) > 0) fallbackUsed.push(selector);
    }
    if (fallbackUsed.length) {
      const primaryLabel = usedItemSelector ? 'primary:' + usedItemSelector : 'fallback';
      usedItemSelector = primaryLabel + ' + ' + fallbackUsed.map(selector => 'fallback:' + selector).join(' + ');
    }
  } else if (!els.some(el => nameCandidates(el).length)) {
    for (const selector of fallbackItemSels) {
      let found = [];
      try { found = queryIncludingRoot(scope, selector).filter(el => isItemCandidate(el) && nameCandidates(el).length && (strict(el) || loose(el))); } catch {}
      if (found.length) { els = found; usedItemSelector = 'fallback:' + selector; break; }
    }
  }
  const items = els.map(el => {
    const names = nameCandidates(el);
    const liveEl = (el.matches && el.matches('[aria-live]')) ? el : el.querySelector('[aria-live]');
    const busy = !!((el.matches && el.matches('[role="progressbar"],progress,[aria-busy="true"],[class*="progress" i],[class*="spinner" i]'))
      || el.querySelector('[role="progressbar"],progress,[aria-busy="true"],[class*="progress" i],[class*="spinner" i]'));
    return { name: names[0] || '', names, live: liveEl ? clean(liveEl.textContent) : '', busy };
  });
  // アップロード失敗は チップの aria-live だけでなく、画面上の [role="alert"] に出ることがある。
  let alerts = [];
  try { alerts = kAll('[role="alert"]').filter(kShown).map(a => clean(a.innerText || a.textContent)).filter(Boolean).map(t => t.slice(0, 200)).slice(0, 5); } catch {}
  return JSON.stringify({ count: items.length, items, usedItemSelector, usedListSelector, laxUsed, alerts, listHtml: list ? list.outerHTML.slice(0, 4000) : '' });
})()
'@
    $js = (Expand-KoseiPageJs -Template $tpl).
        Replace('__ITEM_SELS__', (& $toJsonArray $itemSels)).
        Replace('__NAME_SELS__', (& $toJsonArray $nameSels)).
        Replace('__LIST_SELS__', (& $toJsonArray $listSels)).
        Replace('__EXPECTED_NAMES__', $expectedJson)
    $raw = Invoke-KoseiCdpReadEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 20 -Label 'attachment-snapshot'
    $snap = $raw | ConvertFrom-Json
    if (-not $IncludeHtml) { $snap.listHtml = '' }
    return $snap
}

function Test-KoseiAttachmentNameMatch {
    param([AllowNull()][string]$Actual, [AllowNull()][string]$Expected)
    $norm = {
        param($s)
        $v = ([string]$s).Trim()
        try { $v = $v.Normalize([System.Text.NormalizationForm]::FormKC) } catch {}
        $v = [regex]::Replace($v, '\s+', ' ').ToLowerInvariant()
        return $v
    }
    $a = & $norm $Actual
    $e = & $norm $Expected
    $a = [regex]::Replace($a, '[.…‥]+$', '')
    $e = [regex]::Replace($e, '[.…‥]+$', '')
    if ($a -eq $e) { return $true }
    if ([IO.Path]::GetExtension($a) -ne [IO.Path]::GetExtension($e)) { return $false }
    return ([IO.Path]::GetFileName($a) -eq [IO.Path]::GetFileName($e))
}

function Test-KoseiAttachmentSnapshotHasName {
    param(
        [AllowNull()]$Snapshot,
        [Parameter(Mandatory=$true)][string]$Expected
    )
    foreach ($item in @($Snapshot.items)) {
        $candidates = @([string]$item.name)
        try { $candidates += @($item.names | ForEach-Object { [string]$_ }) } catch {}
        foreach ($candidate in $candidates) {
            if (Test-KoseiAttachmentNameMatch -Actual $candidate -Expected $Expected) { return $true }
        }
    }
    return $false
}

# file input の探索順（2026-12 改訂。既存の経路を先頭に残し、後ろへフォールバックを足す）:
#   1. 設定 file_input（既定 #upload-file-button）           … DOM.querySelector（本体 document）
#   2. 設定 file_input_fallback                              … DOM.querySelector
#   3. ページ内JS（same-origin iframe・open Shadow DOM も辿る）:
#        設定セレクタ → コンポーザー内 input[type=file] → accept が添付する拡張子（.txt/.pdf）に合うもの
#        → accept 無指定・ワイルドカードのもの（いずれもコンポーザーに最も近いもの）
#   4. それでも無ければ、添付ボタンを押して Page.fileChooserOpened を受け、その backendNodeId へ設定する
#      （file input が「+」メニュー展開後に動的生成される UI 向け。ネイティブのファイル選択画面は出さない）
$script:KoseiFileInputSearchJs = @'
(() => {
  const sels = __FILE_SELS__, inputSels = __INPUT_SELS__, ext = __FILE_EXT__;
/*__KOSEI_DOM__*/
  for (const s of sels) { if (!s) continue; const e = kFirst(s); if (e) return e; }
  const hit = kFindInput(inputSels);
  const composer = hit ? kComposer(hit.el) : null;
  if (composer) { try { const e = composer.querySelector('input[type="file"]'); if (e && !e.disabled) return e; } catch (x) {} }
  const files = kAll('input[type="file"]').filter(e => !e.disabled);
  if (!files.length) return null;
  const acceptOf = e => String(e.getAttribute('accept') || '').toLowerCase();
  const acceptOk = e => { const a = acceptOf(e); if (!a) return false; if (ext && a.indexOf(ext) >= 0) return true; if (ext === '.txt' || ext === '.md') return /text\/(?:plain|markdown|\*)/.test(a); if (ext === '.pdf') return /application\/pdf|\bpdf\b/.test(a); return false; };
  const permissive = e => { const a = acceptOf(e).trim(); return !a || a.indexOf('*/*') >= 0; };
  const anchor = composer || (hit && hit.el) || null;
  const chainOf = n => { const s = []; for (let e = n; e; e = e.parentNode || (e.host || null)) s.push(e); return s; };
  const closeness = f => { if (!anchor) return 0; const mine = new Set(chainOf(anchor)); const chain = chainOf(f); for (let i = 0; i < chain.length; i++) { if (mine.has(chain[i])) return chain.length - i; } return 0; };
  const nearest = list => { let best = null, score = -1; for (const f of list) { const c = closeness(f); if (c > score) { best = f; score = c; } } return best; };
  return nearest(files.filter(acceptOk)) || nearest(files.filter(permissive));
})()
'@

$script:KoseiFileChooserClickJs = @'
(async () => {
  const inputSels = __INPUT_SELS__;
/*__KOSEI_DOM__*/
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const hit = kFindInput(inputSels);
  const composer = hit ? kComposer(hit.el) : null;
  const inputEl = hit ? hit.el : null;
  // 添付ボタン: 個人用／新しい M365 の「+」（data-testid=PlusMenuButton「ソースの追加と管理」）を最優先。
  // 読み込み中（PlusMenuButtonLoading・aria-busy・disabled）や入力欄直後の仮ボタン（chat-input-attach-button「追加」）なら
  // 確定するまで少し待つ（実測: 仮ボタン→Loading→PlusMenuButton まで約3.4秒）。
  const pick = () => {
    const pools = [];
    if (composer) pools.push(Array.from(composer.querySelectorAll('button,[role="button"]')));
    pools.push(kAll('button,[role="button"]'));
    let pending = null;
    for (const pool of pools) {
      const cands = pool.filter(b => kShown(b) && kIsRealButton(b, inputEl)).map(b => ({ b, st: kAttachButtonState(b) })).filter(x => x.st);
      const ready = cands.find(x => x.st === 'ready' && String(x.b.getAttribute('data-testid') || '') === 'PlusMenuButton') || cands.find(x => x.st === 'ready');
      if (ready) return { btn: ready.b, pending: false };
      if (!pending) pending = cands.find(x => x.st === 'loading' || x.st === 'placeholder') || null;
    }
    return { btn: null, pending: !!pending };
  };
  let got = pick();
  for (let i = 0; i < 24 && !got.btn && got.pending; i++) { await sleep(250); got = pick(); }
  let btn = got.btn;
  // 待っても確定しないとき、押せる仮ボタン（chat-input-attach-button「追加」もメニューボタン）があれば最後の手段として押す。
  if (!btn) { const ph = kAll('button,[role="button"]').find(b => kShown(b) && kIsRealButton(b, inputEl) && kAttachButtonState(b) === 'placeholder' && !b.disabled && b.getAttribute('aria-disabled') !== 'true'); if (ph) btn = ph; }
  if (!btn) return JSON.stringify({ clicked: false, reason: got.pending ? 'attach-button-loading' : 'attach-button-not-found', composer: !!composer });
  btn.click();
  await sleep(1500);
  // メニューが開いた場合は「このデバイスからアップロード」系の項目を押す（クラウド上のファイル選択は避ける）。
  const items = kAll('[role="menuitem"],[role="menuitemradio"],[role="option"]').filter(m => kShown(m));
  const cloudRe = /onedrive|sharepoint|クラウド|cloud/i;
  const deviceRe = /このデバイス|デバイスから|コンピューター|from (?:this )?(?:device|computer)|upload from (?:this )?(?:device|computer)/i;
  const uploadRe = /ファイルのアップロード|ファイルをアップロード|アップロード|upload/i;
  const item = items.find(m => deviceRe.test(kLabelOf(m)) && !cloudRe.test(kLabelOf(m))) || items.find(m => uploadRe.test(kLabelOf(m)) && !cloudRe.test(kLabelOf(m)));
  if (item) { item.click(); await sleep(1500); }
  return JSON.stringify({ clicked: true, label: kLabelOf(btn).slice(0, 60), menuClicked: !!item, menuLabel: item ? kLabelOf(item).slice(0, 60) : '' });
})()
'@

# 添付ボタン・file input の準備状態（同期・読み取りのみ）。個人用／新しい M365 Copilot は入力欄が出た直後
# 「追加」の仮ボタン（chat-input-attach-button）だけで <input id="upload-file-button" type="file"> がまだ無い。
# 約2.6秒後に file input が出て、ボタンが PlusMenuButtonLoading（aria-busy・disabled）→ PlusMenuButton と確定する（実測 2026-12）。
$script:KoseiAttachReadinessJs = @'
(() => {
  /* kosei-attach-ready */
  const sels = __FILE_SELS__;
/*__KOSEI_DOM__*/
  let fileInput = false;
  for (const s of sels) { if (!s) continue; try { const e = kFirst(s); if (e && !e.disabled) { fileInput = true; break; } } catch (x) {} }
  if (!fileInput) fileInput = kAll('input[type="file"]').some(e => !e.disabled);
  const states = kAll('button,[role="button"]').filter(visible).map(kAttachButtonState).filter(Boolean);
  return JSON.stringify({ fileInput, loading: states.indexOf('loading') >= 0, placeholder: states.indexOf('placeholder') >= 0, ready: states.indexOf('ready') >= 0 });
})()
'@

function Get-KoseiFileInputSearchExpression {
    param([Parameter(Mandatory=$true)]$Settings, [Parameter(Mandatory=$true)][string]$File, [string[]]$Selectors = @())
    $sels = @($Selectors | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
    $selsJson = ConvertTo-KoseiJsonStringArray -Values $sels
    $ext = ([string][System.IO.Path]::GetExtension($File)).ToLowerInvariant()
    return (Expand-KoseiPageJs -Template $script:KoseiFileInputSearchJs).Replace('__FILE_SELS__', $selsJson).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings)).Replace('__FILE_EXT__', (ConvertTo-KoseiJsString $ext))
}

# ページ内JSで file input を探し、見つかれば nodeId を返す（無ければ 0）。同じソケットで実行する（規約3）。
function Find-KoseiFileInputNodeOnSocket {
    param([Parameter(Mandatory=$true)]$WebSocket, [Parameter(Mandatory=$true)]$Settings, [Parameter(Mandatory=$true)][string]$File, [string[]]$Selectors = @())
    $expr = Get-KoseiFileInputSearchExpression -Settings $Settings -File $File -Selectors $Selectors
    $ev = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Runtime.evaluate' -Params @{ expression=$expr; returnByValue=$false; userGesture=$true } -TimeoutSeconds 15
    $objectId = ''
    if (-not $ev.error -and $ev.result -and $ev.result.result) { $objectId = [string]$ev.result.result.objectId }
    if ([string]::IsNullOrWhiteSpace($objectId)) { return 0 }
    $rq = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'DOM.requestNode' -Params @{ objectId=$objectId } -TimeoutSeconds 15
    if ($rq.error -or -not $rq.result) { return 0 }
    return [int]$rq.result.nodeId
}

# file input が DOM に無いときの最後の手段。ファイル選択画面の横取りを有効にしてから添付ボタンを押し、
# Page.fileChooserOpened の backendNodeId へ直接ファイルを設定する。
# ⚠️ 横取りを有効にできない（Page.enable が返らない等）ときはボタンを押さない。押すとネイティブの
#    ファイル選択画面が開いてページが止まる。
# 戻り値: [pscustomobject]@{ ok; requested; via; detail }。requested=$true は DOM.setFileInputFiles を送った後（再試行禁止）。
function Invoke-KoseiFileChooserAttachOnSocket {
    param([Parameter(Mandatory=$true)]$WebSocket, [Parameter(Mandatory=$true)]$Settings, [Parameter(Mandatory=$true)][string]$File, [string[]]$Selectors = @())
    $result = [pscustomobject]@{ ok=$false; requested=$false; via=''; detail='' }
    $intercepting = $false
    try {
        try {
            $en = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Page.enable' -TimeoutSeconds 5
            if ($en.error) { $result.detail = 'Page.enable error'; return $result }
            $ic = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Page.setInterceptFileChooserDialog' -Params @{ enabled = $true } -TimeoutSeconds 5
            if ($ic.error) { $result.detail = 'setInterceptFileChooserDialog error: ' + ($ic.error | ConvertTo-Json -Compress); return $result }
            $intercepting = $true
        } catch { $result.detail = 'file chooser interception unavailable: ' + $_.Exception.Message; return $result }
        # ボタンを押す前に送信先を確かめる（押した後にファイルを渡す先も同じソケットで再確認する）。
        $null = Assert-KoseiTrustedCopilotOriginOnSocket -WebSocket $WebSocket -Settings $Settings
        $chooser = @{ backendNodeId = 0 }
        $onEvent = {
            param($evt)
            if ([string]$evt.method -eq 'Page.fileChooserOpened' -and $chooser.backendNodeId -le 0) {
                try { $chooser.backendNodeId = [int]$evt.params.backendNodeId } catch {}
            }
        }
        $clickExpr = (Expand-KoseiPageJs -Template $script:KoseiFileChooserClickJs).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings))
        $click = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Runtime.evaluate' -Params @{ expression=$clickExpr; awaitPromise=$true; returnByValue=$true; userGesture=$true } -TimeoutSeconds 20 -OnEvent $onEvent
        $clickInfo = ''
        try { $clickInfo = [string]$click.result.result.value } catch {}
        $result.detail = $clickInfo
        if ($chooser.backendNodeId -gt 0) {
            $null = Assert-KoseiTrustedCopilotOriginOnSocket -WebSocket $WebSocket -Settings $Settings
            $result.requested = $true
            $r = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'DOM.setFileInputFiles' -Params @{ backendNodeId = $chooser.backendNodeId; files = @([string]$File) }
            if ($r.error) { throw ('DOM.setFileInputFiles(fileChooser) failed: ' + ($r.error | ConvertTo-Json -Compress)) }
            $result.ok = $true; $result.via = 'file-chooser'
            return $result
        }
        # 選択画面の通知は無いが、ボタンを押したことで input が生成されたかもしれない。
        $nodeId = Find-KoseiFileInputNodeOnSocket -WebSocket $WebSocket -Settings $Settings -File $File -Selectors $Selectors
        if ($nodeId -gt 0) {
            $null = Assert-KoseiTrustedCopilotOriginOnSocket -WebSocket $WebSocket -Settings $Settings
            $result.requested = $true
            $r = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'DOM.setFileInputFiles' -Params @{ nodeId = $nodeId; files = @([string]$File) }
            if ($r.error) { throw ('DOM.setFileInputFiles(dynamic input) failed: ' + ($r.error | ConvertTo-Json -Compress)) }
            $result.ok = $true; $result.via = 'dynamic-input'
            return $result
        }
        # 何も起きなかったら開いたメニューを閉じておく。
        try { $null = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Runtime.evaluate' -Params @{ expression="(() => { const o={key:'Escape',code:'Escape',keyCode:27,which:27,bubbles:true,cancelable:true}; const t=document.activeElement||document.body; t.dispatchEvent(new KeyboardEvent('keydown',o)); t.dispatchEvent(new KeyboardEvent('keyup',o)); return true; })()"; returnByValue=$true } -TimeoutSeconds 5 } catch {}
        return $result
    } finally {
        if ($intercepting -and [string]$WebSocket.State -eq 'Open') {
            try { $null = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Page.setInterceptFileChooserDialog' -Params @{ enabled = $false } -TimeoutSeconds 5 } catch {}
        }
    }
}

# 添付ボタンの読み込み（仮ボタン・PlusMenuButtonLoading）が終わり、file input が出るまで短く待つ（同じソケット・読み取りのみ）。
# ⚠️ 待つのは「読み込み中の印がある間」だけ。印が無い UI（file input が「+」メニュー展開後に作られる等）では待たずに戻る。
#    file input が出ても仮ボタンのままなら、Loading への切り替わり（実測 約0.3秒後）を短く見届けてから戻る。
# 戻り値: [pscustomobject]@{ fileInput; loading; placeholder; waitedMs; polls; timedOut }
$script:KoseiAttachControlWaitSeconds = 15
$script:KoseiAttachPlaceholderSettleMs = 1500
function Wait-KoseiAttachControlReadyOnSocket {
    param([Parameter(Mandatory=$true)]$WebSocket, [Parameter(Mandatory=$true)]$Settings, [string[]]$Selectors = @(),
        [int]$TimeoutSeconds = $script:KoseiAttachControlWaitSeconds)
    $sels = @($Selectors | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
    $expr = (Expand-KoseiPageJs -Template $script:KoseiAttachReadinessJs).Replace('__FILE_SELS__', (ConvertTo-KoseiJsonStringArray -Values $sels))
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $settle = $null
    $polls = 0
    $state = $null
    while ($true) {
        $polls++
        $state = $null
        try {
            $ev = Invoke-KoseiCdpOnSocket -WebSocket $WebSocket -Method 'Runtime.evaluate' -Params @{ expression=$expr; returnByValue=$true } -TimeoutSeconds 15
            if (-not $ev.error -and $ev.result -and $ev.result.result -and -not $ev.result.exceptionDetails) { $state = ([string]$ev.result.result.value) | ConvertFrom-Json }
        } catch {
            # 応答タイムアウトは呼び出し側の「張り直して1回やり直す」に任せる。それ以外は待たずに従来の探索へ進む。
            if (Test-KoseiCdpResponseTimeout -ErrorRecord $_) { throw }
            $state = $null
        }
        if ($null -eq $state) {
            return [pscustomobject]@{ fileInput=$false; loading=$false; placeholder=$false; waitedMs=[int]$sw.ElapsedMilliseconds; polls=$polls; timedOut=$false; unknown=$true }
        }
        $fileInput = [bool]$state.fileInput; $loading = [bool]$state.loading; $placeholder = [bool]$state.placeholder
        $pending = $loading -or ($placeholder -and -not $fileInput)
        if (-not $pending -and $fileInput -and $placeholder) {
            if ($null -eq $settle) { $settle = [System.Diagnostics.Stopwatch]::StartNew() }
            if ($settle.ElapsedMilliseconds -lt [int]$script:KoseiAttachPlaceholderSettleMs) { $pending = $true }
        }
        if (-not $pending) {
            return [pscustomobject]@{ fileInput=$fileInput; loading=$loading; placeholder=$placeholder; waitedMs=[int]$sw.ElapsedMilliseconds; polls=$polls; timedOut=$false; unknown=$false }
        }
        if ($sw.Elapsed.TotalSeconds -ge [double]$TimeoutSeconds) {
            return [pscustomobject]@{ fileInput=$fileInput; loading=$loading; placeholder=$placeholder; waitedMs=[int]$sw.ElapsedMilliseconds; polls=$polls; timedOut=$true; unknown=$false }
        }
        Start-Sleep -Milliseconds 250
    }
}

function Invoke-KoseiSetFileInputFile {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string]$File
    )
    $selector = [string](Get-KoseiSelector -Settings $Settings -Name 'file_input')
    $fallback = [string](Get-KoseiSelector -Settings $Settings -Name 'file_input_fallback')
    # ⚠️ ノード探し・送信先確認（読み取り）の途中で応答タイムアウトになったときだけ、接続を張り直して1回やり直す。
    #    ファイルの設定を送った後はやり直さない（遅れて効いていたら同じファイルが2つ付く）。
    for ($attempt = 0; ; $attempt++) {
        $ws = $null
        $filesRequested = $false
        try {
            $ws = Connect-KoseiWebSocket -WebSocketUrl $WsUrl
            $null = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'DOM.enable'
            # 入力欄が出た直後は file input がまだ無い／添付ボタンが読み込み中のことがある（個人用 Copilot 実測）。
            # 読み込み中の印がある間だけ待ってから、DOM を取り直して探す（待った後のノードは作り直されている可能性がある）。
            $ready = Wait-KoseiAttachControlReadyOnSocket -WebSocket $ws -Settings $Settings -Selectors @($selector, $fallback)
            if ($ready.waitedMs -ge 500 -or $ready.timedOut) {
                Write-KoseiLog ("添付ボタンの読み込み完了を待機 waitedMs=" + [int]$ready.waitedMs + " fileInput=" + [string]$ready.fileInput + " loading=" + [string]$ready.loading + " placeholder=" + [string]$ready.placeholder + " timedOut=" + [string]$ready.timedOut) 'INFO'
            }
            $r = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'DOM.getDocument' -Params @{ depth = 1 }
            if ($r.error) { throw ('DOM.getDocument failed: ' + ($r.error | ConvertTo-Json -Compress)) }
            $rootId = [int]$r.result.root.nodeId
            $nodeId = 0
            $via = ''
            foreach ($sel in @($selector, $fallback)) {
                if ([string]::IsNullOrWhiteSpace([string]$sel)) { continue }
                $r = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'DOM.querySelector' -Params @{ nodeId = $rootId; selector = [string]$sel }
                $found = 0
                if (-not $r.error -and $r.result -and $r.result.nodeId) { $found = [int]$r.result.nodeId }
                if ($found -gt 0) { $nodeId = $found; $via = 'selector:' + [string]$sel; break }
            }
            # The M365 composer can expose unrelated generic file inputs.
            # Use its attachment menu first when no configured selector matches.
            $preferChooser = ([Uri][string]$Settings.copilot_url).Host -in @('copilot.cloud.microsoft','m365.cloud.microsoft')
            if ($nodeId -le 0 -and !$preferChooser) {
                # same-origin iframe / Shadow DOM 内、またはセレクタが変わった file input をページ内JSで探す。
                $nodeId = Find-KoseiFileInputNodeOnSocket -WebSocket $ws -Settings $Settings -File $File -Selectors @($selector, $fallback)
                if ($nodeId -gt 0) { $via = 'runtime-search' }
            }
            if ($nodeId -le 0) {
                $chooser = Invoke-KoseiFileChooserAttachOnSocket -WebSocket $ws -Settings $Settings -File $File -Selectors @($selector, $fallback)
                if ($chooser.requested) { $filesRequested = $true }
                if ($chooser.ok) {
                    Write-KoseiLog ("添付入力をフォールバックで設定 via=" + [string]$chooser.via + " detail=" + [string]$chooser.detail) 'WARN'
                    return [pscustomobject]@{ ok=$true; file=[string]$File; nodeId=0; via=[string]$chooser.via }
                }
                $screen = Get-KoseiCopilotScreenState -WsUrl $WsUrl -Settings $Settings
                $diag = Format-KoseiCopilotScreenDiagnostic -State $screen
                throw ("添付入力を検出できませんでした。selector=$selector / fallback=$fallback / fileChooser=" + [string]$chooser.detail + " / " + $diag)
            }
            # ノードを毎回取り直した直後、同じCDP socketで送信先を再確認する。
            $null = Assert-KoseiTrustedCopilotOriginOnSocket -WebSocket $ws -Settings $Settings
            $filesRequested = $true
            $r = Invoke-KoseiCdpOnSocket -WebSocket $ws -Method 'DOM.setFileInputFiles' -Params @{
                nodeId = $nodeId
                files = @([string]$File)
            }
            if ($r.error) { throw ('DOM.setFileInputFiles failed: ' + ($r.error | ConvertTo-Json -Compress)) }
            if ($via -ne ('selector:' + $selector)) { Write-KoseiLog ("添付入力を既定外の経路で検出 via=$via") 'INFO' }
            return [pscustomobject]@{ ok=$true; file=[string]$File; nodeId=$nodeId; via=$via }
        } catch {
            if ($filesRequested -or $attempt -ge 1 -or -not (Test-KoseiCdpResponseTimeout -ErrorRecord $_)) { throw }
            Write-KoseiLog ('添付入力の準備中にCDP応答タイムアウト。接続を張り直して1回だけやり直します: ' + $_.Exception.Message) 'WARN'
            try { $null = Invoke-KoseiCdpPageUnblock -WebSocketUrl $WsUrl -Caller 'Invoke-KoseiSetFileInputFile' } catch {}
            Start-Sleep -Milliseconds 1000
        } finally {
            if ($null -ne $ws) { try { $ws.Dispose() } catch {} }
        }
    }
}

# 可視の [role="alert"] のうち、添付の失敗を表すものを返す（無ければ空）。
# 関係のない通知（ネットワーク警告など）で止めないよう、失敗語に加えて
# 「ファイル/添付/アップロード」系の語か期待ファイル名を含むものだけを採る。
function Get-KoseiAttachmentAlertFailure {
    param([AllowEmptyCollection()][object[]]$Alerts = @(), [AllowEmptyCollection()][string[]]$ExpectedNames = @(), [Parameter(Mandatory=$true)][regex]$FailPattern)
    foreach ($a in @($Alerts)) {
        $text = [string]$a
        if ([string]::IsNullOrWhiteSpace($text) -or -not $FailPattern.IsMatch($text)) { continue }
        $aboutFile = $text -match '(?i)upload|アップロード|ファイル|file|添付|attach'
        if (-not $aboutFile) { foreach ($n in @($ExpectedNames)) { if ($n -and $text.IndexOf([string]$n, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $aboutFile = $true; break } } }
        if ($aboutFile) { return $text }
    }
    return ''
}

function Wait-KoseiAttachmentChip {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string]$Expected,
        [int]$TimeoutSeconds = 60,
        [scriptblock]$ShouldCancel = $null
    )
    $deadline = (Get-Date).AddSeconds([Math]::Max(15, $TimeoutSeconds))
    $lastError = ''
    while ((Get-Date) -lt $deadline) {
        if ($ShouldCancel -and (& $ShouldCancel)) {
            try { $null = Invoke-KoseiClickStop -WsUrl $WsUrl } catch {}
            return [pscustomobject]@{ ok=$false; cancelled=$true; expected=$Expected }
        }
        try {
            $snap = Get-KoseiAttachmentSnapshot -WsUrl $WsUrl -Settings $Settings -ExpectedNames @($Expected)
            if ((Test-KoseiAttachmentSnapshotHasName -Snapshot $snap -Expected $Expected) -and
                !@($snap.items | Where-Object { $_.busy }).Count) {
                return [pscustomobject]@{ ok=$true; cancelled=$false; expected=$Expected; snapshot=$snap }
            }
        } catch {
            $lastError = [string]$_.Exception.Message
        }
        Start-Sleep -Milliseconds 250
    }
    return [pscustomobject]@{ ok=$false; cancelled=$false; expected=$Expected; error=$lastError }
}

function Invoke-KoseiAttachmentSequence {
    param(
        [Parameter(Mandatory=$true)][string[]]$Files,
        [Parameter(Mandatory=$true)][scriptblock]$SetFile,
        [Parameter(Mandatory=$true)][scriptblock]$WaitForChip,
        [scriptblock]$ShouldCancel = $null,
        [scriptblock]$OnCancel = $null
    )
    foreach ($file in $Files) {
        if ($ShouldCancel -and (& $ShouldCancel)) {
            if ($OnCancel) { try { & $OnCancel } catch {} }
            return [pscustomobject]@{ ok=$false; cancelled=$true; file=$file }
        }
        & $SetFile $file
        $wait = & $WaitForChip $file
        if ($wait.cancelled -eq $true) {
            return [pscustomobject]@{ ok=$false; cancelled=$true; file=$file }
        }
        if ($wait.ok -ne $true) {
            throw ("添付チップが確認できませんでした: " + $file + " / " + [string]$wait.error)
        }
    }
    return [pscustomobject]@{ ok=$true; cancelled=$false; count=$Files.Count }
}

function Clear-KoseiResidualAttachments {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [string]$Reason = 'start',
        [string[]]$ExpectedNames = @()
    )
    $snap = Get-KoseiAttachmentSnapshot -WsUrl $WsUrl -Settings $Settings -ExpectedNames $ExpectedNames
    if ([int]$snap.count -le 0) { return $snap }
    # 設定が旧版のままでも、現行M365の focusgroup リストを安全側の組み込み候補として見る。
    $listSels=@('[focusgroup^="toolbar"][aria-label="添付ファイル"]','[focusgroup^="toolbar"][aria-label*="添付"]','[focusgroup^="toolbar"][aria-label*="attach" i]')
    try { foreach ($s in @($Settings.selectors.attachment_list_any)) { if ($s -and -not $listSels.Contains([string]$s)) { $listSels += [string]$s } } } catch {}
    try { if ($Settings.selectors.attachment_list) { $listSels=@([string]$Settings.selectors.attachment_list)+$listSels } } catch {}
    $itemSels=@('[data-overflow-item="true"][aria-label]')
    try { foreach ($s in @($Settings.selectors.attachment_item_any)) { if ($s -and -not $itemSels.Contains([string]$s)) { $itemSels += [string]$s } } } catch {}
    try { if ($Settings.selectors.attachment_item) { $itemSels=@([string]$Settings.selectors.attachment_item)+$itemSels } } catch {}
    $listJson=ConvertTo-Json -InputObject @($listSels) -Compress
    $itemJson=ConvertTo-Json -InputObject @($itemSels) -Compress
    $tpl=@'
(() => {
  const sels=__LIST_SELS__, itemSels=__ITEM_SELS__;
/*__KOSEI_DOM__*/
  const semanticItemSel='[data-overflow-item="true"][aria-label]';
  const isItem=e=>{if(!e||!e.matches)return false;try{if(e.matches(semanticItemSel))return true;return !e.querySelector(semanticItemSel);}catch(x){return false;}};
  let list=null;
  for(const s of sels){let a=[];try{a=kAll(s).filter(visible);}catch(x){}if(a.length){list=a[a.length-1];break;}}
  if(!list)return JSON.stringify({clicked:0});
  const items=[],seenItems=new Set();
  for(const s of itemSels){if(!s)continue;let found=[];try{found=Array.from(list.querySelectorAll(s)).filter(e=>isItem(e)&&visible(e));}catch(x){}for(const e of found){if(seenItems.has(e))continue;seenItems.add(e);items.push(e);}}
  const buttons=[],seenButtons=new Set();
  for(const item of items){let found=[];try{found=Array.from(item.querySelectorAll('.fai-BebopAttachment__dismissButton,.fx-Attachment__dismissButton,button[aria-label*="削除"],button[aria-label*="取り除"],button[aria-label*="外す"],button[aria-label*="remove" i],button[aria-label*="dismiss" i],button[aria-label*="delete" i]')).filter(visible);}catch(x){}for(const b of found){if(seenButtons.has(b))continue;seenButtons.add(b);buttons.push(b);}}
  buttons.forEach(b=>b.click());
  return JSON.stringify({clicked:buttons.length,items:items.length});
})()
'@
    # 削除ボタンは押し直しても残りが減るだけで、結果は直後のスナップショットで確かめる。
    # 応答タイムアウトでパケットごと落とさない。
    try {
        $null=Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression ((Expand-KoseiPageJs -Template $tpl).Replace('__LIST_SELS__',$listJson).Replace('__ITEM_SELS__',$itemJson)) -TimeoutSeconds 20
    } catch {
        if (-not (Test-KoseiCdpResponseTimeout -ErrorRecord $_)) { throw }
        Write-KoseiLog ('残留添付の削除クリックが応答タイムアウト。削除後の状態で確かめます: ' + $_.Exception.Message) 'WARN'
    }
    $names=@($snap.items|ForEach-Object{$_.name}) -join ','
    Write-KoseiLog "残留添付を削除 count=$($snap.count) names=$names reason=$Reason" 'WARN'
    Start-Sleep -Seconds 1
    $after=Get-KoseiAttachmentSnapshot -WsUrl $WsUrl -Settings $Settings
    if ([int]$after.count -gt 0) { Write-KoseiLog "残留添付が削除後も残っています count=$($after.count)" 'WARN' }
    return $after
}

function Invoke-KoseiCopilotAttachFiles {
    # DOM.setFileInputFiles（同一セッション=規約3）→ チップ出現 → 完了文言待機
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string[]]$Files,
        [scriptblock]$ShouldCancel = $null,
        [ValidateRange(1,2)][int]$AttachAttempt = 1
    )
    foreach ($f in $Files) {
        if (!(Test-Path -LiteralPath $f -PathType Leaf)) { throw "添付対象ファイルが見つかりません: $f" }
    }
    # CDPターゲットの選択やリダイレクトが誤っていても、機密ファイルを別Originへ渡さない。
    # file inputの探索・残留添付の操作より前に、設定したHTTPS Originとの完全一致を確認する。
    $trustedOrigin = Assert-KoseiTrustedCopilotOrigin -WsUrl $WsUrl -Settings $Settings
    Write-KoseiLog ("添付先Origin確認: " + $trustedOrigin) 'INFO'
    $expected = @($Files | ForEach-Object { [System.IO.Path]::GetFileName($_) })
    $duplicateNames = @($expected | Group-Object | Where-Object { $_.Count -gt 1 } | ForEach-Object { [string]$_.Name })
    if ($duplicateNames.Count) {
        throw ('同名の添付ファイルは識別できません。ファイル名を一意にしてください: ' + ($duplicateNames -join ', '))
    }
    # 自動校正中は Edge を前面へ奪わない。visibilityState は環境差で
    # hidden になることがあるため、事前拒否せず警告だけ記録して添付を試す。
    # 実際の CDP/DOM 操作結果を packet 単位のエラーとして扱い、他 worker を止めない。
    $initialVisibility = ''
    try {
        $visibility = [string](Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression '(() => document.visibilityState)()' -TimeoutSeconds 10)
        $initialVisibility = $visibility
        if ($visibility -ne 'visible') {
            Write-KoseiLog 'Copilot画面が非表示ですが、添付を試行します（自動前面化はしません）。' 'WARN'
        }
    } catch {
        # visibility の診断自体が失敗しても、添付の実処理を試行する。
    }
    $null = Clear-KoseiResidualAttachments -WsUrl $WsUrl -Settings $Settings -ExpectedNames $expected -Reason 'packet-start'
    $uploadBaselineMs = $null
    $uploadBaselineAvailable = $false
    try {
        $baselineText = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression '(() => performance.now())()' -TimeoutSeconds 15
        if ($null -ne $baselineText -and [string]$baselineText -match '^-?\d+(?:\.\d+)?$') {
            $uploadBaselineMs = [double]$baselineText
            $uploadBaselineAvailable = $true
        }
    } catch { Write-KoseiLog ("添付resource baseline取得に失敗（進展判定は保守的に扱います）: " + $_.Exception.Message) 'WARN' }

    $totalBytes = 0
    foreach ($f in $Files) { try { $totalBytes += [int64](Get-Item -LiteralPath $f).Length } catch {} }
    $totalMb = [Math]::Ceiling($totalBytes / 1MB)
    $perMb = 20
    try { if ([int]$Settings.attach_wait_seconds_per_mb -gt 0) { $perMb = [int]$Settings.attach_wait_seconds_per_mb } } catch {}
    $waitSec = [int]$Settings.attach_wait_seconds + ($totalMb * $perMb)
    $appearanceWaitSec = [Math]::Max(15, [int]$Settings.attach_wait_seconds)

    $sequence = Invoke-KoseiAttachmentSequence -Files $Files -SetFile {
        param($file)
        Invoke-KoseiSetFileInputFile -WsUrl $WsUrl -Settings $Settings -File ([string]$file)
    } -WaitForChip {
        param($file)
        Wait-KoseiAttachmentChip -WsUrl $WsUrl -Settings $Settings -Expected ([string]([System.IO.Path]::GetFileName($file))) -TimeoutSeconds $appearanceWaitSec -ShouldCancel $ShouldCancel
    } -ShouldCancel $ShouldCancel -OnCancel {
        try { $null = Invoke-KoseiClickStop -WsUrl $WsUrl } catch {}
    }
    if ($sequence.cancelled -eq $true) {
        return [pscustomobject]@{ ok=$false; completedBy='cancelled'; elapsedMs=0 }
    }

    # チップ出現→完了文言（フォールバックなし。失敗時は例外停止）
    $doneRe = [regex]::new([string](Get-KoseiSelector -Settings $Settings -Name 'upload_done_pattern'), 'IgnoreCase')
    $failRe = [regex]::new([string](Get-KoseiSelector -Settings $Settings -Name 'upload_fail_pattern'), 'IgnoreCase')
    # 添付の待ち時間は中身の大きさで決める。60秒固定だと、25ページのパケット（0.3MB程度）と
    # 100ページのパケット（1MB超）を同じ物差しで測ることになり、
    # 「大きくて時間がかかっている」のか「検出できていない」のか区別できない。
    # 実測で幅100が60秒で失敗したが、それが限界なのか単に遅いのかを分けられなかった。
    $totalBytes = 0
    foreach ($f in $Files) { try { $totalBytes += [int64](Get-Item -LiteralPath $f).Length } catch {} }
    $totalMb = [Math]::Ceiling($totalBytes / 1MB)
    $perMb = 20
    try { if ([int]$Settings.attach_wait_seconds_per_mb -gt 0) { $perMb = [int]$Settings.attach_wait_seconds_per_mb } } catch {}
    $waitSec = [int]$Settings.attach_wait_seconds + ($totalMb * $perMb)
    $deadline = (Get-Date).AddSeconds([Math]::Max(15, $waitSec))
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $stableCounts=@{}; $lastLogSecond=-10; $zeroHtmlLogged=$false; $lastSnap=$null; $lastMatches=@()
    $initialSnap=Get-KoseiAttachmentSnapshot -WsUrl $WsUrl -Settings $Settings -ExpectedNames $expected
    Write-KoseiLog ("添付完了待機開始 files="+($expected-join ',')+" totalMB=$totalMb waitSec=$waitSec usedItemSelector='"+[string]$initialSnap.usedItemSelector+"'") 'INFO'
    while ((Get-Date) -lt $deadline) {
        if ($ShouldCancel -and (& $ShouldCancel)) { $null=Invoke-KoseiClickStop -WsUrl $WsUrl; return [pscustomobject]@{ok=$false;completedBy='cancelled';elapsedMs=[int]$sw.ElapsedMilliseconds} }
        Start-Sleep -Milliseconds 500
        $snap = Get-KoseiAttachmentSnapshot -WsUrl $WsUrl -Settings $Settings -ExpectedNames $expected
        $lastSnap=$snap
        $items = @($snap.items)
        $mine = @()
        foreach ($itemIndex in 0..([Math]::Max(0, $items.Count - 1))) {
            if ($items.Count -eq 0) { break }
            $item = $items[$itemIndex]
            $actualNames = @([string]$item.name)
            try { $actualNames += @($item.names | ForEach-Object { [string]$_ }) } catch {}
            if (@($actualNames | Where-Object {
                $candidate = $_
                @($expected | Where-Object { Test-KoseiAttachmentNameMatch -Actual $candidate -Expected $_ }).Count -gt 0
            }).Count -gt 0) { $mine += $item }
        }
        $lastMatches=$mine
        $failed = @($mine | Where-Object { $_.live -and $failRe.IsMatch([string]$_.live) })
        if ($failed.Count -gt 0) {
            throw ("添付アップロード失敗: " + (($failed | ForEach-Object { $_.name + ' => ' + $_.live }) -join ' | '))
        }
        $alertFailure = Get-KoseiAttachmentAlertFailure -Alerts @($snap.alerts) -ExpectedNames $expected -FailPattern $failRe
        if (-not [string]::IsNullOrWhiteSpace($alertFailure)) {
            throw ("添付アップロード失敗（画面の通知）: " + $alertFailure)
        }
        $doneNames=@(); $doneBy='live-pattern'; $usedItemIndexes=New-Object System.Collections.Generic.HashSet[int]
        for ($expectedIndex = 0; $expectedIndex -lt $expected.Count; $expectedIndex++) {
            $n = [string]$expected[$expectedIndex]
            $candidateIndex = -1
            for ($itemIndex = 0; $itemIndex -lt $items.Count; $itemIndex++) {
                if ($usedItemIndexes.Contains($itemIndex)) { continue }
                $xNames = @([string]$items[$itemIndex].name)
                try { $xNames += @($items[$itemIndex].names | ForEach-Object { [string]$_ }) } catch {}
                if (@($xNames | Where-Object { Test-KoseiAttachmentNameMatch -Actual $_ -Expected $n }).Count -gt 0) {
                    $candidateIndex = $itemIndex
                    break
                }
            }
            if ($candidateIndex -lt 0) { continue }
            $null = $usedItemIndexes.Add($candidateIndex)
            $x = $items[$candidateIndex]
            if (!$x.busy -and $x.live -and $doneRe.IsMatch([string]$x.live)) {
                $doneNames += $n; $stableCounts[$n]=0; $doneBy='live-pattern'
            } elseif (-not $x.busy -and -not ($x.live -and $failRe.IsMatch([string]$x.live)) -and
                -not ($x.live -and [regex]::IsMatch([string]$x.live, 'upload|アップロード|processing|処理中|pending|準備中|loading|読み込み|添付中|進行中', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase))) {
                $stableCounts[$n]=1+[int]$stableCounts[$n]
                if ([int]$stableCounts[$n] -ge 2) { $doneNames+=$n; $doneBy='stable-chip' }
            } else { $stableCounts[$n]=0 }
        }
        $allDone = ($usedItemIndexes.Count -eq $expected.Count) -and ($doneNames.Count -eq $expected.Count)
        # 期待ファイルが一対一で割り当てられ、安定確認を終えた時点で直ちに成功を返す。
        # 成功済みなのにdeadlineまで待ち続けると、添付は完了していてもタイムアウト扱いになる。
        if ($allDone) {
            # 設定 attach_settle_ms（既定0＝待たない）: 完了判定後の追加安定待ち。上限10秒。
            $settleMs = 0
            try { $settleMs = [int]$Settings.attach_settle_ms } catch {}
            if ($settleMs -gt 0) { Start-Sleep -Milliseconds ([Math]::Min(10000, $settleMs)) }
            return [pscustomobject]@{
                ok = $true
                completedBy = $doneBy
                elapsedMs = [int]$sw.ElapsedMilliseconds
            }
        }
        $sec=[int][Math]::Floor($sw.Elapsed.TotalSeconds)
        if($sec -eq 0 -or $sec-$lastLogSecond -ge 10){$lastLogSecond=$sec;$names=@($snap.items|ForEach-Object{$_.name})-join '|';$lives=@($snap.items|ForEach-Object{$_.live})-join '|';Write-KoseiLog "添付待機中 elapsedSec=$sec count=$($snap.count) names=$names lives=$lives usedItemSelector='$($snap.usedItemSelector)' laxUsed=$([bool]$snap.laxUsed)" 'INFO'}
        if(-not $zeroHtmlLogged -and $sec -ge 10 -and [int]$snap.count -eq 0){$evidence=Get-KoseiAttachmentSnapshot -WsUrl $WsUrl -Settings $Settings -ExpectedNames $expected -IncludeHtml;Write-KoseiLog ("添付チップ未検出10秒 listHtml="+[string]$evidence.listHtml) 'WARN';$zeroHtmlLogged=$true}
    }
    $htmlSnap = Get-KoseiAttachmentSnapshot -WsUrl $WsUrl -Settings $Settings -ExpectedNames $expected -IncludeHtml
    $names=@($htmlSnap.items|ForEach-Object{$_.name})-join '|';$lives=@($htmlSnap.items|ForEach-Object{$_.live})-join '|'
    Write-KoseiLog ("添付完了待機タイムアウト usedItemSelector='"+[string]$htmlSnap.usedItemSelector+"' names=$names lives=$lives matched=$(@($lastMatches).Count) listHtml=" + [string]$htmlSnap.listHtml) 'ERROR'
    # ⚠️ **失敗の切り分けはここでしかできない。** 実測 2026-08-07: 添付が80秒まったく進まない
    #    （成功時は平均12秒・最大17秒なので、遅いのではなく**進んでいない**）事象が午後から
    #    増えた（15時4% → 17時22%）。だが、そもそもアップロード要求が飛んでいるのかどうかが
    #    ログから分からず、原因を絞り込めなかった。
    #      要求が無い       → 画面側（要求を出せていない／出す前に止まっている）
    #      要求はあるが未完 → 通信かサーバー側
    #    次に起きたときに分かるよう、要求の有無と窓の状態を必ず残す。
    $timeoutVisibility = ''
    $timeoutUploadCount = 0
    $timeoutChipCount = [int]$htmlSnap.count
    $baselineLiteral = 'Number.POSITIVE_INFINITY'
    if ($uploadBaselineAvailable) { $baselineLiteral = $uploadBaselineMs.ToString([System.Globalization.CultureInfo]::InvariantCulture) }
    $uploadTokens = @($expected | ForEach-Object { [string]$_ })
    $uploadTokensJson = ConvertTo-KoseiJsonStringArray -Values $uploadTokens
    $baselineAvailableLiteral = if ($uploadBaselineAvailable) { 'true' } else { 'false' }
    $timeoutProbeSucceeded = $false
    try {
        $probe = @'
(() => {
  const baseline=__UPLOAD_BASELINE__,tokens=__UPLOAD_TOKENS__;
  const tokenHit=u=>tokens.some(t=>t&&String(u||'').toLowerCase().includes(String(t).toLowerCase()));
  const up = performance.getEntriesByType('resource')
    .filter(r => Number(r.startTime) >= baseline - 50)
    .filter(r => !r.initiatorType || /fetch|xhr|xmlhttprequest|beacon|other/i.test(String(r.initiatorType)))
    .filter(r => /upload|attachment|file|blob|drive|graph/i.test(r.name) || tokenHit(r.name))
    .slice(-6)
    .map(r => ({ n: String(r.name).slice(0, 110), ms: Math.round(r.duration), size: r.transferSize || 0 }));
  return JSON.stringify({
    vis: document.visibilityState,
    baselineAvailable: __BASELINE_AVAILABLE__,
    pageAgeSec: Math.round(performance.now() / 1000),
    chips: document.querySelectorAll('[data-overflow-item="true"][aria-label],.fai-BebopAttachment').length,
    uploads: up,
  });
})()
'@
        $probe = $probe.Replace('__UPLOAD_BASELINE__', $baselineLiteral).Replace('__UPLOAD_TOKENS__', $uploadTokensJson).Replace('__BASELINE_AVAILABLE__', $baselineAvailableLiteral)
        $d = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $probe -TimeoutSeconds 15
        try {
            $probeState = [string]$d | ConvertFrom-Json
            $hasProbeFields = ($null -ne $probeState -and
                $null -ne $probeState.PSObject.Properties['vis'] -and
                $null -ne $probeState.PSObject.Properties['baselineAvailable'] -and
                $null -ne $probeState.PSObject.Properties['chips'] -and
                $null -ne $probeState.PSObject.Properties['uploads'])
            if ($hasProbeFields) {
                $timeoutVisibility = [string]$probeState.vis
                $timeoutUploadCount = @($probeState.uploads | Where-Object { $null -ne $_ }).Count
                $timeoutChipCount = [int]$probeState.chips
                if ($probeState.baselineAvailable -eq $false) { $uploadBaselineAvailable = $false }
                $timeoutProbeSucceeded = $true
            }
        } catch { Write-KoseiLog ("添付タイムアウトprobeのJSON解析に失敗: " + $_.Exception.Message) 'WARN' }
        Write-KoseiLog ("添付タイムアウトの内訳 " + [string]$d) 'ERROR'
    } catch { Write-KoseiLog ("添付タイムアウトの内訳を取れませんでした: " + $_.Exception.Message) 'WARN' }
    try { $null=Clear-KoseiResidualAttachments -WsUrl $WsUrl -Settings $Settings -ExpectedNames $expected -Reason 'packet-timeout' } catch { Write-KoseiLog ("タイムアウト後の残留添付削除に失敗: "+$_.Exception.Message) 'WARN' }
    if ($AttachAttempt -lt 2) {
        Write-KoseiLog "添付完了判定がタイムアウトしたため、残留添付を消して同じファイルを1回だけ再添付します。" 'WARN'
        return Invoke-KoseiCopilotAttachFiles -WsUrl $WsUrl -Settings $Settings -Files $Files -ShouldCancel $ShouldCancel -AttachAttempt ($AttachAttempt + 1)
    }
    # この窓は次に使うときページごと入れ直す。チャットを変えるだけでは同じJSが担当する。
    if ($null -eq $script:KoseiAttachStalledWs) { $script:KoseiAttachStalledWs = @{} }
    $script:KoseiAttachStalledWs[$WsUrl] = $true
    $noAttachProgress = ($uploadBaselineAvailable -and $timeoutProbeSucceeded -and @($lastMatches).Count -eq 0 -and $timeoutChipCount -le 0 -and $timeoutUploadCount -le 0)
    if (($initialVisibility -eq 'hidden' -or $timeoutVisibility -eq 'hidden') -and $noAttachProgress) {
        $message = "Copilot画面が非表示のまま添付の進展（チップ/アップロード）を確認できませんでした。画面を表示して同じパケットを再試行してください。"
        throw (New-KoseiFailureException -Message $message -Kind 'needs_user_visibility')
    }
    throw ("添付完了を {0} 秒以内に確認できませんでした。" -f $waitSec)
}

# ---------------------------------------------------------------------
# 依頼文入力（Input.insertText 単一経路）
# ---------------------------------------------------------------------
function Invoke-KoseiFocusChatInput {
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings)
    $tpl = @'
(() => {
  const sels = __INPUT_SELS__;
/*__KOSEI_DOM__*/
  const hit = kFindInput(sels);
  if (hit) {
    hit.el.focus();
    const tag = String(hit.el.tagName || '').toUpperCase();
    return JSON.stringify({ ok: true, sel: hit.s, kind: (tag === 'TEXTAREA' || tag === 'INPUT') ? 'textarea' : 'contenteditable', editable: kEditable(hit.el) });
  }
  return JSON.stringify({ ok: false });
})()
'@
    $js = (Expand-KoseiPageJs -Template $tpl).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings))
    # フォーカスは何度当てても同じなので、読み取りと同じく応答タイムアウト時に1回やり直してよい。
    $raw = Invoke-KoseiCdpReadEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 15 -Label 'focus-input'
    $r = $raw | ConvertFrom-Json
    if (-not $r.ok) { throw 'チャット入力欄へフォーカスできませんでした。' }
    return $r
}

# 入力欄の文字数比較用の正規化。ゼロ幅文字と改行（Lexical は段落を "\n\n" で返す等、表現が揺れる）を数えない。
# ページ内の Get-KoseiChatInputTextLength と同じ規則。
function Get-KoseiNormalizedPromptLength {
    param([AllowNull()][string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return 0 }
    return ([regex]::Replace([string]$Text, '[\u200B-\u200D\u2060\uFEFF\r\n]', '')).Length
}

function Get-KoseiChatInputTextLength {
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings)
    $tpl = @'
(() => {
  const sels = __INPUT_SELS__;
/*__KOSEI_DOM__*/
  const hit = kFindInput(sels);
  if (!hit) return JSON.stringify({ len: -1 });
  const el = hit.el, tag = String(el.tagName || '').toUpperCase();
  const raw = String((tag === 'TEXTAREA' || tag === 'INPUT') ? (el.value || '') : (el.innerText || el.textContent || el.value || ''));
  const norm = raw.replace(/[\u200B-\u200D\u2060\uFEFF\r\n]/g, '');
  return JSON.stringify({ len: norm.length, rawLen: raw.length });
})()
'@
    $js = (Expand-KoseiPageJs -Template $tpl).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings))
    $raw = Invoke-KoseiCdpReadEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 15 -Label 'input-length'
    return ([int](($raw | ConvertFrom-Json).len))
}
function Invoke-KoseiKeyEvent {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)][string]$Type,
        [Parameter(Mandatory=$true)][string]$Key,
        [Parameter(Mandatory=$true)][string]$Code,
        [Parameter(Mandatory=$true)][int]$KeyCode,
        [int]$Modifiers = 0
    )
    $null = Invoke-KoseiCdpMethod -WebSocketUrl $WsUrl -Method 'Input.dispatchKeyEvent' -Params @{
        type = $Type; key = $Key; code = $Code
        windowsVirtualKeyCode = $KeyCode; nativeVirtualKeyCode = $KeyCode
        modifiers = $Modifiers
    } -TimeoutSeconds 15
}

function Clear-KoseiChatInput {
    # Ctrl+A → Backspace で入力欄を空にする（クリップボード不使用）
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings)
    $len = Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings
    if ($len -le 0) { return }
    $null = Invoke-KoseiFocusChatInput -WsUrl $WsUrl -Settings $Settings
    Invoke-KoseiKeyEvent -WsUrl $WsUrl -Type 'rawKeyDown' -Key 'a' -Code 'KeyA' -KeyCode 65 -Modifiers 2
    Invoke-KoseiKeyEvent -WsUrl $WsUrl -Type 'keyUp' -Key 'a' -Code 'KeyA' -KeyCode 65 -Modifiers 2
    Start-Sleep -Milliseconds 120
    Invoke-KoseiKeyEvent -WsUrl $WsUrl -Type 'rawKeyDown' -Key 'Backspace' -Code 'Backspace' -KeyCode 8
    Invoke-KoseiKeyEvent -WsUrl $WsUrl -Type 'keyUp' -Key 'Backspace' -Code 'Backspace' -KeyCode 8
    Start-Sleep -Milliseconds 200
    Write-KoseiLog ("入力欄クリア beforeLen=" + $len + " afterLen=" + (Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings)) 'INFO'
}

# textarea 型の入力欄（Lexical でない UI へのフォールバック）へ依頼文を一度に設定する。
# React 等の制御コンポーネントは value 代入だけでは状態が変わらないので、ネイティブの setter を呼んで input イベントを出す。
# ⚠️ 1回だけ実行する（やり直すと二重入力になり得る）。送信先はページ内でも確認する。
function Set-KoseiTextareaPrompt {
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings, [Parameter(Mandatory=$true)][string]$Prompt)
    $tpl = @'
(() => {
  const allowedOrigins = __ALLOWED_ORIGINS__;
  if (allowedOrigins.indexOf(String(location.origin || '')) < 0) throw new Error('Copilot input origin changed');
  const sels = __INPUT_SELS__, text = __TEXT__;
/*__KOSEI_DOM__*/
  const hit = kFindInput(sels);
  if (!hit) return JSON.stringify({ ok: false, reason: 'input-not-found' });
  const el = hit.el, tag = String(el.tagName || '').toUpperCase();
  if (tag !== 'TEXTAREA' && tag !== 'INPUT') return JSON.stringify({ ok: false, reason: 'not-textarea' });
  const win = el.ownerDocument.defaultView;
  const proto = tag === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  el.focus();
  if (desc && typeof desc.set === 'function') desc.set.call(el, text); else el.value = text;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return JSON.stringify({ ok: true, len: String(el.value || '').length });
})()
'@
    $js = (Expand-KoseiPageJs -Template $tpl).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings)).Replace('__ALLOWED_ORIGINS__', (Get-KoseiTrustedCopilotOriginsJson -Settings $Settings)).Replace('__TEXT__', (ConvertTo-KoseiJsString $Prompt))
    $raw = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 30
    $r = $raw | ConvertFrom-Json
    if (-not $r.ok) { throw ('依頼文を入力欄（textarea）へ設定できませんでした: ' + [string]$r.reason) }
    return $r
}

function Invoke-KoseiInsertPrompt {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][string]$Prompt,
        [scriptblock]$ShouldCancel = $null
    )
    $maxChars = [int]$Settings.max_prompt_chars
    if ($Prompt.Length -gt $maxChars) {
        throw ("依頼文が上限 {0} 文字を超えています（{1} 文字）。パケットのページ数を減らしてください。" -f $maxChars, $Prompt.Length)
    }
    # 残留テキストがあれば消してから入力する
    Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
    Clear-KoseiChatInput -WsUrl $WsUrl -Settings $Settings
    $focus = Invoke-KoseiFocusChatInput -WsUrl $WsUrl -Settings $Settings
    # 文字数の比較はゼロ幅文字・改行の表現差を除いた長さで行う（Lexical の段落表現で誤失敗しないように）。
    $promptLen = Get-KoseiNormalizedPromptLength -Text $Prompt

    if ($null -ne $focus -and [string]$focus.kind -eq 'textarea') {
        # textarea 型の入力欄（フォールバック）。チャンク挿入ではなく、ネイティブ setter で1回だけ設定する。
        Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
        $null = Set-KoseiTextareaPrompt -WsUrl $WsUrl -Settings $Settings -Prompt $Prompt
    } else {
        # クリップボードは使わない（Input.insertText 単一経路）。
        # 添付後の再レンダリング等でフォーカスが失われチャンクが落ちることがある
        # ため、チャンクごとに「入力欄の文字数が増えたか」を検証し、必要なら
        # 再フォーカスしてリトライする。
        $chunkSize = 3000
        for ($i = 0; $i -lt $Prompt.Length; $i += $chunkSize) {
            Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
            $len = [Math]::Min($chunkSize, $Prompt.Length - $i)
            $chunk = $Prompt.Substring($i, $len)
            $expectedGrowth = [int][Math]::Floor((Get-KoseiNormalizedPromptLength -Text $chunk) * 0.9)
            $before = Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings
            if ($before -lt 0) { $before = 0 }
            $null = Invoke-KoseiFocusChatInput -WsUrl $WsUrl -Settings $Settings
            Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
            $null = Invoke-KoseiCdpMethod -WebSocketUrl $WsUrl -Method 'Input.insertText' -Params @{ text = $chunk } -TimeoutSeconds 30
            Start-Sleep -Milliseconds 300
            $after = Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings
            if (($after - $before) -lt $expectedGrowth) {
                throw ("依頼文の入力をチャンク位置 {0} で確認できませんでした（before {1} / after {2}）。重複防止のため同じチャンクは再挿入しません。" -f $i, $before, $after)
            }
        }
    }
    Start-Sleep -Milliseconds 300
    $inputLen = Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings
    if ($inputLen -lt [int]($promptLen * 0.9) -or $inputLen -gt [int]($promptLen * 1.1)) {
        throw ("依頼文の入力長が許容範囲外です（期待 {0} 文字 / 実際 {1} 文字）。重複または欠落の可能性があります。" -f $promptLen, $inputLen)
    }
    Write-KoseiLog ("依頼文入力完了 chars=" + $Prompt.Length + " normalized=" + $promptLen + " editorLen=" + $inputLen + " kind=" + $(if ($null -ne $focus) { [string]$focus.kind } else { '' })) 'INFO'
}

# ---------------------------------------------------------------------
# 送信（有効な送信ボタンのみクリック）
# ---------------------------------------------------------------------
function Invoke-KoseiClickSend {
    param([Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings, [scriptblock]$ShouldCancel = $null)
    Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
    # 探索順（2026-12 改訂）:
    #   1. 入力欄を含むコンポーザーの中だけで .fai-SendButton / data-testid*="send" / aria-label（Send・送信）を探す
    #   2. 見つからなければ従来のページ全体スコアリング（文言 送信/send）
    #   どちらも disabled・非表示・停止系のボタンは押さない。押せる送信ボタンが無ければ clicked=false を返し、
    #   sendSeen で「送信ボタン自体は存在した（disabled 等）」かを呼び出し側へ伝える。
    $js = @'
(() => {
  const allowedOrigins = __ALLOWED_ORIGINS__;
  if(allowedOrigins.indexOf(String(location.origin||'')) < 0) throw new Error('Copilot send origin changed');
  const inputSels = __INPUT_SELS__;
/*__KOSEI_DOM__*/
  const exclude = /stop|cancel|停止|キャンセル|regenerate|再生成|attach|添付|microphone|voice|ボイス|音声|マイク|new chat|新しいチャット|clear|クリア|close|閉じる|search|検索|library|ライブラリ|file|ファイル|mail|メール|contact|連絡先|meeting|会議|delete|削除|feedback|フィードバック/;
  const hit = kFindInput(inputSels);
  const composer = hit ? kComposer(hit.el) : null;
  const composerSels = ['.fai-SendButton', 'button[data-testid*="send" i]', 'button[aria-label="Send"]', 'button[aria-label="Send message to Copilot"]', 'button[aria-label="送信"]', 'button[aria-label*="送信"]', 'button[aria-label*="send" i]'];
  let composerSeen = 0;
  const composerCandidates = [];
  if (composer) {
    const seen = new Set();
    for (const sel of composerSels) {
      let found = [];
      try { found = Array.from(composer.querySelectorAll(sel)); } catch (x) {}
      for (const b of found) {
        if (seen.has(b)) continue; seen.add(b);
        if (!kIsRealButton(b, hit ? hit.el : null)) continue;
        const label = kLabelOf(b);
        if (kIsStopLabel(label) || exclude.test(label.toLowerCase())) continue;
        composerSeen++;
        const reasons = [];
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') reasons.push('disabled');
        if (!visible(b)) reasons.push('hidden');
        composerCandidates.push({ label: label.slice(0, 80), sel, reasons });
        if (reasons.length === 0) {
          b.click();
          return JSON.stringify({ clicked: true, label: label.slice(0, 80), via: 'composer:' + sel, candidates: composerCandidates.slice(0, 6) });
        }
      }
    }
  }
  const buttons = kAll('button, [role="button"]');
  const candidates = [];
  const clickable = [];
  for (const b of buttons) {
    // 入力欄（role=textbox「Copilot にメッセージを送信する」）やそれを包む要素は送信ボタンではない。
    if (!kIsRealButton(b, hit ? hit.el : null)) continue;
    const label = (b.getAttribute('aria-label') || b.title || b.textContent || '').trim();
    if (!label) continue;
    const lower = label.toLowerCase();
    let score = 0;
    if (/^(送信|send)$/i.test(label)) score += 1000;
    else if (/送信|send/i.test(lower)) score += 400;
    if (score <= 0) continue;
    const reasons = [];
    if (exclude.test(lower)) reasons.push('non-send-control');
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') reasons.push('disabled');
    if (!visible(b)) reasons.push('hidden');
    candidates.push({ label: label.slice(0, 80), score: score, reasons: reasons });
    if (reasons.length === 0) clickable.push({ el: b, label: label.slice(0, 80), score: score });
  }
  clickable.sort((a, c) => c.score - a.score);
  if (clickable.length > 0) {
    clickable[0].el.click();
    return JSON.stringify({ clicked: true, label: clickable[0].label, via: 'page', candidates: candidates.slice(0, 6) });
  }
  const sendSeen = composerSeen > 0 || candidates.some(c => c.reasons.indexOf('non-send-control') < 0);
  return JSON.stringify({ clicked: false, sendSeen, composer: !!composer, candidates: composerCandidates.concat(candidates).slice(0, 6) });
})()
'@
    $js = (Expand-KoseiPageJs -Template $js).Replace('__ALLOWED_ORIGINS__', (Get-KoseiTrustedCopilotOriginsJson -Settings $Settings)).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $Settings))
    try {
        $raw = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 20
    } catch {
        $sendError = $_
        if (-not (Test-KoseiCdpResponseTimeout -ErrorRecord $sendError)) { throw }
        # ⚠️ 送信クリックはやり直さない（遅れて実行されていたら二重送信になる）。
        #    代わりに入力欄を読み、空になっていれば送信済みとみなして回答待ちへ進む。
        #    依頼文が残っている・読めないなら、送れたかどうか分からないので元の例外のまま止める。
        $remaining = -1
        try { $remaining = Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings } catch {}
        if ($remaining -eq 0) {
            Write-KoseiLog ('送信クリックが応答タイムアウトしましたが、入力欄が空になっているため送信済みとして続行します: ' + $sendError.Exception.Message) 'WARN'
            return [pscustomobject]@{ clicked = $true; label = ''; candidates = @(); confirmedBy = 'input-cleared' }
        }
        Write-KoseiLog ("送信クリックが応答タイムアウト。送信できたか確かめられないため停止します inputLen=$remaining") 'ERROR'
        throw $sendError
    }
    $r = $raw | ConvertFrom-Json
    if ($null -eq $r -or $r.clicked -isnot [bool]) {
        throw '送信結果を確認できませんでした。重複送信を避けるため停止します。'
    }
    Write-KoseiLog ("送信クリック clicked=" + $r.clicked + " detail=" + ($raw.ToString().Substring(0, [Math]::Min(300, $raw.ToString().Length)))) 'INFO'
    if (-not $r.clicked) {
        $notReady = New-KoseiFailureException -Kind 'send_not_ready' -Message ('有効な送信ボタンが見つかりませんでした。candidates=' + ($r.candidates | ConvertTo-Json -Compress))
        # 送信ボタン自体が画面にあったか（disabled 等）。呼び出し側は「最後まで1つも無かった」ときだけ Enter 送信を試す。
        $notReady.Data['KoseiSendSeen'] = [bool]$r.sendSeen
        throw $notReady
    }
    return $r
}

# 送信ボタンが最後まで1つも見つからなかったときだけ使う、Enter キーでの送信（1回限り）。
# ⚠️ 二重送信を起こさないため、キーは1度しか送らない。CDP が時間切れでも送り直さず、
#    入力欄が空になった／停止ボタン（生成中表示）が出たことでだけ送信済みと確定する。
#    確定できなければ例外で止める（同じチャットへは再送しない）。
function Invoke-KoseiEnterSendOnce {
    param([Parameter(Mandatory=$true)][string]$WsUrl, [Parameter(Mandatory=$true)]$Settings,
        [scriptblock]$ShouldCancel = $null, [int]$ConfirmSeconds = 8)
    Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
    $before = Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings
    if ($before -le 0) { throw '入力欄が空のため Enter での送信は行いません。' }
    $null = Invoke-KoseiFocusChatInput -WsUrl $WsUrl -Settings $Settings
    Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
    Write-KoseiLog ("送信ボタンが見つからないため Enter キーで1回だけ送信を試みます inputLen=$before") 'WARN'
    try {
        $null = Invoke-KoseiCdpMethod -WebSocketUrl $WsUrl -Method 'Input.dispatchKeyEvent' -Params @{ type='keyDown'; key='Enter'; code='Enter'; windowsVirtualKeyCode=13; nativeVirtualKeyCode=13; text="`r"; unmodifiedText="`r" } -TimeoutSeconds 15
        $null = Invoke-KoseiCdpMethod -WebSocketUrl $WsUrl -Method 'Input.dispatchKeyEvent' -Params @{ type='keyUp'; key='Enter'; code='Enter'; windowsVirtualKeyCode=13; nativeVirtualKeyCode=13 } -TimeoutSeconds 15
    } catch {
        if (-not (Test-KoseiCdpResponseTimeout -ErrorRecord $_)) { throw }
        Write-KoseiLog ('Enter送信のキー入力が応答タイムアウト。送り直さず、送信できたかだけを確かめます: ' + $_.Exception.Message) 'WARN'
    }
    $deadline = (Get-Date).AddSeconds([Math]::Max(2, $ConfirmSeconds))
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $len = -1
        try { $len = Get-KoseiChatInputTextLength -WsUrl $WsUrl -Settings $Settings } catch {}
        if ($len -eq 0) {
            Write-KoseiLog 'Enter送信を確認しました（入力欄が空になった）' 'WARN'
            return [pscustomobject]@{ clicked = $true; label = 'Enter'; candidates = @(); confirmedBy = 'enter-input-cleared' }
        }
        $state = Get-KoseiCopilotGenerationState -WsUrl $WsUrl
        if ($null -ne $state -and $state.stop -eq $true) {
            Write-KoseiLog 'Enter送信を確認しました（停止ボタンが出た）' 'WARN'
            return [pscustomobject]@{ clicked = $true; label = 'Enter'; candidates = @(); confirmedBy = 'enter-stop-button' }
        }
    }
    throw (New-KoseiFailureException -Kind 'send_unconfirmed' -Message 'Enter キーでの送信を確認できませんでした。重複送信を避けるため、同じチャットへは再送せずに停止します。')
}

# 生成中かどうかと、その根拠。読めなかったときは $null（呼び出し側で安全側に倒す）。
#   stop      … 停止ボタン（Stop generating / 応答の生成を停止 など。部分一致・共有停止等は除外）
#   streaming … メッセージ領域内の aria-busy（.fai-CopilotMessage[aria-busy] など）/ data-state=streaming
#               ⚠️ [data-testid="loading-message"] は使わない。応答完了後も回答本文を包む常駐ラッパーとして
#                  可視のまま残るため、入れると永久に generating=true になる（実測 2026-12。no-json-idle 等が全滅）。
#               ⚠️ 裸の [aria-busy="true"] も使わない。コンポーザーの PlusMenuButtonLoading や添付スケルトン
#                  （attachment-list-loading）が aria-busy="true" を持つ。メッセージ領域の中で、ボタン・進捗表示・
#                  コンポーザー以外の要素に付いたものだけを数える。
#   hiddenReply … 中身のある markdown-reply[aria-hidden="true"]（診断用。完了後も aria-hidden のまま残る UI が
#                 あり得るため generating の根拠には使わない。使うと no-json-idle 等が永久に発火しなくなる）
#   blocking  … セキュリティ確認ダイアログ等（自動では突破しない）
function Get-KoseiCopilotGenerationState {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    $js = @'
(() => {
/*__KOSEI_DOM__*/
  const stopButtons = kStopButtons();
  const stop = stopButtons.length > 0;
  const msgScope = '.fai-CopilotMessage,[data-testid="copilot-message-div"],[data-testid="copilot-message-reply-div"],[data-content="ai-message"],[data-message-author-role="assistant"],[role="article"],[data-testid="MessageListContainer"],[data-testid="m365-chat-llm-web-ui-chat-message"],[role="log"],[role="feed"]';
  const notMsg = 'button,[role="button"],[role="progressbar"],[role="menu"],[role="dialog"],#m365-chat-input-shared-container,[data-testid*="PlusMenu"],[data-testid*="attach" i],[class*="Attachment"],[class*="ChatInput"],[class*="Skeleton"],form';
  const inMsg = e => { try { return !!e.closest(msgScope) && !e.closest(notMsg); } catch (x) { return false; } };
  const streaming = kAll('[data-state="streaming"],[data-status="streaming"],[class*="streaming" i],.fai-CopilotMessage[aria-busy="true"]').some(visible)
    || kAll('[aria-busy="true"]').some(e => visible(e) && inMsg(e));
  const hiddenReply = kAll('[data-testid="markdown-reply"][aria-hidden="true"]').some(e => visible(e) && String(e.textContent || '').trim().length > 0);
  const blocking = kBlockingDialog();
  return JSON.stringify({ generating: stop || streaming, stop, streaming, hiddenReply, stopLabel: stop ? kLabelOf(stopButtons[0]).slice(0, 60) : '', blocking: blocking ? blocking.kind : '', blockingLabel: blocking ? blocking.label : '' });
})()
'@
    try {
        $result = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression (Expand-KoseiPageJs -Template $js) -TimeoutSeconds 20
        if ($null -eq $result) { return $null }
        return ($result | ConvertFrom-Json)
    } catch {
        Write-KoseiLog ("生成状態の取得に失敗: " + $_.Exception.Message) 'WARN'
        return $null
    }
}

function Invoke-KoseiClickStop {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    $js = @'
(() => {
/*__KOSEI_DOM__*/
  // 生成中判定（Get-KoseiCopilotGenerationState）と同じ停止ボタン判定を使う。
  const buttons = kStopButtons();
  if (!buttons.length) return JSON.stringify({ clicked: false });
  const b = buttons[0];
  b.click();
  return JSON.stringify({ clicked: true, label: kLabelOf(b).slice(0, 80) });
})()
'@
    try {
        $raw = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression (Expand-KoseiPageJs -Template $js) -TimeoutSeconds 15
        return ($raw | ConvertFrom-Json)
    } catch { return $null }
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

# 回答本文を読むセレクタ（優先順）。selectorIndex は 1 始まりでこの順番（ログ互換のため既存の5つを先頭に固定）。
#   1-5 … 従来から実機で動いているもの
#   6-8 … 新しい M365 Copilot のメッセージ外枠（.fai-CopilotMessage / copilot-message-div / copilot-message-reply-div）
#   9    … 本文要素（.fai-CopilotMessage__content）
#   ⚠️ [data-testid="chatOutput"] は入れない。**ユーザー発話**（.fai-UserMessage__message の中）に付いている
#      （実測 2026-12）。入れると回答到着前に自分の依頼文（KOSEI_END や JSON 例を含む）を回答と誤認する。
#      念のため読み取り側でも、ユーザー発話の中の要素は候補から外す（$script:KoseiUserMessageScope）。
# 外枠に一致したときは、アクションバー（コピー・いいね等）の文字が混ざらないよう、中の本文要素
# （$script:KoseiAssistantBodySelectors の最後の中身付き要素）を優先して読む。
$script:KoseiAssistantMessageSelectors = @(
    '[data-testid="markdown-reply"]',
    '[data-content="ai-message"]',
    '[class*="ai-message" i]',
    '[role="article"][data-author="assistant"], [role="article"][aria-label*="Copilot" i]',
    '[data-message-author-role="assistant"]',
    '.fai-CopilotMessage',
    '[data-testid="copilot-message-div"]',
    '[data-testid="copilot-message-reply-div"]',
    '.fai-CopilotMessage__content'
)
$script:KoseiAssistantBodySelectors = @(
    '[data-testid="markdown-reply"]',
    '.fai-CopilotMessage__content'
)
# ユーザー発話の範囲（ここに含まれる要素は回答として読まない）。
$script:KoseiUserMessageScope = '[data-testid="chatQuestion"], .fai-UserMessage, [data-content="user-message"], [data-message-author-role="user"], [role="article"][data-author="user"]'

function Expand-KoseiAssistantReaderJs {
    param([Parameter(Mandatory=$true)][string]$Template)
    return (Expand-KoseiPageJs -Template $Template).
        Replace('__ASSISTANT_SELECTORS__', (ConvertTo-KoseiJsonStringArray -Values $script:KoseiAssistantMessageSelectors)).
        Replace('__ASSISTANT_BODY_SELECTORS__', (ConvertTo-KoseiJsonStringArray -Values $script:KoseiAssistantBodySelectors)).
        Replace('__USER_MESSAGE_SCOPE__', (ConvertTo-KoseiJsString $script:KoseiUserMessageScope))
}

# ⚠️ この関数が回答取得の唯一の実装。RuntimeReviewFixes.ps1 の Get-KoseiLatestResponseTextRuntime（実行時に
#    Alias で差し替わる側）はここへ委譲するだけにしてある。セレクタを直すときはここだけ直せばよい。
function Get-KoseiLatestResponseText {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    $js = @'
(() => {
  const selectors = __ASSISTANT_SELECTORS__;
  const bodySelectors = __ASSISTANT_BODY_SELECTORS__;
/*__KOSEI_DOM__*/
  // ⚠️ 回答は Markdown をレンダリングした後の DOM である。地の文で返された JSON は
  //    Markdown として解釈され、*1 … *1 のように対になった星印が強調記号として
  //    **消えてしまう**（引き継ぎ書 §8）。→ 依頼文の側で `\*2` のように**エスケープさせる**。
  //    ⚠️ **コードフェンスで囲ませる案は駄目だった（実測 2026-08-07）。** Copilot はコードブロックに
  //       行番号を差し込み、長いものを折りたたむ。読み取り側はコードブロックを優先しない。
  //
  // innerText はレイアウト結果を読むので、タブが非アクティブ・最小化中は空になることがある。textContent へ落とす。
  const readNode = node => {
    const rendered = (node.innerText || '').trim();
    const text = rendered || (node.textContent || '').trim();
    return { text, fallback: rendered ? '' : 'textContent' };
  };
  // セレクターごとに「最初に見つかったもの」を返すと、旧DOMに残った前回答が新しい回答より優先される。
  // 全セレクターを一度に検索してDOM順に並べ、後ろから最初の中身付き要素を採用する。
  const userScope = __USER_MESSAGE_SCOPE__;
  const inUserMessage = node => { try { return typeof node.closest === 'function' && !!node.closest(userScope); } catch (_) { return false; } };
  const allNodes = kAll(selectors.join(',')).filter(node => !inUserMessage(node));
  // 同じ回答の外側コンテナと内側要素が両方selectorへ一致する場合、内側の断片を
  // 「より新しい回答」と誤認しない。包含関係の最外側だけを候補（＝1回答）にする。
  const rootNodes = allNodes.filter(node =>
    !allNodes.some(other => other !== node && typeof other.contains === 'function' && other.contains(node))
  );
  const nodes = rootNodes.length ? rootNodes : allNodes;
  // ⚠️ **「最後の要素」を採ってはいけない。空の返信要素が後ろに付く**（実測 2026-08-08: markdown-reply が
  //    2個あり [0]=5100文字 / [1]=0文字）。**後ろから見て、中身のある最初の要素**を採る。
  let skippedEmpty = 0;
  for (let k = nodes.length - 1; k >= 0; k--) {
    const node = nodes[k];
    let bodies = [];
    try { if (typeof node.querySelectorAll === 'function') bodies = Array.from(node.querySelectorAll(bodySelectors.join(','))).filter(b => !inUserMessage(b)); } catch (_) {}
    let picked = null, innerSkipped = 0, bodySelector = '';
    for (let j = bodies.length - 1; j >= 0; j--) {
      const got = readNode(bodies[j]);
      if (got.text) { picked = got; bodySelector = bodySelectors.find(s => { try { return bodies[j].matches(s); } catch (_) { return false; } }) || ''; break; }
      innerSkipped++;
    }
    if (!picked) {
      // 本文要素を持つ外枠で、本文がまだ空（生成開始直後）なら、外枠の付随表示を回答として扱わない。
      if (bodies.length) { skippedEmpty++; continue; }
      const got = readNode(node);
      if (!got.text) { skippedEmpty++; continue; }
      picked = got; innerSkipped = 0;
    }
    skippedEmpty += innerSkipped;
    let selectorIndex = 0;
    for (let i = 0; i < selectors.length; i++) {
      try { if (node.matches(selectors[i])) { selectorIndex = i + 1; break; } } catch (_) {}
    }
    const domKey = node.getAttribute('data-message-id') || node.getAttribute('id') || node.getAttribute('data-testid') || '';
    return JSON.stringify({
      text: picked.text, selectorIndex, fallback: picked.fallback, skippedEmpty,
      candidateCount: nodes.length, rawCandidateCount: allNodes.length, assistantDomKey: domKey, bodySelector
    });
  }
  return JSON.stringify({ text: '', selectorIndex: 0, fallback: '', skippedEmpty, candidateCount: nodes.length, rawCandidateCount: allNodes.length, assistantDomKey: '', bodySelector: '' });
})()
'@
    $result = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression (Expand-KoseiAssistantReaderJs -Template $js) -TimeoutSeconds 20
    if ($null -eq $result) {
        return [pscustomobject]@{ text=''; selectorIndex=0; fallback=''; skippedEmpty=0; candidateCount=0; assistantDomKey='' }
    }
    try {
        return ($result | ConvertFrom-Json)
    } catch {
        if (Get-Command Write-KoseiLog -ErrorAction SilentlyContinue) { Write-KoseiLog ('最新応答snapshotのJSON解析に失敗しました: ' + $_.Exception.Message) 'WARN' }
        return [pscustomobject]@{ text=[string]$result; selectorIndex=0; fallback=''; skippedEmpty=0; candidateCount=0; assistantDomKey='' }
    }
}

function Get-KoseiAssistantTailHash {
    # latest_text を正規化し、末尾256文字の SHA-256 を小文字hexで返す（§7.3 / 計画書 G）。
    # CDP注入JSではなくPS側で計算する（Web Crypto の非同期を避け、決定性を単体テスト可能にする）。
    param([string]$Text)
    $s = [string]$Text
    if ([string]::IsNullOrEmpty($s)) { return '' }
    $s = $s -replace "`r`n", "`n" -replace "`r", "`n"
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $s.ToCharArray()) {
        $c = [int]$ch
        if (($c -lt 32 -and $c -ne 9 -and $c -ne 10) -or $c -eq 127) { continue }
        [void]$sb.Append($ch)
    }
    $clean = $sb.ToString()
    if ($clean.Length -gt 256) { $clean = $clean.Substring($clean.Length - 256) }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($clean)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
    $out = New-Object System.Text.StringBuilder
    foreach ($b in $hash) { [void]$out.Append($b.ToString('x2')) }
    return $out.ToString()
}

function Get-KoseiAssistantSnapshot {
    # §1.2 の全selectorについて {selector_index, element_count, latest_text, tail_hash, assistant_dom_key}
    # を返す（§7.3）。単一selectorだけを返す Get-KoseiLatestResponseText と異なり、空のstreaming要素や
    # selector重複を観測できる。tail_hash は PS 側で導出する。
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    $js = @'
(() => {
  const selectors = __ASSISTANT_SELECTORS__;
  const bodySelectors = __ASSISTANT_BODY_SELECTORS__;
/*__KOSEI_DOM__*/
  const userScope = __USER_MESSAGE_SCOPE__;
  const inUserMessage = node => { try { return typeof node.closest === 'function' && !!node.closest(userScope); } catch (_) { return false; } };
  const matches = [];
  let anyElement = false, anyText = false;
  for (let i = 0; i < selectors.length; i++) {
    const nodes = kAll(selectors[i]).filter(node => !inUserMessage(node));
    const count = nodes.length;
    let latest = '', domKey = '';
    if (count > 0) {
      anyElement = true;
      // ⚠️ **「最後の要素」を採ってはいけない。空の返信要素が後ろに付く。**
      //    Get-KoseiLatestResponseText と同じ理由（同関数の注記を参照）。
      //    ここが空を返すと responseLen=0 になり、回答が完成していても
      //    「生成停滞」として180秒待ってから捨てることになる。
      let last = nodes[count - 1];
      for (let k = count - 1; k >= 0; k--) {
        // 外枠（.fai-CopilotMessage 等）なら中の本文要素を優先して読む（Get-KoseiLatestResponseText と同じ）。
        let target = nodes[k];
        try { const inner = Array.from(nodes[k].querySelectorAll(bodySelectors.join(','))).filter(b => !inUserMessage(b)); for (let j = inner.length - 1; j >= 0; j--) { if (((inner[j].innerText || '').trim()) || ((inner[j].textContent || '').trim())) { target = inner[j]; break; } } } catch (_) {}
        const t = ((target.innerText || '').trim()) || ((target.textContent || '').trim());
        if (t) { last = nodes[k]; latest = t; break; }
      }
      // ⚠️ ここでコードブロックを優先してはいけない。Copilot は行番号を差し込んで
      //    折りたたむので、Get-KoseiLatestResponseText が読む本文とずれる。
      //    星印は依頼文の側でエスケープさせて守る（同関数の注記を参照）。
      if (latest) anyText = true;
      domKey = last.getAttribute('data-message-id') || last.getAttribute('id') || last.getAttribute('data-testid') || '';
    }
    matches.push({ selector_index: i + 1, element_count: count, latest_text: latest, assistant_dom_key: domKey });
  }
  const state = anyText ? 'ready' : (anyElement ? 'pending' : 'empty');
  return JSON.stringify({ state, matches });
})()
'@
    try {
        $t = Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression (Expand-KoseiAssistantReaderJs -Template $js) -TimeoutSeconds 20
        if ($null -eq $t) { return [pscustomobject]@{ state='cdp-error'; matches=@() } }
        $obj = $t | ConvertFrom-Json
        $mm = @()
        foreach ($m in @($obj.matches)) {
            $mm += [pscustomobject]@{
                selector_index    = [int]$m.selector_index
                element_count     = [int]$m.element_count
                latest_text       = [string]$m.latest_text
                tail_hash         = Get-KoseiAssistantTailHash -Text ([string]$m.latest_text)
                assistant_dom_key = [string]$m.assistant_dom_key
            }
        }
        return [pscustomobject]@{ state=[string]$obj.state; matches=$mm }
    } catch {
        Write-KoseiLog ("assistant snapshot取得に失敗（cdp-error）: " + $_.Exception.Message) 'WARN'
        return [pscustomobject]@{ state='cdp-error'; matches=@() }
    }
}

function Get-KoseiMainResponseRegion {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    $text = Get-KoseiMainText -WsUrl $WsUrl
    # 最後のユーザー依頼の末尾固定句以降に限定し、プロンプトecho内のKOSEI_ENDを除外する。
    $anchor = 'その後には何も出力しないでください。'
    $anchorPos = $text.LastIndexOf($anchor)
    if ($anchorPos -ge 0) { return $text.Substring($anchorPos + $anchor.Length).TrimStart() }
    return ''
}

function Test-KoseiCopilotGenerating {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    # 読めなかったときは安全側で生成中として扱う（従来どおり）。
    $state = Get-KoseiCopilotGenerationState -WsUrl $WsUrl
    if ($null -eq $state) { return $true }
    return [bool]$state.generating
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

function Wait-KoseiCopilotReviewResponse {
    param(
        [Parameter(Mandatory=$true)][string]$WsUrl,
        [Parameter(Mandatory=$true)]$Settings,
        [Parameter(Mandatory=$true)][int]$BaselineLength,
        [string]$Marker = '',
        [int]$TimeoutSeconds = 600,
        [scriptblock]$ShouldCancel = $null,
        [scriptblock]$OnProgress = $null,
        [int[]]$ExpectedPages = @(),
        [string]$ExpectedPacketId = '',
        # 復旧時にどのターゲットを引き直すか。空なら従来どおり「条件に合う最初のページ」。
        # 並列時は必ず渡すこと（他ワーカーの窓を掴まないため）。
        [string]$TargetId = '',
        # 送信**前**に読んだ最新の回答本文。これと同じ本文は「今回の回答ではない」として無視する。
        # ⚠️ 送信後に読むと、即時に返った拒否・高速応答そのものがベースラインになり、タイムアウトまで無視される。
        #    渡されない（$null）ときだけ従来どおりここで読む（互換用）。
        # ⚠️ 型を付けない。[string] にすると PowerShell が $null を '' に変えてしまい、
        #    「読めなかった（$null）」と「前の回答が無い（''）」を区別できなくなる。
        $BaselineAssistantText = $null
    )
    # turnごとの一意マーカーが渡された場合はそれを使い、前ターンのマーカーに誤ヒットしない（§7.3）。
    $marker = if ([string]::IsNullOrWhiteSpace($Marker)) { [string]$Settings.response_end_marker } else { [string]$Marker }
    $deadline = (Get-Date).AddSeconds([Math]::Max(30, $TimeoutSeconds))
    # 本文がまったく伸びない状態がこの秒数続いたら停滞とみなす（generating の申告に関わらず）。
    $stallSec = [int]$Settings.response_stall_seconds
    if ($stallSec -lt 30) { $stallSec = 180 }
    # 完成した回答JSONが一定時間まったく変化しなければ、UIが生成中を名乗っていても受理する。
    # 「詳細を収集しています…」の状態では停止ボタンが出たままで generating=false にならず、
    # json-stable の条件（生成停止を2回連続で確認）が永久に満たされないため。
    $stableAcceptSec = [int]$Settings.response_stable_accept_seconds
    if ($stableAcceptSec -lt 10) { $stableAcceptSec = 45 }
    $lastLen = -1
    $stableSince = Get-Date
    # 回答本体だけの停滞クロック（画面の付随表示に影響されない）
    $lastObservedResponse = $null
    $responseStableSince = Get-Date
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $lastProgressSec = -10
    $fetchErrors = 0
    $cdpReconnectAttempts = 0
    $fallbackLookbackChars = 30000
    $lastResponseSnapshot = ''
    $lastResponseSource = ''
    $snapshotMissingWarned = $false
    $notGeneratingPolls = 0
    $lastIncompleteAnswer = $null
    $lastIncompleteInfo = $null
    $lastIncompleteRaw = ''
    $lastIncompleteMeta = $null
    $lastIncompleteLogAt = (Get-Date).AddSeconds(-20)
    $lastIncompleteLogLength = -1
    $responseSeen=$false
    $lastObservedText=''
    $longestResponseSnapshot=''
    # ⚠️ PowerShell の変数名は大文字小文字を区別しない。下の $baselineAssistantText は引数と同じ変数なので、
    #    上書きする前に引数の値を別名で控える。
    $providedBaseline = $BaselineAssistantText
    $baselineAssistantText = ''
    $baselineSource = 'pre-send'
    if ($null -ne $providedBaseline) { $baselineAssistantText = [string]$providedBaseline }
    else {
        $baselineSource = 'post-send'
        try { $baselineAssistantText = [string](Get-KoseiLatestResponseText -WsUrl $WsUrl).text } catch {}
    }
    # 回答の読み取り間隔（設定 poll_interval_ms、250〜5000ms に丸める。既定 1000ms）。
    $pollMs = 1000
    try { if ([int]$Settings.poll_interval_ms -gt 0) { $pollMs = [int]$Settings.poll_interval_ms } } catch {}
    $pollMs = [Math]::Min(5000, [Math]::Max(250, $pollMs))
    $lastBlockCheckAt = (Get-Date).AddSeconds(-60)
    $blockingHits = 0
    Write-KoseiLog "回答待機開始 baselineLen=$BaselineLength baselineAssistantLen=$($baselineAssistantText.Length) baselineSource=$baselineSource pollMs=$pollMs timeoutSec=$TimeoutSeconds marker=$marker" 'INFO'
    while ((Get-Date) -lt $deadline) {
        if ($ShouldCancel -and (& $ShouldCancel)) {
            $null=Invoke-KoseiClickStop -WsUrl $WsUrl
            Write-KoseiLog "回答待機を中止 elapsedMs=$($sw.ElapsedMilliseconds)" 'INFO'
            return [pscustomobject]@{ok=$false;completedBy='cancelled';json=$null;elapsedMs=[int]$sw.ElapsedMilliseconds;tail=''}
        }
        Start-Sleep -Milliseconds $pollMs
        $text = ''
        $latestResponse = ''
        try {
            $latest = Get-KoseiLatestResponseText -WsUrl $WsUrl
            $latestResponse = [string]$latest.text
            if (-not [string]::IsNullOrWhiteSpace($baselineAssistantText) -and [string]::Equals($latestResponse, $baselineAssistantText, [StringComparison]::Ordinal)) { $latestResponse = '' }
            if (-not [string]::IsNullOrWhiteSpace($latestResponse)) {
                $responseSeen=$true
                $lastResponseSnapshot = $latestResponse
                if($latestResponse.Length -gt $longestResponseSnapshot.Length){$longestResponseSnapshot=$latestResponse}
                $lastResponseSource = 'latest-response:' + [string]$latest.selectorIndex
                $snapshotMissingWarned = $false
            } else {
                # 今turnの新規領域だけに限定する（Reuse turn で前turn=broadの回答を拾わないため, §7.4）。
                # BaselineLength は送信直前の main-text 長。これ以降が今回のプロンプトecho＋回答。
                # 固定anchorの Get-KoseiMainResponseRegion は multipass で前turnまで含むため使わない。
                $fullMain = Get-KoseiMainText -WsUrl $WsUrl
                if ($BaselineLength -gt 0 -and $fullMain.Length -gt $BaselineLength) {
                    $text = $fullMain.Substring($BaselineLength)
                } else {
                    $text = Get-KoseiMainResponseRegion -WsUrl $WsUrl
                }
            }
            $fetchErrors=0
            $cdpReconnectAttempts=0
        } catch {
            $fetchErrors++
            if ($OnProgress) { try { & $OnProgress ([pscustomobject]@{elapsedSec=[int]$sw.Elapsed.TotalSeconds;newTextLen=0;stableSec=0;fetchErrors=$fetchErrors;phase='cdp-error'}) } catch {} }
            # ⚠️ TargetId が分かっているときは **自分のターゲット**を引き直す。
            #    条件一致の先頭を取ると、並列時に他ワーカーの窓へ乗り移り、
            #    2つのジョブが同じチャットを読み書きして両方壊れる。
            if($fetchErrors -ge 10){
                Write-KoseiLog "回答取得CDPエラーが10回以上連続。Edgeと同一ターゲットへ再接続します。 targetId=$TargetId" 'WARN'
                try {
                    $null = Start-KoseiCopilotEdge -Settings $Settings
                    $page=$(if([string]::IsNullOrWhiteSpace($TargetId)){Get-KoseiCopilotPage -Settings $Settings}else{Get-KoseiCopilotPageById -Settings $Settings -TargetId $TargetId})
                    $WsUrl=[string]$page.webSocketDebuggerUrl
                    # /json discovery alone does not prove the WebSocket works.
                    # Exercise the same response reads before declaring recovery.
                    $null = Get-KoseiLatestResponseText -WsUrl $WsUrl
                    $null = Get-KoseiMainText -WsUrl $WsUrl
                    $fetchErrors=0
                    $cdpReconnectAttempts=0
                } catch {
                    $cdpReconnectAttempts++
                    $fetchErrors=0
                    Write-KoseiLog "CDP再接続に失敗 attempt=$cdpReconnectAttempts targetId=$TargetId error=$($_.Exception.Message)" 'WARN'
                    if ($cdpReconnectAttempts -ge 2) {
                        throw (New-KoseiFailureException -Message 'CDP接続を復旧できませんでした。入力と完了済みチェックポイントを保持し、アプリ再起動後に未完了パケットだけ再開します。' -Kind 'cdp_reconnect_required')
                    }
                }
            }
            continue
        }
        $newText = ''
        $source = 'latest-response:' + [string]$latest.selectorIndex
        if (-not [string]::IsNullOrWhiteSpace($latestResponse)) {
            $newText = $latestResponse
        } elseif (-not [string]::IsNullOrWhiteSpace($lastResponseSnapshot)) {
            $source = 'snapshot:' + $lastResponseSource
            $newText = $lastResponseSnapshot
            if (-not [string]::IsNullOrWhiteSpace($text)) {
                $newText = $lastResponseSnapshot + "`n" + $text
                $source += '+main-region'
            }
            if (-not $snapshotMissingWarned) {
                Write-KoseiLog "応答要素が消失。スナップショット(len=$($lastResponseSnapshot.Length))を使用" 'WARN'
                $snapshotMissingWarned = $true
            }
        } else {
            $source = 'main-diff'
            # textは最後のユーザー依頼以降に限定済み。プロンプトecho内マーカーを完了判定に使わない。
            $fullMarkerIdx = $text.LastIndexOf($marker)
            if ($fullMarkerIdx -ge 0) {
                $start = [Math]::Max(0, $fullMarkerIdx - $fallbackLookbackChars)
                $newText = $text.Substring($start, $fullMarkerIdx + $marker.Length - $start)
            } elseif ($text.Length -gt 0) {
                # マーカー出現前も固定オフセットは使わず、末尾側の十分な範囲を抽出候補にする。
                $start = [Math]::Max(0, $text.Length - $fallbackLookbackChars)
                $newText = $text.Substring($start)
            }
        }
        # 同じ文字数で拒否文へ置換された場合も変化として扱う。再伸長時はstable判定が必ずリセットされる。
        if ($newText -ne $lastObservedText) { $lastObservedText=$newText;$lastLen = $newText.Length; $stableSince = Get-Date }
        $stableSec = ((Get-Date) - $stableSince).TotalSeconds
        # 回答要素そのものの停滞時間を別に測る。$newText は応答要素が取れないときに
        # スナップショット＋main-region や main-diff へ切り替わるため、画面の付随表示が
        # 動くだけで $stableSec が戻ることがある。どちらかのクロックが止まれば停滞とみなす。
        # 応答要素が取れない周回ではこのクロックを進めない（代替経路で本文が伸びている
        # 最中に打ち切らないため）。
        if ([string]::IsNullOrWhiteSpace($latestResponse)) {
            $lastObservedResponse=$null; $responseStableSince = Get-Date
        } elseif ($latestResponse -ne $lastObservedResponse) {
            $lastObservedResponse=$latestResponse; $responseStableSince = Get-Date
        }
        $responseStableSec = ((Get-Date) - $responseStableSince).TotalSeconds
        $elapsedSec=[int][Math]::Floor($sw.Elapsed.TotalSeconds)
        # 完了検知は部分一致ではなく「独立した最終非空行の marker」で行う（§7.3 / fix F）。
        # 成功分類（valid JSON + complete）は後段の Get-KoseiReviewAnswerJson / Get-KoseiReviewCompleteness
        # が担い、marker検知済みで JSON が厳密でない場合は従来どおり incomplete-json へ脱出する。
        $markerFound = Test-KoseiTurnMarkerBoundary -Text $newText -Marker $marker
        $markerIdx = if ($markerFound) { 0 } else { -1 }
        $jsonCandidates = -1
        if ($markerFound) { $jsonCandidates = @(Get-KoseiJsonObjectCandidates -Text $newText).Count }
        if($elapsedSec-$lastProgressSec -ge 10){$lastProgressSec=$elapsedSec;Write-KoseiLog "回答待機中 elapsedSec=$elapsedSec newTextLen=$($newText.Length) stableSec=$([Math]::Round($stableSec,1)) responseStableSec=$([Math]::Round($responseStableSec,1)) responseSeen=$($responseSeen.ToString().ToLower()) markerFound=$($markerFound.ToString().ToLower()) jsonCandidates=$jsonCandidates source=$source fetchErrors=$fetchErrors" 'INFO';if($OnProgress){try{& $OnProgress ([pscustomobject]@{elapsedSec=$elapsedSec;newTextLen=$newText.Length;stableSec=$stableSec;fetchErrors=$fetchErrors})}catch{}}}

        $generating=$true
        # 生成状態は本文が5秒止まってから読む。応答がまだ見えない間も、セキュリティ確認ダイアログで
        # 止まっていないかを10秒に1回だけ確かめる（自動では突破せず、利用者へ案内して止める）。
        if($stableSec -ge 5 -and ($responseSeen -or ((Get-Date)-$lastBlockCheckAt).TotalSeconds -ge 10)){
            $lastBlockCheckAt=Get-Date
            $genState=Get-KoseiCopilotGenerationState -WsUrl $WsUrl
            if($genState -and -not [string]::IsNullOrWhiteSpace([string]$genState.blocking)){$blockingHits++}else{$blockingHits=0}
            if($blockingHits -ge 2){
                Write-KoseiLog ("回答待機中に操作できない画面を検出 completedBy=" + [string]$genState.blocking + " label=" + [string]$genState.blockingLabel + " elapsedMs=$($sw.ElapsedMilliseconds)") 'ERROR'
                throw (New-KoseiFailureException -Kind ([string]$genState.blocking) -Message (Get-KoseiBlockingStateMessage -Kind ([string]$genState.blocking)))
            }
            if($responseSeen){$generating=$(if($null -eq $genState){$true}else{[bool]$genState.generating})}
        }
        $refusalKind=''
        if($responseSeen -and $stableSec -ge 5 -and -not $generating -and -not $markerFound){$refusalKind=Get-KoseiCopilotRefusalKind -Text $newText}
        if($responseSeen -and $stableSec -ge 5 -and -not $generating -and -not $markerFound -and (Test-KoseiCopilotRefusalText -Text $newText)){
            Write-KoseiLog "Copilot拒否応答を検出 completedBy=copilot-refusal kind=$refusalKind stableSec=$([Math]::Round($stableSec,1)) len=$($newText.Length)" 'WARN'
            return [pscustomobject]@{ok=$false;completedBy='copilot-refusal';refusalKind=$refusalKind;json=$null;rawJson=$newText;salvageText=$longestResponseSnapshot;elapsedMs=[int]$sw.ElapsedMilliseconds;tail=($newText.Substring(0,[Math]::Min(200,$newText.Length)))}
        }
        # 「詳細を収集しています…」等の状態では停止ボタンが出たままになり generating=true が続く。
        # そのため下の no-json-idle（generating=false が条件）は永久に発火せず、
        # 本文が1文字も伸びないままタイムアウト(既定600秒)まで待ち続けてしまう（実測: 496文字で351秒停止）。
        # generating を名乗っていても一定時間まったく伸びなければ停滞とみなし、
        # 停止させて上位のリトライ（新規チャット再試行／分割再試行）へ回す。
        # 応答要素を一度も観測できていない間（$responseSeen=false）は、従来この節を丸ごと
        # 素通りしていた。実測: 受信46文字のまま300秒以上まったく動かないのに停滞検知が
        # 一度も発火せず、既定600秒のタイムアウトまで無言で待ち続けた。
        # ただし応答要素が出る前は長いthinkingの可能性があるので、閾値を倍にして誤打ち切りを避ける。
        $stalledSec = if($responseSeen){[Math]::Max($stableSec,$responseStableSec)}else{$stableSec}
        $stallLimit = if($responseSeen){$stallSec}else{$stallSec*2}
        if($stalledSec -ge $stallLimit){
            # 打ち切る前に、すでに完成した回答が来ていないか確認する。
            # 停滞の正体が「回答は出たがUIが生成中のまま」の場合、捨てると取り直しになる。
            $stallMeta=$null;$stallAnswer=Get-KoseiReviewAnswerJson -Text $newText -Metadata ([ref]$stallMeta) -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages
            if($stallAnswer){
                $stallInfo=Get-KoseiReviewCompleteness -Json $stallAnswer -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -Fixes @($stallMeta.fixes)
                if($stallInfo.transport_complete){
                    $null=Invoke-KoseiClickStop -WsUrl $WsUrl
                    Write-KoseiLog ("停滞中に完成回答を検出 completedBy=json-stable accept=stalled stableSec=$([Math]::Round($stableSec,1)) findings=$($stallInfo.findingsCount) coverage=$([Math]::Round($stallInfo.coverage,3))") 'WARN'
                    return [pscustomobject]@{ok=$true;completedBy='json-stable';json=$stallAnswer;rawJson=$newText;repaired=[bool]$stallMeta.repaired;fixes=@($stallMeta.fixes);elapsedMs=[int]$sw.ElapsedMilliseconds;findingsCount=$stallInfo.findingsCount;pagesChecked=$stallInfo.pagesChecked;coverage=$stallInfo.coverage;warning=$stallInfo.warning}
                }
            }
            $null=Invoke-KoseiClickStop -WsUrl $WsUrl
            Write-KoseiLog "生成停滞を検出 completedBy=generation-stalled stalledSec=$([Math]::Round($stalledSec,1))/$stallLimit stableSec=$([Math]::Round($stableSec,1)) responseStableSec=$([Math]::Round($responseStableSec,1)) responseSeen=$($responseSeen.ToString().ToLower()) source=$source len=$($newText.Length) responseLen=$($latestResponse.Length) generating=$generating" 'WARN'
            return [pscustomobject]@{ok=$false;completedBy='generation-stalled';json=$null;rawJson=$newText;salvageText=$longestResponseSnapshot;elapsedMs=[int]$sw.ElapsedMilliseconds;tail=($newText.Substring([Math]::Max(0,$newText.Length-200)))}
        }
        # 応答要素が一度出現した後だけ適用し、長いthinking中は打ち切らない。
        if($responseSeen -and $stableSec -ge 90 -and -not $generating){
            $idleMeta=$null;$idleAnswer=Get-KoseiReviewAnswerJson -Text $newText -Metadata ([ref]$idleMeta) -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages
            if(-not $idleAnswer){
                Write-KoseiLog "JSONなし停滞を検出 completedBy=no-json-idle stableSec=$([Math]::Round($stableSec,1)) len=$($newText.Length)" 'WARN'
                return [pscustomobject]@{ok=$false;completedBy='no-json-idle';json=$null;rawJson=$newText;salvageText=$longestResponseSnapshot;elapsedMs=[int]$sw.ElapsedMilliseconds;tail=($newText.Substring([Math]::Max(0,$newText.Length-200)))}
            }
        }

        if ($markerIdx -ge 0) {
            $answerMeta=$null
            $answer = Get-KoseiReviewAnswerJson -Text $newText -Metadata ([ref]$answerMeta) -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages
            if ($answer) {
                $info = Get-KoseiReviewCompleteness -Json $answer -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -Fixes @($answerMeta.fixes)
                if ($info.transport_complete) {
                    if (Test-KoseiCopilotGenerating -WsUrl $WsUrl) { $null = Invoke-KoseiClickStop -WsUrl $WsUrl }
                    $parseSummary=@($answerMeta.parseErrors)-join ' | ';if($parseSummary.Length -gt 200){$parseSummary=$parseSummary.Substring(0,200)+'…'}
                    Write-KoseiLog ("回答取得 completedBy=marker source=$source elapsedMs=$($sw.ElapsedMilliseconds) jsonLen=$($answer.Length) repaired=$($answerMeta.repaired) fixes=$(@($answerMeta.fixes)-join ',') parseErrors=$parseSummary candidateHeads=$(@($answerMeta.candidateHeads)-join ' | ') findings=$($info.findingsCount) pagesChecked=$(@($info.pagesChecked) -join ',') coverage=$([Math]::Round($info.coverage,3))") 'INFO'
                    return [pscustomobject]@{ ok=$true; completedBy='marker'; json=$answer; rawJson=$newText; diagnostics=$answerMeta; repaired=[bool]$answerMeta.repaired; fixes=@($answerMeta.fixes); elapsedMs=[int]$sw.ElapsedMilliseconds; findingsCount=$info.findingsCount; pagesChecked=$info.pagesChecked; coverage=$info.coverage; warning=$info.warning }
                }
                $lastIncompleteAnswer=$answer; $lastIncompleteInfo=$info; $lastIncompleteRaw=$newText; $lastIncompleteMeta=$answerMeta
                if($answer.Length -ne $lastIncompleteLogLength -or ((Get-Date)-$lastIncompleteLogAt).TotalSeconds -ge 10){
                    $lastIncompleteLogLength=$answer.Length;$lastIncompleteLogAt=Get-Date
                    Write-KoseiLog ("不完全回答を保留 source=marker jsonLen=$($answer.Length) repaired=$($answerMeta.repaired) fixes=$(@($answerMeta.fixes)-join ',') findings=$($info.findingsCount) pagesChecked=$(@($info.pagesChecked) -join ',') coverage=$([Math]::Round($info.coverage,3)) reason=$($info.warning)") 'WARN'
                }
            }
            # マーカー後に30秒変化せず生成も停止したら、最終修復結果を返して上位層の自動再試行へ渡す。
            if ($stableSec -ge 30 -and -not (Test-KoseiCopilotGenerating -WsUrl $WsUrl)) {
                $finalMeta=$null;$finalAnswer=Get-KoseiReviewAnswerJson -Text $newText -Metadata ([ref]$finalMeta) -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages
                $finalInfo=if($finalAnswer){Get-KoseiReviewCompleteness -Json $finalAnswer -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -Fixes @($finalMeta.fixes)}else{$null}
                if($finalAnswer -and $finalInfo.transport_complete){
                    return [pscustomobject]@{ok=$true;completedBy='marker';json=$finalAnswer;rawJson=$newText;repaired=[bool]$finalMeta.repaired;fixes=@($finalMeta.fixes);elapsedMs=[int]$sw.ElapsedMilliseconds;findingsCount=$finalInfo.findingsCount;pagesChecked=$finalInfo.pagesChecked;coverage=$finalInfo.coverage;warning=$finalInfo.warning}
                }
                $diag=Get-KoseiReviewJsonDiagnostics -Text $newText
                $parseSummary=@($finalMeta.parseErrors)-join ' | ';if($parseSummary.Length -gt 200){$parseSummary=$parseSummary.Substring(0,200)+'…'}
                Write-KoseiLog ("不完全JSONから脱出 completedBy=incomplete-json stableSec=$([Math]::Round($stableSec,1)) repaired=$($finalMeta.repaired) fixes=$(@($finalMeta.fixes)-join ',') candidates=$($diag.count) parseErrors=$parseSummary candidateHeads=$(@($finalMeta.candidateHeads)-join ' | ')") 'WARN'
                return [pscustomobject]@{ok=$false;completedBy='incomplete-json';json=$finalAnswer;rawJson=$newText;repaired=[bool]$finalMeta.repaired;fixes=@($finalMeta.fixes);elapsedMs=[int]$sw.ElapsedMilliseconds;findingsCount=$(if($finalInfo){$finalInfo.findingsCount}else{0});pagesChecked=$(if($finalInfo){$finalInfo.pagesChecked}else{@()});coverage=$(if($finalInfo){$finalInfo.coverage}else{0});warning=$(if($finalInfo){$finalInfo.warning}else{'有効な回答JSONを復元できませんでした。'})}
            }
        }
        # マーカーが出ない場合の保険: 20秒安定し、生成停止を2回連続で確認する。
        if ($stableSec -ge 20) {
            $answerMeta=$null;$answer = Get-KoseiReviewAnswerJson -Text $newText -Metadata ([ref]$answerMeta) -ExpectedPacketId $ExpectedPacketId -ExpectedPages $ExpectedPages
            if ($answer) {
                if (Test-KoseiCopilotGenerating -WsUrl $WsUrl) { $notGeneratingPolls=0 } else { $notGeneratingPolls++ }
                $info = Get-KoseiReviewCompleteness -Json $answer -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -Fixes @($answerMeta.fixes)
                # 生成停止を2回確認できるのが本来の経路。確認できなくても、完成JSONが
                # $stableAcceptSec 秒まったく変化しなければ受理する（UIが生成中を名乗り続ける事象への対処）。
                $acceptReason = if ($notGeneratingPolls -ge 2) { 'not-generating' } elseif ($stableSec -ge $stableAcceptSec) { 'stable-timeout' } else { '' }
                if ($info.transport_complete -and $acceptReason) {
                    Write-KoseiLog ("回答取得 completedBy=json-stable accept=$acceptReason stableSec=$([Math]::Round($stableSec,1)) elapsedMs=$($sw.ElapsedMilliseconds) jsonLen=$($answer.Length) findings=$($info.findingsCount) pagesChecked=$(@($info.pagesChecked) -join ',') coverage=$([Math]::Round($info.coverage,3))") 'WARN'
                    return [pscustomobject]@{ok=$true;completedBy='json-stable';json=$answer;rawJson=$newText;repaired=[bool]$answerMeta.repaired;fixes=@($answerMeta.fixes);elapsedMs=[int]$sw.ElapsedMilliseconds;findingsCount=$info.findingsCount;pagesChecked=$info.pagesChecked;coverage=$info.coverage;warning=$info.warning}
                }
                if (-not $info.transport_complete) { $lastIncompleteAnswer=$answer; $lastIncompleteInfo=$info;$lastIncompleteRaw=$newText;$lastIncompleteMeta=$answerMeta }
            }
        } else { $notGeneratingPolls=0 }
    }
    $tail = ''
    # 打ち切り時こそ本文を残す。ここで捨てると answers に何も出ず、
    # 「なぜ取れなかったのか」を後から調べる手段が無くなる（実測で踏んだ）。
    $timeoutRaw = ''
    try {
        $text = Get-KoseiMainText -WsUrl $WsUrl
        if ($text.Length -gt $BaselineLength) { $timeoutRaw = $text.Substring($BaselineLength) }
        $tail = $timeoutRaw
        if ($tail.Length -gt 200) { $tail = $tail.Substring($tail.Length - 200) }
    } catch {}
    $null = Invoke-KoseiClickStop -WsUrl $WsUrl
    if ($lastIncompleteAnswer) {
        Write-KoseiLog ("回答待機タイムアウト。不完全JSONを返却 jsonLen=$($lastIncompleteAnswer.Length) findings=$($lastIncompleteInfo.findingsCount) pagesChecked=$(@($lastIncompleteInfo.pagesChecked) -join ',') coverage=$([Math]::Round($lastIncompleteInfo.coverage,3))") 'WARN'
        return [pscustomobject]@{ok=$false;completedBy='incomplete-json';json=$lastIncompleteAnswer;rawJson=$lastIncompleteRaw;repaired=[bool]$lastIncompleteMeta.repaired;fixes=@($lastIncompleteMeta.fixes);elapsedMs=[int]$sw.ElapsedMilliseconds;findingsCount=$lastIncompleteInfo.findingsCount;pagesChecked=$lastIncompleteInfo.pagesChecked;coverage=$lastIncompleteInfo.coverage;warning=('応答が不完全なままタイムアウトしました。'+$lastIncompleteInfo.warning)}
    }
    Write-KoseiLog ("回答待機タイムアウト elapsedMs=$($sw.ElapsedMilliseconds) lastLen=$lastLen stableSec=$([Math]::Round(((Get-Date)-$stableSince).TotalSeconds,1)) fetchErrors=$fetchErrors tail=" + $tail) 'ERROR'
    return [pscustomobject]@{ ok = $false; completedBy = 'timeout'; json = $null; rawJson = $timeoutRaw; salvageText = $longestResponseSnapshot; elapsedMs = [int]$sw.ElapsedMilliseconds; tail = $tail }
}

# ---------------------------------------------------------------------
# ウォームアップ状態
# ---------------------------------------------------------------------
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
        if(!$ReuseExisting){Start-KoseiCopilotEdge -Settings $Settings -FreshLaunchTarget}
        $page=Get-KoseiCopilotPage -Settings $Settings
        if(!$ReuseExisting){$null=Set-KoseiEdgeWindowMinimized -Settings $Settings -Page $page -Reason 'startup'}
        Publish-Warmup 'preparing' 'Copilot画面の準備待ち'
        # ⚠️ サインイン済みでも自動 SSO はログイン画面を数秒通る（実測 約1.7秒）。準備ゲートと同じ猶予
        #    （$script:KoseiSigninConfirmSeconds）を超えて続いたときだけ signin_required にする。猶予中は preparing のまま。
        $signinState=@{watch=$null}
        $ok=Wait-KoseiCopilotInputReady -WsUrl ([string]$page.webSocketDebuggerUrl) -Settings $Settings -TimeoutSeconds $TimeoutSeconds -ShouldCancel $ShouldCancel -OnWaiting {
            param([string]$Url)
            $signin=Update-KoseiSigninWatch -Watch $signinState.watch -SigninRequired ($Url -like '*login*' -or $PromptOnMissingInput)
            $signinState.watch=$signin.watch
            if($signin.confirmed){Publish-Warmup 'signin_required' 'Edgeでサインインしてください'}
        }
        if($ok){Publish-Warmup 'ready';return @{state='ready';detail=''}}
        $detail='チャット入力欄を検出できませんでした。Edgeでサインインしてください。'
        Publish-Warmup 'signin_required' $detail
        return @{state='signin_required';detail=$detail}
    }catch{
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

function Invoke-KoseiSameChatRetry {
    param([Parameter(Mandatory=$true)][string]$WsUrl,[Parameter(Mandatory=$true)]$Settings,
        [scriptblock]$ShouldCancel = $null)
    Assert-KoseiPromptSendAllowed -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
    $js=@'
(() => {
  const allowedOrigins = __ALLOWED_ORIGINS__;
  if(allowedOrigins.indexOf(String(location.origin||'')) < 0) throw new Error('Copilot retry origin changed');
/*__KOSEI_DOM__*/
  // 個人用／新しい M365 の再試行ボタンは aria-label「もう一度お試しください 使用中 自動」で、表示文字はモデル名（実測 2026-12）。
  // 表示文字・aria-label・title のどれかで判定する。サジェスト（chat-suggestion）や入力欄は押さない。
  const retryRe=/(再試行|再生成|もう一度お試し|retry|regenerate|try again)/i;
  const buttons=kAll('button,[role="button"]').filter(e=>visible(e)&&!kIsTextEntry(e)&&String(e.getAttribute('data-testid')||'')!=='chat-suggestion');
  const b=buttons.reverse().find(e=>[e.innerText,e.getAttribute('aria-label'),e.title].some(t=>retryRe.test(String(t||'').trim())));
  if(!b)return false;b.click();return true;
})()
'@
    $js=(Expand-KoseiPageJs -Template $js).Replace('__ALLOWED_ORIGINS__', (Get-KoseiTrustedCopilotOriginsJson -Settings $Settings))
    # An ambiguous CDP failure may already have clicked; do not send a duplicate.
    $retryRaw=Invoke-KoseiCdpEval -WebSocketUrl $WsUrl -Expression $js -TimeoutSeconds 15
    if (@('true','false') -notcontains ([string]$retryRaw).ToLowerInvariant()) {
        throw '再試行の結果を確認できませんでした。重複送信を避けるため停止します。'
    }
    $clicked=([string]$retryRaw).ToLowerInvariant() -eq 'true'
    if($clicked){Write-KoseiLog '同一チャットの再試行ボタンをクリック' 'WARN';return $true}
    try{
        Invoke-KoseiInsertPrompt -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel -Prompt '直前の処理を再試行し、添付指示書どおりの厳密なJSONだけを最後まで出力してください。'
        $null=Invoke-KoseiClickSend -WsUrl $WsUrl -Settings $Settings -ShouldCancel $ShouldCancel
        Write-KoseiLog '同一チャットへ再依頼文を送信' 'WARN';return $true
    }catch{
        if ($_.Exception.Data['KoseiFailureKind'] -ne 'send_not_ready') { throw }
        Write-KoseiLog ("同一チャット再試行に失敗: "+$_.Exception.Message) 'WARN';return $false
    }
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

# ---------------------------------------------------------------------
# オーケストレーション: 1パケットの校正依頼
# ---------------------------------------------------------------------
# 送信前の最新回答本文。読めなければ $null（待機側が従来どおり送信後に読む）。
function Get-KoseiPreSendAssistantBaseline {
    param([Parameter(Mandatory=$true)][string]$WsUrl)
    try {
        $latest = Get-KoseiLatestResponseText -WsUrl $WsUrl
        if ($null -eq $latest) { return $null }
        return [string]$latest.text
    } catch {
        Write-KoseiLog ('送信前の回答ベースラインを読めませんでした（送信後に読み直します）: ' + $_.Exception.Message) 'WARN'
        return $null
    }
}

# 準備ゲートの失敗を、利用者向けの文言のまま例外にする。セキュリティ確認などの操作できない画面は
# 種別付き（KoseiFailureKind=security_check_required 等）で投げ、呼び出し側が見分けられるようにする。
function Assert-KoseiScreenGateOk {
    param([Parameter(Mandatory=$true)]$Gate)
    if ($Gate.ok) { return }
    $blocked = ''
    try { $blocked = [string]$Gate.blocked } catch {}
    if (-not [string]::IsNullOrWhiteSpace($blocked)) { throw (New-KoseiFailureException -Kind $blocked -Message ([string]$Gate.message)) }
    throw ([string]$Gate.message)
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
        # ワーカーごとに別ウィンドウを持たせるための継ぎ目（引き継ぎ書 §6.4 #1）。
        # 省略時はこれまでどおり自分で「条件に合う最初のページ」を解決する。
        # 並列時は、呼び出し側が Target.createTarget で作ったページを渡すこと。
        $Page = $null
    )
    $singleLiveTurn = $env:PDF_KOSEI_VERIFY_MODE -eq 'live'
    if ($singleLiveTurn) {
        $budget = Join-Path (Get-KoseiSubDir 'runtime') 'verify-live-turn'
        $textAttachments = @($AttachPaths | Where-Object { [IO.Path]::GetExtension($_) -ieq '.txt' })
        if ([string]$Settings.copilot_url -ne 'https://copilot.cloud.microsoft/' -or
            [string]$Settings.copilot_attach_mode -ne 'masked-text' -or
            @($AttachPaths).Count -ne 2 -or $textAttachments.Count -ne 2) {
            throw 'Live verification requires the dedicated M365 endpoint and the two masked-text review attachments.'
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
        Start-KoseiCopilotEdge -Settings $Settings
        # 呼び出し側がページを指定していればそれを使う（並列時はワーカー専用の窓）。
        $page = if ($null -ne $Page) { $Page } else { Get-KoseiCopilotPage -Settings $Settings }
        $wsUrl = [string]$page.webSocketDebuggerUrl
        $targetId = [string]$page.id
        if ([string]::IsNullOrWhiteSpace($wsUrl)) { throw '指定されたCopilotページに webSocketDebuggerUrl がありません。' }

        $readyTimeout = [int]$script:KoseiCopilotPacketReadyTimeoutSeconds
        $gate = Wait-KoseiCopilotScreenReady -WsUrl $WsUrl -Settings $Settings -TimeoutSeconds $readyTimeout -ShouldCancel $ShouldCancel
        if ($gate.cancelled) { return (New-KoseiCancelledRequestResult) }
        if (-not $gate.ok) { Assert-KoseiScreenGateOk -Gate $gate }

        # Reuse は現在のチャットを維持し、新規チャット遷移・2回目ゲート・モデル選択・添付を省略する（§7.1）。
        # New / RestartWithContext は従来どおり全て実行する（既定 New は v94 と同一挙動）。
        $promptPrepared = $false
        if ($ChatMode -ne 'Reuse') {
            # 前回この窓で添付が進まなかったなら、チャットを変えるだけでは足りない。
            # ページごと入れ直してから始める（Invoke-KoseiFreshChat の注記を参照）。
            $hard = $false
            try { $hard = [bool]$script:KoseiAttachStalledWs[$wsUrl] } catch {}
            if ($hard) { try { $script:KoseiAttachStalledWs.Remove($wsUrl) } catch {} }
            & $report 'new_chat'
            $fresh = Invoke-KoseiFreshChat -WsUrl $wsUrl -Settings $Settings -HardReset:$hard
            # 新規チャットボタンのクリック時も、Page.navigateによる初期化時も、
            # 読み込み完了を推測せず同じ60秒ゲートを必ず通す。
            $gate = Wait-KoseiCopilotScreenReady -WsUrl $wsUrl -Settings $Settings -TimeoutSeconds ([int]$script:KoseiCopilotPacketReadyTimeoutSeconds) -ShouldCancel $ShouldCancel
            if ($gate.cancelled) { return (New-KoseiCancelledRequestResult) }
            if (-not $gate.ok) { Assert-KoseiScreenGateOk -Gate $gate }

            # モデル選択はしない（Copilot の既定モデルのまま校正する）。settings.json に copilot_model が
            # 残っていても実行しない。Set-KoseiCopilotModel は唯一の awaitPromise 評価でメニューを操作し、
            # CDP 側で諦めた後もページ内で動き続けて添付・入力と競合しうるため（CDP応答タイムアウト対策 v4）。
            # 関数は将来戻せるよう残してある。phaseTimes.model_select_ms は 0 のまま。
            $modelSetting = ''
            try { $modelSetting = [string]$Settings.copilot_model } catch {}
            if ([string]::IsNullOrWhiteSpace($modelSetting)) { Write-KoseiLog 'モデル選択を省略しました（Copilotの既定モデルのまま）' 'INFO' }
            else { Write-KoseiLog ("モデル選択を省略しました（Copilotの既定モデルのまま。copilot_model='" + $modelSetting + "' は使いません）") 'INFO' }

            if ($AttachPaths.Count -gt 0) {
                & $report 'attaching'
                if (([Uri][string]$Settings.copilot_url).Host -in @('copilot.cloud.microsoft','m365.cloud.microsoft')) {
                    Invoke-KoseiInsertPrompt -WsUrl $wsUrl -Settings $Settings -Prompt $Prompt -ShouldCancel $ShouldCancel
                    $promptPrepared = $true
                }
                $phaseWatch.Restart();$attachResult = Invoke-KoseiCopilotAttachFiles -WsUrl $wsUrl -Settings $Settings -Files $AttachPaths -ShouldCancel $ShouldCancel;$phaseTimes.attach_ms=[int]$phaseWatch.ElapsedMilliseconds
                if ($attachResult.completedBy -eq 'cancelled') { return (New-KoseiCancelledRequestResult) }
            }
        }

        & $report 'sending'
        $phaseWatch.Restart()
        $baseline = (Get-KoseiMainText -WsUrl $wsUrl).Length
        # 送信**前**の最新回答を控える（送信後に読むと、即時に返った拒否・高速応答がベースライン扱いになる）。
        # 読めなかったときは $null を渡し、待機側で従来どおり読ませる。
        $baselineAssistant = Get-KoseiPreSendAssistantBaseline -WsUrl $wsUrl
        if (!$promptPrepared) {
            Invoke-KoseiInsertPrompt -WsUrl $wsUrl -Settings $Settings -Prompt $Prompt -ShouldCancel $ShouldCancel
        } elseif ((Get-KoseiChatInputTextLength -WsUrl $wsUrl -Settings $Settings) -ne (Get-KoseiNormalizedPromptLength -Text $Prompt)) {
            throw '添付後の入力欄で依頼文の長さが一致しません。'
        }
        # 添付の後処理中は送信ボタンが一時的に無効なことがあるためリトライする
        $sendDeadline = (Get-Date).AddSeconds(20)
        $sent = $false
        $lastSendError = ''
        $sendButtonSeen = $false
        $sendAttempts = 0
        while ((Get-Date) -lt $sendDeadline) {
            $sendAttempts++
            try { $null = Invoke-KoseiClickSend -WsUrl $wsUrl -Settings $Settings -ShouldCancel $ShouldCancel; $sent = $true; break }
            catch {
                if ($_.Exception.Data['KoseiFailureKind'] -ne 'send_not_ready') { throw }
                if ([bool]$_.Exception.Data['KoseiSendSeen']) { $sendButtonSeen = $true }
                $lastSendError = $_.Exception.Message; Start-Sleep -Milliseconds 1000
            }
        }
        # 送信ボタンが最後まで1つも見つからなかった（disabled すら無い）ときだけ、Enter で1回だけ送る。
        # ボタンが disabled のまま残っている場合は Copilot 側が受け付けていないので押さない（従来どおり止める）。
        if (-not $sent -and -not $sendButtonSeen -and $sendAttempts -gt 0) {
            $null = Invoke-KoseiEnterSendOnce -WsUrl $wsUrl -Settings $Settings -ShouldCancel $ShouldCancel
            $sent = $true
        }
        if (-not $sent) { throw ("送信ボタンをクリックできませんでした: " + $lastSendError) }
        $phaseTimes.input_send_ms=[int]$phaseWatch.ElapsedMilliseconds

        & $report 'waiting'
        $phaseWatch.Restart();$wait = Wait-KoseiCopilotReviewResponse -WsUrl $wsUrl -Settings $Settings -BaselineLength $baseline -BaselineAssistantText $baselineAssistant -Marker $Marker -TimeoutSeconds ([int]$Settings.request_timeout) -ShouldCancel $ShouldCancel -OnProgress $OnWaitProgress -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -TargetId $targetId;$phaseTimes.response_wait_ms=[int]$phaseWatch.ElapsedMilliseconds
        if (!$singleLiveTurn -and @('copilot-refusal','no-json-idle') -contains [string]$wait.completedBy) {
            Write-KoseiRefusalStat -CompletedBy ([string]$wait.completedBy) -ElapsedMs ([int]$wait.elapsedMs)
            $salvage=[string]$wait.salvageText
            # 再試行の基準も、再試行の操作**前**に控える（直後に返った応答を基準にしてしまわないように）。
            $retryBaseline=(Get-KoseiMainText -WsUrl $wsUrl).Length
            $retryBaselineAssistant=Get-KoseiPreSendAssistantBaseline -WsUrl $wsUrl
            if(Invoke-KoseiSameChatRetry -WsUrl $wsUrl -Settings $Settings -ShouldCancel $ShouldCancel){
                $retry=Wait-KoseiCopilotReviewResponse -WsUrl $wsUrl -Settings $Settings -BaselineLength $retryBaseline -BaselineAssistantText $retryBaselineAssistant -Marker $Marker -TimeoutSeconds ([Math]::Min(300,[int]$Settings.request_timeout)) -ShouldCancel $ShouldCancel -OnProgress $OnWaitProgress -ExpectedPages $ExpectedPages -ExpectedPacketId $ExpectedPacketId -TargetId $targetId
                if([string]::IsNullOrWhiteSpace([string]$retry.salvageText) -and -not [string]::IsNullOrWhiteSpace($salvage)){$retry|Add-Member -NotePropertyName salvageText -NotePropertyValue $salvage -Force}
                $wait=$retry
            }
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
        if ($_.Exception.Data['KoseiFailureKind'] -eq 'send_cancelled') {
            return (New-KoseiCancelledRequestResult -Sent $sent)
        }
        # Edge との接続障害は、どのフェーズで・送信済みかどうかを付けて種別付きで返す。
        # ReviewJob はこれを見てページを復旧し、同じリクエストを新規チャットでやり直す。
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
