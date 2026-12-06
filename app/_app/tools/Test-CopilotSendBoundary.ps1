# Issue #137: production request/input/send/reconnect functions, isolated transport.
$ErrorActionPreference = 'Stop'
$src = Join-Path (Split-Path -Parent $PSScriptRoot) 'src'
$script:checks = 0
function Assert-Case([bool]$Condition, [string]$Name) {
    if (-not $Condition) { throw $Name }
    $script:checks++; Write-Host "PASS $Name"
}

function Test-RequestCase([string]$Mode, [string]$Case) {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    # 既存利用者の settings.json に値が残っていても、モデル選択は実行しない（CDP応答タイムアウト対策 v4）。
    $settings | Add-Member -NotePropertyName copilot_model -NotePropertyValue 'GPT 最新,Opus,Think Deeper' -Force
    $script:modelCalls=0; $script:phases=New-Object System.Collections.Generic.List[string]
    $page = [pscustomobject]@{id='worker-2';webSocketDebuggerUrl='ws://test/worker-2'}
    $script:origin='https://m365.cloud.microsoft'; $script:cancel=$false
    $script:inputLen=0; $script:chunks=0; $script:clicks=0; $script:sendAttempts=0; $script:retryClicks=0; $script:waits=0
    function Write-KoseiLog {}
    function Start-Sleep {}
    function Start-KoseiCopilotEdge {}
    function Get-KoseiCopilotPage { $page }
    function Invoke-KoseiFreshChat {}
    function Set-KoseiCopilotModel { $script:modelCalls++ }
    function Wait-KoseiCopilotScreenReady { [pscustomobject]@{ok=$true;cancelled=$false} }
    function Clear-KoseiChatInput { $script:inputLen=0 }
    function Invoke-KoseiFocusChatInput {}
    function Get-KoseiChatInputTextLength { $script:inputLen }
    function Get-KoseiMainText { '' }
    function Write-KoseiWarmupStatus {}
    function Write-KoseiRefusalStat {}
    function Invoke-KoseiCdpMethod {
        param($WebSocketUrl, $Method, $Params, $TimeoutSeconds)
        if ($Method -ne 'Input.insertText') { throw "unexpected method $Method" }
        $script:chunks++; $script:inputLen += $Params.text.Length
        if ($Case -eq 'cancel-chunk') { $script:cancel=$true }
        if ($Case -eq 'origin-chunk') { $script:origin='https://example.invalid' }
        if ($script:chunks -eq 3) {
            if ($Case -eq 'origin-after-input') { $script:origin='https://example.invalid' }
            if ($Case -eq 'cancel-after-input') { $script:cancel=$true }
        }
    }
    function Invoke-KoseiCdpEval {
        param($WebSocketUrl, $Expression, $TimeoutSeconds)
        if ($Expression -eq '(() => location.origin)()') { return $script:origin }
        if ($Expression -like '*clickable.sort*') {
            $script:sendAttempts++
            if ($Case -eq 'cancel-retry') { $script:cancel=$true; return '{"clicked":false,"candidates":[]}' }
            if ($Case -eq 'ambiguous-send') { throw 'CDP reply lost after click' }
            if ($Case -eq 'invalid-send-result') { return '{}' }
            $script:clicks++
            if ($Case -eq 'cancel-after-send') { $script:cancel=$true }
            return '{"clicked":true,"label":"Send"}'
        }
        if ($Expression -like '*buttons.reverse()*') {
            if ($Case -eq 'retry-fallback') { return 'false' }
            if ($Case -eq 'ambiguous-retry') { return $null }
            $script:retryClicks++; return 'true'
        }
        throw 'unexpected eval'
    }
    function Wait-KoseiCopilotReviewResponse {
        $script:waits++
        if ($Case -in @('retry-success','retry-fallback','ambiguous-retry') -and $script:waits -eq 1) {
            return [pscustomobject]@{ok=$false;completedBy='copilot-refusal';salvageText=''}
        }
        if ($Case -eq 'cancel-refusal-retry') {
            $script:cancel=$true
            return [pscustomobject]@{ok=$false;completedBy='copilot-refusal';salvageText=''}
        }
        if ($Case -eq 'origin-refusal-retry') {
            $script:origin='https://example.invalid'
            return [pscustomobject]@{ok=$false;completedBy='copilot-refusal';salvageText=''}
        }
        return [pscustomobject]@{ok=(-not $script:cancel);completedBy=$(if($script:cancel){'cancelled'}else{'marker'});elapsedMs=1}
    }
    $phase = {
        param($value)
        $script:phases.Add([string]$value)
        if ($value -eq 'sending') {
            if ($Case -eq 'cancel-before') { $script:cancel=$true }
            if ($Case -eq 'origin-before') { $script:origin='https://example.invalid' }
        }
    }
    $result=$null; $failure=$null
    try {
        $result=Invoke-KoseiCopilotReviewRequest -Settings $settings -Page $page -ChatMode $Mode -Prompt ('x'*6001) -ShouldCancel {$script:cancel} -OnPhase $phase
    } catch { $failure=$_ }
    $name="$Mode/$Case"
    Assert-Case ($script:modelCalls -eq 0 -and -not $script:phases.Contains('model_select')) "$name/no-model-select"
    switch ($Case) {
        'success' { Assert-Case ($result.ok -and $result.sent -and $script:chunks -eq 3 -and $script:clicks -eq 1) $name }
        'origin-before' { Assert-Case ($null -ne $failure -and $script:chunks -eq 0 -and $script:clicks -eq 0) $name }
        'origin-chunk' { Assert-Case ($null -ne $failure -and $script:chunks -eq 1 -and $script:clicks -eq 0) $name }
        'origin-after-input' { Assert-Case ($null -ne $failure -and $script:chunks -eq 3 -and $script:clicks -eq 0) $name }
        'cancel-before' { Assert-Case ($result.completedBy -eq 'cancelled' -and -not $result.sent -and $script:chunks -eq 0 -and $script:clicks -eq 0) $name }
        'cancel-chunk' { Assert-Case ($result.completedBy -eq 'cancelled' -and -not $result.sent -and $script:chunks -eq 1 -and $script:clicks -eq 0) $name }
        'cancel-after-input' { Assert-Case ($result.completedBy -eq 'cancelled' -and -not $result.sent -and $script:chunks -eq 3 -and $script:clicks -eq 0) $name }
        'cancel-retry' { Assert-Case ($result.completedBy -eq 'cancelled' -and -not $result.sent -and $script:sendAttempts -eq 1 -and $script:clicks -eq 0) $name }
        'cancel-after-send' { Assert-Case ($result.completedBy -eq 'cancelled' -and $result.sent -and $result.warning -and $script:clicks -eq 1) $name }
        'cancel-refusal-retry' { Assert-Case ($result.completedBy -eq 'cancelled' -and $result.sent -and $script:retryClicks -eq 0 -and $script:clicks -eq 1) $name }
        'origin-refusal-retry' { Assert-Case ($null -ne $failure -and $script:retryClicks -eq 0 -and $script:clicks -eq 1) $name }
        'ambiguous-send' { Assert-Case ($null -ne $failure -and $script:sendAttempts -eq 1) $name }
        'invalid-send-result' { Assert-Case ($null -ne $failure -and $script:sendAttempts -eq 1) $name }
        'retry-success' { Assert-Case ($result.ok -and $script:retryClicks -eq 1 -and $script:clicks -eq 1 -and $script:waits -eq 2) $name }
        'retry-fallback' { Assert-Case ($result.ok -and $script:retryClicks -eq 0 -and $script:clicks -eq 2 -and $script:chunks -eq 4) $name }
        'ambiguous-retry' { Assert-Case ($null -ne $failure -and $script:clicks -eq 1 -and $script:chunks -eq 3) $name }
    }
}
foreach ($mode in @('New','Reuse','RestartWithContext')) {
    foreach ($case in @('success','origin-before','origin-chunk','origin-after-input','cancel-before','cancel-chunk','cancel-after-input','cancel-retry','cancel-after-send','cancel-refusal-retry','origin-refusal-retry','ambiguous-send','invalid-send-result','retry-success','retry-fallback','ambiguous-retry')) {
        Test-RequestCase $mode $case
    }
}

# A read succeeds only after both discovery and the actual CDP operations work.
foreach ($case in @('websocket','evaluate','missing-target','transient')) {
    & {
        . (Join-Path $src 'CopilotClient.ps1')
        . (Join-Path $src 'Settings.ps1')
        $settings=Get-KoseiDefaultSettings
        $script:recoveries=0; $script:reads=0; $script:healthy=$false; $script:cancel=$false
        function Write-KoseiLog {}
        function Start-Sleep {}
        function Start-KoseiCopilotEdge {}
        function Get-KoseiCopilotPage { throw 'must never discover another worker' }
        function Get-KoseiCopilotPageById {
            param($Settings, $TargetId)
            Assert-Case ($TargetId -eq 'worker-2') "$case/same-target"
            $script:recoveries++
            if ($case -eq 'missing-target') { throw 'target gone' }
            if ($case -eq 'transient') { $script:healthy=$true }
            [pscustomobject]@{id='worker-2';webSocketDebuggerUrl='ws://test/worker-2'}
        }
        function Invoke-KoseiCdpMethod {
            param($WebSocketUrl, $Method, $Params, $TimeoutSeconds)
            $script:reads++
            if (-not $script:healthy) {
                if ($case -eq 'evaluate') {
                    return [pscustomobject]@{result=[pscustomobject]@{exceptionDetails=@{text='synthetic evaluation failure'}}}
                }
                throw 'synthetic WebSocket failure'
            }
            if ($Params.expression -like '*const e = document.querySelector*') {
                $script:cancel=$true; $value=''
            } else { $value='{"text":"","selectorIndex":0}' }
            [pscustomobject]@{result=[pscustomobject]@{result=[pscustomobject]@{value=$value}}}
        }
        function Get-KoseiMainResponseRegion { '' }
        function Invoke-KoseiClickStop {}
        $result=$null; $kind=''
        try {
            $result=Wait-KoseiCopilotReviewResponse -WsUrl 'ws://test/worker-2' -Settings $settings -BaselineLength 0 -TimeoutSeconds 30 -TargetId 'worker-2' -ShouldCancel {$script:cancel}
        } catch { $kind=[string]$_.Exception.Data['KoseiFailureKind'] }
        if ($case -eq 'transient') {
            Assert-Case ($kind -eq '' -and $script:recoveries -eq 1 -and $result.completedBy -eq 'cancelled') 'transient recovers using actual reads'
        } else {
            Assert-Case ($kind -eq 'cdp_reconnect_required' -and $script:recoveries -eq 2 -and $script:reads -lt 30) "$case bounded recovery failure"
        }
    }
}

# Sign-in discovery remains possible, but transmission resumes only on trusted origin.
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings=Get-KoseiDefaultSettings
    function Write-KoseiLog {}
    $script:origin='https://login.microsoftonline.com'
    function Get-KoseiCopilotScreenState { [pscustomobject]@{ready=$false;signin_required=$true} }
    function Invoke-KoseiCdpEval { $script:origin }
    $gate=Wait-KoseiCopilotScreenReady -WsUrl 'ws://test/worker-2' -Settings $settings
    Assert-Case ($gate.signin_required -and -not $gate.ok) 'sign-in remains an actionable state'
    $blocked=$false
    try { Assert-KoseiPromptSendAllowed -WsUrl 'ws://test/worker-2' -Settings $settings } catch { $blocked=$true }
    Assert-Case $blocked 'authentication origin cannot receive a prompt'
    $script:origin='https://m365.cloud.microsoft'
    Assert-KoseiPromptSendAllowed -WsUrl 'ws://test/worker-2' -Settings $settings
    Assert-Case $true 'trusted sign-in return permits prompt'
}
# --- 準備ゲート: SSO のサインインページ通過（一瞬の signin_required）では止めず、続いたときだけ確定する ---
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    function Write-KoseiLog {}
    function Start-Sleep {}
    function Reset-KoseiEdgeWindowStateForDetection {}
    function Invoke-KoseiFreshChat {}
    $script:polls = 0
    function Get-KoseiCopilotScreenState {
        $script:polls++
        if ($script:polls -le 3) { return [pscustomobject]@{ ready=$false; signin_required=$true; url='https://login.live.com/oauth20_authorize.srf'; surface='unknown'; editorExists=$false } }
        return [pscustomobject]@{ ready=$true; signin_required=$false; surface='chat'; editorExists=$true }
    }
    $gate = Wait-KoseiCopilotScreenReady -WsUrl 'ws://t/w' -Settings $settings -TimeoutSeconds 10
    Assert-Case ($gate.ok -and -not $gate.signin_required -and $script:polls -eq 4) "transient sign-in redirect (SSO) does not stop the gate ($($script:polls))"
    $script:KoseiSigninConfirmSeconds = 1
    $script:polls = 0
    function Get-KoseiCopilotScreenState { $script:polls++; [pscustomobject]@{ ready=$false; signin_required=$true; url='https://copilot.com/ja-jp/'; surface='home'; editorExists=$false } }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $gate = Wait-KoseiCopilotScreenReady -WsUrl 'ws://t/w' -Settings $settings -TimeoutSeconds 10
    Assert-Case (-not $gate.ok -and $gate.signin_required -and $sw.Elapsed.TotalSeconds -ge 1 -and $sw.Elapsed.TotalSeconds -lt 9) ("persistent sign-in is confirmed after the confirm window (" + [Math]::Round($sw.Elapsed.TotalSeconds, 1) + "s)")
}
# --- 準備ゲート: サインイン要の猶予中は「ホームから新しいチャットへ」（Page.navigate で /chat/）やウィンドウ状態リセットへ落とさない ---
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    function Write-KoseiLog {}
    function Start-Sleep {}
    $script:fresh = 0; $script:resets = 0
    function Reset-KoseiEdgeWindowStateForDetection { $script:resets++ }
    function Invoke-KoseiFreshChat { $script:fresh++ }
    # 猶予中: 個人 Copilot の /login?es=SSR（信頼オリジン・surface=home）→ login.* → 戻る、の通過。
    $script:KoseiSigninConfirmSeconds = 3600
    $script:polls = 0
    function Get-KoseiCopilotScreenState {
        $script:polls++
        if ($script:polls -eq 1) { return [pscustomobject]@{ ready=$false; signin_required=$true; url='https://copilot.microsoft.com/login?es=SSR'; surface='home'; editorExists=$false } }
        if ($script:polls -le 4) { return [pscustomobject]@{ ready=$false; signin_required=$true; url='https://login.microsoftonline.com/common/oauth2/authorize'; surface='unknown'; editorExists=$false } }
        return [pscustomobject]@{ ready=$true; signin_required=$false; surface='chat'; editorExists=$true }
    }
    $gate = Wait-KoseiCopilotScreenReady -WsUrl 'ws://t/w' -Settings $settings -TimeoutSeconds 10
    Assert-Case ($gate.ok -and $script:fresh -eq 0 -and $script:resets -eq 0) "sign-in grace waits without forcing navigation or window reset (fresh=$($script:fresh) resets=$($script:resets))"
    # 猶予超過: 強制遷移せずサインイン要として返す。
    $script:KoseiSigninConfirmSeconds = 0
    $script:polls = 0
    function Get-KoseiCopilotScreenState { $script:polls++; [pscustomobject]@{ ready=$false; signin_required=$true; url='https://login.live.com/oauth20_authorize.srf'; surface='home'; editorExists=$false } }
    $gate = Wait-KoseiCopilotScreenReady -WsUrl 'ws://t/w' -Settings $settings -TimeoutSeconds 10
    Assert-Case (-not $gate.ok -and $gate.signin_required -and $script:fresh -eq 0 -and $script:polls -eq 1) "sign-in beyond the grace is reported without forcing navigation (polls=$($script:polls) fresh=$($script:fresh))"
    # サインイン要でないホーム画面は従来どおり新しいチャットへ遷移する。
    $script:KoseiSigninConfirmSeconds = 8
    $script:polls = 0
    function Get-KoseiCopilotScreenState {
        $script:polls++
        if ($script:polls -le 2) { return [pscustomobject]@{ ready=$false; signin_required=$false; surface='home'; editorExists=$true } }
        return [pscustomobject]@{ ready=$true; signin_required=$false; surface='chat'; editorExists=$true }
    }
    $gate = Wait-KoseiCopilotScreenReady -WsUrl 'ws://t/w' -Settings $settings -TimeoutSeconds 10
    Assert-Case ($gate.ok -and $script:fresh -eq 1) "signed-in home still transitions to a new chat once (fresh=$($script:fresh))"
}

# --- 新規チャット: 信頼外オリジンでは Page.navigate へ倒さず untrusted_origin で失敗を返す（HardReset は設定URLへ復帰） ---
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    function Write-KoseiLog {}
    function Start-Sleep {}
    $script:navUrls = New-Object System.Collections.Generic.List[string]
    function Invoke-KoseiCdpNavigate { param($WebSocketUrl, $Url, $TimeoutSeconds) $script:navUrls.Add([string]$Url) }
    function Wait-KoseiCopilotInputReady { $true }
    function Invoke-KoseiCdpEval {
        param($WebSocketUrl, $Expression, $TimeoutSeconds)
        if ($Expression -eq '(() => location.origin)()') { return 'https://login.microsoftonline.com' }
        return '{"clicked":false,"untrustedOrigin":true,"label":"untrusted_origin","origin":"https://login.microsoftonline.com","candidates":[]}'
    }
    $r = Invoke-KoseiFreshChat -WsUrl 'ws://t/w' -Settings $settings
    Assert-Case (-not $r.ok -and -not $r.clicked -and $r.untrustedOrigin -eq $true -and $r.reason -eq 'untrusted_origin' -and $script:navUrls.Count -eq 0) "fresh chat refuses untrusted origin without Page.navigate (navs=$($script:navUrls.Count))"
    $hr = Invoke-KoseiFreshChat -WsUrl 'ws://t/w' -Settings $settings -HardReset
    Assert-Case ($hr.hardReset -eq $true -and $script:navUrls.Count -eq 1 -and $script:navUrls[0] -eq [string]$settings.copilot_url) "fresh chat HardReset still navigates back to configured URL ($($script:navUrls -join ','))"
}

# --- 2026-12 画面仕様対応: ページ内JSの組み立て（共通部品・信頼オリジン）に置き換え漏れが無い ---
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    $script:exprs = New-Object System.Collections.Generic.List[string]
    function Write-KoseiLog {}
    function Start-Sleep {}
    function Assert-KoseiPromptSendAllowed {}
    function Invoke-KoseiCdpEval { param($WebSocketUrl, $Expression, $TimeoutSeconds) $script:exprs.Add([string]$Expression); return '{}' }
    function Invoke-KoseiCdpReadEval { param($WebSocketUrl, $Expression, $TimeoutSeconds, $Label) $script:exprs.Add([string]$Expression); return '{"ok":true,"len":0,"count":0,"items":[]}' }
    $script:readyPolls = 0
    try { $null = Wait-KoseiCopilotInputReady -WsUrl 'ws://t/p' -Settings $settings -TimeoutSeconds 10 -ShouldCancel { $script:readyPolls++; $script:readyPolls -gt 1 } } catch {}
    $null = Get-KoseiCopilotScreenState -WsUrl 'ws://t/p' -Settings $settings
    try { $null = Invoke-KoseiClickSend -WsUrl 'ws://t/p' -Settings $settings } catch {}
    $null = Invoke-KoseiClickStop -WsUrl 'ws://t/p'
    $null = Get-KoseiCopilotGenerationState -WsUrl 'ws://t/p'
    $null = Get-KoseiLatestResponseText -WsUrl 'ws://t/p'
    $null = Get-KoseiAssistantSnapshot -WsUrl 'ws://t/p'
    try { $null = Get-KoseiAttachmentSnapshot -WsUrl 'ws://t/p' -Settings $settings } catch {}
    $null = Get-KoseiChatInputTextLength -WsUrl 'ws://t/p' -Settings $settings
    try { $null = Invoke-KoseiFocusChatInput -WsUrl 'ws://t/p' -Settings $settings } catch {}
    try { $null = Set-KoseiTextareaPrompt -WsUrl 'ws://t/p' -Settings $settings -Prompt 'x' } catch {}
    try { $null = Invoke-KoseiFreshChat -WsUrl 'ws://t/p' -Settings $settings } catch {}
    try { $null = Invoke-KoseiSameChatRetry -WsUrl 'ws://t/p' -Settings $settings } catch {}
    $null = $script:exprs.Add((Get-KoseiFileInputSearchExpression -Settings $settings -File 'C:\x\packet.txt' -Selectors @('#upload-file-button')))
    Assert-Case ($script:exprs.Count -ge 14 -and $script:exprs.Count -lt 40) "page scripts were captured ($($script:exprs.Count))"
    $leftover = @($script:exprs | Where-Object { $_ -match '__[A-Z][A-Z_]+__' })
    Assert-Case ($leftover.Count -eq 0) ('every page script has its placeholders substituted: ' + (@($leftover | ForEach-Object { ([regex]::Match($_, '__[A-Z][A-Z_]+__')).Value }) -join ','))
    $withDom = @($script:exprs | Where-Object { $_ -like '*kosei-dom:begin*' })
    Assert-Case ($withDom.Count -ge 14) "page scripts share the iframe/Shadow DOM traversal helper ($($withDom.Count))"
    $send = @($script:exprs | Where-Object { $_ -like '*clickable.sort*' }) | Select-Object -First 1
    Assert-Case ($send -like '*"https://m365.cloud.microsoft","https://copilot.cloud.microsoft"*' -and $send -like '*.fai-SendButton*') 'send script checks the trusted origin pair and prefers composer send buttons'
    $screen = @($script:exprs | Where-Object { $_ -like '*composerReady*' }) | Select-Object -First 1
    Assert-Case ($screen -like '*inputEditable&&(onChatPath||onTrustedOrigin||composerControls)*' -and $screen -like '*kBlockingDialog()*') 'screen gate no longer requires an enabled send button or a chat title'
}

# --- 送信前のベースライン: 送信後に読むと即時の拒否・高速応答がベースライン扱いになる ---
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    $script:order = New-Object System.Collections.Generic.List[string]
    $script:baselinePassed = '<unset>'
    function Write-KoseiLog {}
    function Start-Sleep {}
    function Start-KoseiCopilotEdge {}
    function Wait-KoseiCopilotScreenReady { [pscustomobject]@{ok=$true;cancelled=$false} }
    function Invoke-KoseiFreshChat {}
    function Get-KoseiMainText { '' }
    function Get-KoseiLatestResponseText { $script:order.Add('baseline'); [pscustomobject]@{ text = 'PREVIOUS ANSWER'; selectorIndex = 1 } }
    function Invoke-KoseiInsertPrompt { $script:order.Add('insert') }
    function Invoke-KoseiClickSend { $script:order.Add('send'); [pscustomobject]@{ clicked = $true } }
    function Write-KoseiWarmupStatus {}
    function Wait-KoseiCopilotReviewResponse { param($WsUrl,$Settings,$BaselineLength,$BaselineAssistantText) $script:baselinePassed = $BaselineAssistantText; [pscustomobject]@{ ok=$true; completedBy='marker'; elapsedMs=1 } }
    $page = [pscustomobject]@{ id='w'; webSocketDebuggerUrl='ws://t/w' }
    $null = Invoke-KoseiCopilotReviewRequest -Settings $settings -Page $page -ChatMode 'Reuse' -Prompt 'x'
    Assert-Case (($script:order -join ',') -eq 'baseline,insert,send') ('assistant baseline is read before input/send: ' + ($script:order -join ','))
    Assert-Case ($script:baselinePassed -eq 'PREVIOUS ANSWER') 'pre-send baseline is passed to the response wait'
}

# 待機側: 送信前ベースラインと異なる即時の拒否応答は、その場で拒否として扱う（タイムアウトまで無視しない）。
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    $settings.poll_interval_ms = 250
    function Write-KoseiLog {}
    function Invoke-KoseiClickStop {}
    $script:latestCalls = 0
    function Get-KoseiLatestResponseText { $script:latestCalls++; [pscustomobject]@{ text = '申し訳ございません。それに応答できませんでした。'; selectorIndex = 1 } }
    function Get-KoseiMainText { '' }
    function Get-KoseiCopilotGenerationState { [pscustomobject]@{ generating=$false; stop=$false; blocking='' } }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $r = Wait-KoseiCopilotReviewResponse -WsUrl 'ws://t/w' -Settings $settings -BaselineLength 0 -BaselineAssistantText 'PREVIOUS ANSWER' -TimeoutSeconds 30
    Assert-Case ($r.completedBy -eq 'copilot-refusal' -and [string]$r.refusalKind -eq 'refusal' -and $sw.Elapsed.TotalSeconds -lt 15) ("immediate refusal is detected with the pre-send baseline (" + $r.completedBy + ", " + [int]$sw.Elapsed.TotalSeconds + "s)")
}

# 待機側: ベースラインが読めなかった（$null）ときだけ従来どおり送信後に読む。'' は「前の回答なし」で読み直さない。
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    $script:logs = New-Object System.Collections.Generic.List[string]
    function Write-KoseiLog { param($Message, $Level) $script:logs.Add([string]$Message) }
    function Invoke-KoseiClickStop {}
    $script:latestCalls = 0
    function Get-KoseiLatestResponseText { $script:latestCalls++; [pscustomobject]@{ text = 'PREV'; selectorIndex = 1 } }
    foreach ($case in @('omitted','null','empty')) {
        $script:logs.Clear(); $script:latestCalls = 0
        $splat = @{ WsUrl='ws://t/w'; Settings=$settings; BaselineLength=0; TimeoutSeconds=30; ShouldCancel={ $true } }
        if ($case -eq 'null') { $splat.BaselineAssistantText = $null }
        if ($case -eq 'empty') { $splat.BaselineAssistantText = '' }
        $r = Wait-KoseiCopilotReviewResponse @splat
        $start = @($script:logs | Where-Object { $_ -like '回答待機開始*' }) | Select-Object -First 1
        $expected = if ($case -eq 'empty') { 'baselineSource=pre-send' } else { 'baselineSource=post-send' }
        Assert-Case ($r.completedBy -eq 'cancelled' -and $start -like "*$expected*" -and $script:latestCalls -eq $(if ($case -eq 'empty') { 0 } else { 1 })) "baseline fallback ($case): $expected"
    }
}

# --- Enter 送信のフォールバック: キーは1回だけ。確定できなければ再送せずに止める ---
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    function Write-KoseiLog {}
    function Start-Sleep {}
    function Assert-KoseiPromptSendAllowed {}
    function Invoke-KoseiFocusChatInput { [pscustomobject]@{ ok=$true; kind='contenteditable' } }
    foreach ($case in @('cleared','stop-button','unconfirmed','key-timeout')) {
        $script:keyDowns = 0; $script:lenReads = 0
        function Invoke-KoseiCdpMethod {
            param($WebSocketUrl, $Method, $Params, $TimeoutSeconds)
            if ($Method -ne 'Input.dispatchKeyEvent') { throw "unexpected $Method" }
            if ($Params.type -eq 'keyDown') { $script:keyDowns++; if ($case -eq 'key-timeout') { throw 'CDP応答タイムアウト（15秒）: Input.dispatchKeyEvent' } }
        }
        function Get-KoseiChatInputTextLength { $script:lenReads++; if ($script:lenReads -eq 1) { return 120 }; if ($case -in @('cleared','key-timeout')) { return 0 }; return 120 }
        function Get-KoseiCopilotGenerationState { [pscustomobject]@{ generating = ($case -eq 'stop-button'); stop = ($case -eq 'stop-button'); blocking = '' } }
        $result = $null; $kind = ''
        try { $result = Invoke-KoseiEnterSendOnce -WsUrl 'ws://t/w' -Settings $settings -ConfirmSeconds 2 } catch { $kind = [string]$_.Exception.Data['KoseiFailureKind'] }
        switch ($case) {
            'cleared' { Assert-Case ($script:keyDowns -eq 1 -and $result.confirmedBy -eq 'enter-input-cleared') 'Enter fallback: confirmed by cleared input, one key press' }
            'stop-button' { Assert-Case ($script:keyDowns -eq 1 -and $result.confirmedBy -eq 'enter-stop-button') 'Enter fallback: confirmed by stop button, one key press' }
            'unconfirmed' { Assert-Case ($script:keyDowns -eq 1 -and $kind -eq 'send_unconfirmed') 'Enter fallback: unconfirmed send stops without a second key press' }
            'key-timeout' { Assert-Case ($script:keyDowns -eq 1 -and $result.confirmedBy -eq 'enter-input-cleared') 'Enter fallback: CDP timeout is not retried; verification decides' }
        }
    }
}

# --- 準備ゲート: セキュリティ確認ダイアログは自動突破せず、種別付きで止める ---
& {
    . (Join-Path $src 'CopilotClient.ps1')
    . (Join-Path $src 'Settings.ps1')
    $settings = Get-KoseiDefaultSettings
    function Write-KoseiLog {}
    function Start-Sleep {}
    $script:polls = 0
    function Get-KoseiCopilotScreenState { $script:polls++; [pscustomobject]@{ ready=$false; signin_required=$false; blocking='security_check_required'; blockingLabel='Security check required'; surface='chat'; editorExists=$true } }
    $gate = Wait-KoseiCopilotScreenReady -WsUrl 'ws://t/w' -Settings $settings -TimeoutSeconds 10
    Assert-Case (-not $gate.ok -and $gate.blocked -eq 'security_check_required' -and $script:polls -eq 3) "security check is reported after 3 consecutive polls ($($script:polls))"
    $kind = ''
    try { Assert-KoseiScreenGateOk -Gate $gate } catch { $kind = [string]$_.Exception.Data['KoseiFailureKind'] }
    Assert-Case ($kind -eq 'security_check_required') 'blocked gate throws a typed failure'
    $plain = $null
    try { Assert-KoseiScreenGateOk -Gate ([pscustomobject]@{ ok=$false; message='not ready' }) } catch { $plain = $_ }
    Assert-Case ($null -ne $plain -and $plain.Exception.Message -eq 'not ready' -and -not $plain.Exception.Data.Contains('KoseiFailureKind')) 'other gate failures keep the plain message'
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
