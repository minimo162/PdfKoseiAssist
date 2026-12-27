function Get-BridgeEndpoint {
    $lines=(Read-BridgeText ([IO.Path]::Combine($Options.Profile,'DevToolsActivePort'))) -split '\r?\n'
    if ($lines.Length -lt 2 -or $lines[0] -notmatch '^\d{1,5}$' -or [int]$lines[0] -lt 1 -or [int]$lines[0] -gt 65535 -or
        $lines[1] -notmatch '^/devtools/browser/[a-zA-Z0-9-]+$') { throw 'cdp_disconnected' }
    @{Port=[int]$lines[0];Path=$lines[1]}
}

function Connect-BridgeSocket($Port,$Path,[int]$TimeoutMs=5000) {
    $socket=[Net.WebSockets.ClientWebSocket]::new()
    $socket.Options.Proxy=$null
    $cancel=[Threading.CancellationTokenSource]::new($TimeoutMs)
    try {
        $null=$socket.ConnectAsync([uri]"ws://127.0.0.1:$Port$Path",$cancel.Token).GetAwaiter().GetResult()
        $socket
    } catch { $socket.Dispose();throw 'cdp_disconnected' }
    finally { $cancel.Dispose() }
}

function Invoke-BridgeBrowserCdp($Method,$Parameters) {
    $browser=$session.Browser
    [Threading.Monitor]::Enter($browser)
    try {
        if (!$browser.Socket -or $browser.Socket.State -ne 'Open') {
            if ($browser.Socket) { $browser.Socket.Dispose() }
            $endpoint=Get-BridgeEndpoint
            $browser.Socket=Connect-BridgeSocket $endpoint.Port $endpoint.Path
        }
        Send-BridgeCdpCommand $browser $Method $Parameters
    } finally { [Threading.Monitor]::Exit($browser) }
}

$bridgeReadingResponse=$false
function Invoke-BridgeCdp($Method,[hashtable]$Parameters) {
    if ($Method -match '^(Browser|Target)\.') { return Invoke-BridgeBrowserCdp $Method $Parameters }
    [Threading.Monitor]::Enter($session)
    try {
        if ($session['Target'] -and (!$session.Socket -or $session.Socket.State -ne 'Open')) {
            if ($bridgeReadingResponse) { throw (New-BridgeFailure cdp_disconnected socket_not_open) }
            Connect-BridgeTab
        }
        # つなぎ直しの間に取り消されていれば、画面を動かす命令を出さない。
        if ($Parameters['userGesture']) { Assert-BridgeActive $context }
        Send-BridgeCdpCommand $session $Method $Parameters
    } finally { [Threading.Monitor]::Exit($session) }
}

function Send-BridgeCdpCommand($wire,$Method,$Parameters) {
    $wire.Sequence++
    $command=@{id=$wire.Sequence;method=$Method;params=$Parameters}
    $msg=ConvertTo-Json -InputObject $command -Depth 16 -Compress
    $timeout=20000
    if ($wire['Deadline']) {
        $remaining=($wire.Deadline-[datetime]::UtcNow).TotalMilliseconds
        if ($remaining -le 0) { throw 'timeout' }
        $timeout=[int][Math]::Ceiling([Math]::Min(20000.0,$remaining))
    }
    $cancel=[Threading.CancellationTokenSource]::new($timeout)
    $memory=[IO.MemoryStream]::new()
    try {
        $bytes=[Text.Encoding]::UTF8.GetBytes($msg)
        $null=$wire.Socket.SendAsync([ArraySegment[byte]]::new($bytes),'Text',$true,$cancel.Token).GetAwaiter().GetResult()
        $part=[ArraySegment[byte]]::new([byte[]]::new(65536))
        while ($true) {
            $memory.SetLength(0)
            do {
                $read=$wire.Socket.ReceiveAsync($part,$cancel.Token).GetAwaiter().GetResult()
                if ($read.MessageType -eq 'Close') { throw (New-BridgeFailure cdp_disconnected ws_closed) }
                if ($memory.Length+$read.Count -gt 64MB) { throw (New-BridgeFailure cdp_disconnected message_too_large) }
                $memory.Write($part.Array,0,$read.Count)
            } until ($read.EndOfMessage)
            $response=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($memory.ToArray()))
            if (!$response.PSObject.Properties['id']) {
                if ($response.PSObject.Properties['method']) {
                    if ($wire.Events.Count -ge 256) { $wire.Events.RemoveAt(0) }
                    $wire.Events.Add($response)
                }
                continue
            }
            if ($response.id -ne $wire.Sequence) { continue }
            if ($response.PSObject.Properties['error'] -or $response.result.PSObject.Properties['exceptionDetails']) { throw 'cdp_error' }
            return $response.result
        }
    } catch {
        if ($_.Exception.Data['BridgeSubreason']) { throw }
        if ($wire.Socket -is [Net.WebSockets.ClientWebSocket]) {
            if ($cancel.IsCancellationRequested) { throw (New-BridgeFailure cdp_disconnected cdp_timeout) }
            if ($wire.Socket.State -ne 'Open') { throw (New-BridgeFailure cdp_disconnected ws_closed) }
        }
        throw
    } finally { $memory.Dispose(); $cancel.Dispose() }
}

function Clear-BridgeCdpEvent([string]$Method) {
    for ($i=$session.Events.Count-1; $i -ge 0; $i--) {
        if ($session.Events[$i].method -ceq $Method) { $session.Events.RemoveAt($i) }
    }
}

function Receive-BridgeCdpEvent($Wire,[string]$Method) {
    [Threading.Monitor]::Enter($Wire)
    try {
        for ($i=0; $i -lt $Wire.Events.Count; $i++) {
            $event=$Wire.Events[$i]
            if ($event.method -ceq $Method) {
                $Wire.Events.RemoveAt($i)
                return $event.params
            }
        }
    } finally { [Threading.Monitor]::Exit($Wire) }
}

function Wait-BridgeCdpEvent([string]$Method,[int]$TimeoutMs) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        Assert-BridgeActive $context
        $params=Receive-BridgeCdpEvent $session $Method
        if ($null -ne $params) { return $params }
        $remaining=$TimeoutMs-$timer.ElapsedMilliseconds
        if ($remaining -le 0) { return $null }
        Start-Sleep -Milliseconds ([Math]::Min(150,[int]$remaining))
        Assert-BridgeActive $context
        $null=Invoke-BridgeCdp Runtime.evaluate @{expression='0';returnByValue=$true}
    }
}

function Get-BridgePageOrigin([switch]$InitialWait) {
    $result=Invoke-BridgeCdp Runtime.evaluate @{expression='location.href';returnByValue=$true}
    if ($InitialWait -and $result.result.value -ceq 'about:blank') { throw 'signin_required' }
    Get-BridgeOrigin $result.result.value
}

$bridgeDomNames='all,visible,label,buttons,editor,composer,composerReady,lexicalState,inputDiag,chipSel,fresh,model,selectedModel,selectModel,recoverModel,clearImplicitModel,hasLimitBanner,markStaleBanners,clearStaleBanners,uploadInput,ensureAuto,plusButton,chooserProbe,plusPoint,fallbackInput,uploadSel,uploadItem,markInputs,newFileInput,resetInlineAttachments,markInlineAttachments,trayScope,tray,trayReport,residualError,latest,revealCode,promptBody,promptText,lexicalText,inputLength,sendButton,sendState'

function Get-BridgeDomScript {
    'globalThis.__copilotBridgeDom=()=>{'+$session.Dom+";return {$bridgeDomNames};};"
}

function Invoke-BridgePage([string]$Script,[hashtable]$Data=@{},[switch]$Node,[switch]$UserGesture,[switch]$InitialWait) {
    if ($UserGesture) { $session.Origin=Get-BridgePageOrigin }
    $Data=$Data.Clone()
    $Data.selected=$session['Selected']
    $Data.implicit=[bool]$session['ImplicitModel']
    $Data.agent=[bool]$session['Agent']
    $origins=ConvertTo-Json -InputObject @($BridgeOrigins) -Compress
    $argsJson=ConvertTo-Json -InputObject $Data -Depth 8 -Compress
    $originMismatch='copilot-bridge:untrusted-origin'
    $guard="if(!$origins.includes(location.origin))return '$originMismatch';"
    $expression="(()=>{$guard if(typeof globalThis.__copilotBridgeDom!=='function')return 'copilot-bridge:dom-missing';const data=$argsJson;const {$bridgeDomNames}=globalThis.__copilotBridgeDom();"+$Script+'})()'
    $params=@{expression=$expression;returnByValue=(!$Node);awaitPromise=$true;userGesture=$UserGesture.IsPresent}
    $retried=$false
    $injected=$false
    while ($true) {
        # 場所の確認や補助関数の読み直しに時間がかかった間の取り消しを、送信などの操作の直前で受ける。
        if ($UserGesture) { Assert-BridgeActive $context }
        $reply=Invoke-BridgeCdp Runtime.evaluate $params
        if ($reply.result.type -cne 'string') { break }
        if ($reply.result.value -ceq $originMismatch) {
            $session.Origin=Get-BridgePageOrigin -InitialWait:$InitialWait
            if ($retried -or $session.Origin -notin $BridgeOrigins) { throw 'untrusted_origin' }
            $retried=$true
            $injected=$false
            continue
        }
        if ($reply.result.value -cne 'copilot-bridge:dom-missing') { break }
        if ($injected) { throw 'cdp_error' }
        $null=Invoke-BridgeCdp Runtime.evaluate @{expression=("(()=>{$guard"+(Get-BridgeDomScript)+'})()')}
        $injected=$true
    }
    if ($Node) {
        if (!$reply.result.PSObject.Properties['objectId']) { throw (New-BridgeFailure upload_failed input_not_found) }
        return $reply.result.objectId
    }
    if (!$reply.result.PSObject.Properties['value'] -or $null -eq $reply.result.value) { throw 'cdp_error' }
    $reply.result.value
}

function Get-BridgeSigninStatus([switch]$InitialWait) {
    $status=Invoke-BridgePage -InitialWait:$InitialWait 'return {origin:location.origin,ready:!!editor&&composerReady(),signin:!!document.querySelector("#unauth-prompt-input,input[type=password]")||buttons.some(b=>/^(Sign in|サインイン)$/i.test(label(b)))};'
    $session.Origin=Get-BridgeOrigin $status.origin
    $status
}

function Update-BridgeTaskbar {
    # 表示の調整だけに失敗しても、会話やサインインは継続する。
    try { $null=$Options.Group.UpdateTaskbar($session.Browser.Child) }
    catch { Write-Verbose 'Taskbar update skipped' }
}

function Show-BridgeWindow {
    New-BridgeTab
    $null=Invoke-BridgeBrowserCdp Browser.setWindowBounds @{windowId=$session.WindowId;bounds=@{left=100;top=100}}
    Update-BridgeTaskbar
    $null=Invoke-BridgeCdp Page.bringToFront @{}
    Open-BridgePage $BridgeChatUrl
}

function Hide-BridgeWindow {
    if ($session['WindowId']) {
        $null=Invoke-BridgeBrowserCdp Browser.setWindowBounds @{windowId=$session.WindowId;bounds=@{left=-32000;top=-32000}}
        Update-BridgeTaskbar
    }
}

function Wait-BridgePage {
    $ssoStart=$null
    do {
        Assert-BridgeActive $context
        try {
            $status=Get-BridgeSigninStatus -InitialWait
            if ($status.signin) { throw 'signin_required' }
            if ($status.ready) { return }
        } catch {
            if ($_.Exception.Message -eq 'cdp_error') {
                # Navigation can destroy the execution context even during the URL probe.
                try { $null=Get-BridgePageOrigin -InitialWait }
                catch { if ($_.Exception.Message -notin 'signin_required','cdp_error') { throw } }
            } elseif ($_.Exception.Message -ne 'signin_required') { throw }
            if (!$ssoStart) { $ssoStart=[datetime]::UtcNow }
            if (([datetime]::UtcNow-$ssoStart).TotalSeconds -ge 8) { throw }
        }
        Start-Sleep -Milliseconds 200
    } while ($true)
}

function Start-Warmup {
    $browser=$session.Browser
    $binary=@($env:ProgramFiles,${env:ProgramFiles(x86)},$env:LOCALAPPDATA) |
        Where-Object { $_ } | ForEach-Object { [IO.Path]::Combine($_,'Microsoft\Edge\Application\msedge.exe') } |
        Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
    if (!$binary) { throw 'edge_missing' }
    $Shared.ProfileLock='waiting'
    try { Enter-BridgeEdgeProfile $Options.Profile $context }
    catch { $Shared.ProfileLock='free'; throw }
    $Shared.ProfileLock='held'
    try {
        $file=[IO.Path]::Combine($Options.Profile,'DevToolsActivePort')
        $before=[IO.File]::GetLastWriteTimeUtc($file)
        # 見えないページの優先度を下げさせない。下がると、CPU が混んだときに応答が十数秒止まって接続が切れる。
        $arguments='--user-data-dir="{0}" --remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --no-first-run --no-default-browser-check --disable-background-mode --hide-crash-restore-bubble --disable-extensions --disable-sync --disable-renderer-backgrounding --window-position=-32000,-32000 --window-size=1280,900 about:blank' -f $Options.Profile.TrimEnd('\')
        $browser.Child=$Options.Group.Start($binary,$arguments)
        do {
            Assert-BridgeActive $context
            if ($browser.Child.HasExited) { throw 'profile_in_use' }
            Start-Sleep -Milliseconds 100
            if ([IO.File]::GetLastWriteTimeUtc($file) -eq $before) { continue }
            try { $endpoint=Get-BridgeEndpoint; break }
            catch { if ($_.Exception.Message -ne 'cdp_disconnected') { throw } }
        } while ($true)
        $browser.Socket=Connect-BridgeSocket $endpoint.Port $endpoint.Path
        Update-BridgeTaskbar
    } catch {
        try { Dispose }
        catch { Write-Warning 'Edge cleanup failed' }
        throw
    }
}

# Group を渡すと、本体の後に残る補助プロセスも含めて、いなくなるまで待つ。
function Stop-BridgeBrowser($Browser,[int]$TimeoutMs=15000,$Group=$null) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $killed=$false
    try {
        if ($Browser.Child -and !$Browser.Child.HasExited) {
            if ($Browser.Socket) {
                $Browser.Deadline=[datetime]::UtcNow.AddMilliseconds($TimeoutMs)
                try {
                    if ($Browser.Socket.State -ne 'Open') {
                        $Browser.Socket.Dispose()
                        $endpoint=Get-BridgeEndpoint
                        $Browser.Socket=Connect-BridgeSocket $endpoint.Port $endpoint.Path 1000
                    }
                    $null=Send-BridgeCdpCommand $Browser Browser.close @{}
                } catch { Write-Verbose 'Browser close reply unavailable' }
                $left=[Math]::Max(0,$TimeoutMs-$timer.ElapsedMilliseconds)
                $null=$Browser.Child.WaitForExit([int]$left)
            }
            if (!$Browser.Child.HasExited) {
                $killed=$true
                try { $Browser.Child.Kill() } catch { if (!$Browser.Child.HasExited) { throw } }
                $null=$Browser.Child.WaitForExit(2000)
            }
        }
        if ($Group -and $Group.PSObject.Methods['WaitForExit']) {
            $left=if ($killed) { 0 } else { [Math]::Max(3000,$TimeoutMs-$timer.ElapsedMilliseconds) }
            if (!$Group.WaitForExit([int]$left) -and !$Group.Terminate(5000)) { Write-Warning 'Edge processes remain' }
        }
    } finally {
        try { if ($Browser.Socket) { $Browser.Socket.Dispose() } }
        finally {
            if ($Browser.Child) { $Browser.Child.Dispose() }
            $Browser.Child=$Browser.Socket=$null
            $Browser.Remove('Deadline')
        }
    }
}

function Dispose {
    try { Stop-BridgeBrowser $session.Browser -Group $Options['Group'] }
    finally {
        Exit-BridgeEdgeProfile $Options.Profile
        $Shared.ProfileLock='free'
    }
}

function Close-BridgeTab {
    if (!$session.Target) { return }
    try { $null=Invoke-BridgeBrowserCdp Target.closeTarget @{targetId=$session.Target} }
    catch { $Shared.State='error' }
    finally {
        if ($session['Socket']) {
            try { $session.Socket.Dispose() } catch { $Shared.State='error' }
        }
        $session.Socket=$session.Target=$session.WindowId=$session.ConversationUrl=$null
        $session.Events.Clear()
    }
}

function Initialize-BridgeSocket($Port) {
    $session.Sequence=0
    $session.Events.Clear()
    $session.Socket=Connect-BridgeSocket $Port "/devtools/page/$($session.Target)"
    $null=Send-BridgeCdpCommand $session Emulation.setFocusEmulationEnabled @{enabled=$true}
    try { $null=Send-BridgeCdpCommand $session Page.setWebLifecycleState @{state='active'} }
    catch { # Older Edge versions may not support lifecycle control.
    }
    if ($session['Dom']) {
        $null=Send-BridgeCdpCommand $session Page.addScriptToEvaluateOnNewDocument @{source=(Get-BridgeDomScript)}
    }
}

function New-BridgeTab {
    $session.Target=(Invoke-BridgeBrowserCdp Target.createTarget @{url='about:blank';newWindow=$true;background=$true}).targetId
    try {
        Update-BridgeTaskbar
        $session.WindowId=(Invoke-BridgeBrowserCdp Browser.getWindowForTarget @{targetId=$session.Target}).windowId
        $null=Invoke-BridgeBrowserCdp Browser.setWindowBounds @{windowId=$session.WindowId;bounds=@{windowState='normal'}}
        $offset=-32000+48*$Slot.Index
        $null=Invoke-BridgeBrowserCdp Browser.setWindowBounds @{windowId=$session.WindowId;bounds=@{
            left=$offset;top=$offset;width=1280;height=900
        }}
        Update-BridgeTaskbar
        Initialize-BridgeSocket (Get-BridgeEndpoint).Port
    } catch {
        Close-BridgeTab
        throw
    }
}

function Test-BridgeTabPresent($Endpoint) {
    $request=[Net.HttpWebRequest]::Create("http://127.0.0.1:$($endpoint.Port)/json/list")
    $request.Proxy=$null
    $request.AllowAutoRedirect=$false
    $request.Timeout=$request.ReadWriteTimeout=5000
    try {
        $response=$request.GetResponse()
        try {
            $reader=[IO.StreamReader]::new($response.GetResponseStream())
            try {
                $body=$reader.ReadToEnd()
                if (!$body.TrimStart().StartsWith('[')) { throw 'cdp_disconnected' }
                $targets=ConvertFrom-Json -InputObject $body
            }
            finally { $reader.Dispose() }
        } finally { $response.Dispose() }
        foreach ($target in $targets) {
            if ($target.type -eq 'page' -and $target.id -ceq $session.Target) { return $true }
        }
        return $false
    } catch { throw (New-BridgeFailure cdp_disconnected endpoint_unreadable) }
}

function Restore-BridgeTabSocket {
    [Threading.Monitor]::Enter($session)
    try {
        if (!$session['Target']) { throw (New-BridgeFailure cdp_disconnected tab_absent) }
        if ($session['Socket']) { $session.Socket.Dispose();$session.Socket=$null }
        try { $endpoint=Get-BridgeEndpoint }
        catch { throw (New-BridgeFailure cdp_disconnected endpoint_unreadable) }
        if (!(Test-BridgeTabPresent $endpoint)) { throw (New-BridgeFailure cdp_disconnected tab_absent) }
        Assert-BridgeActive $context
        try { Initialize-BridgeSocket $endpoint.Port }
        catch {
            if ($session.Socket) { $session.Socket.Dispose();$session.Socket=$null }
            if ($_.Exception.Data['BridgeSubreason']) { throw }
            throw (New-BridgeFailure cdp_disconnected socket_connect_failed)
        }
        if ($session['Agent']) { $session.Origin=Assert-BridgeAgentPage }
    } finally { [Threading.Monitor]::Exit($session) }
}

function Connect-BridgeTab {
    if ($session['Socket']) { $session.Socket.Dispose();$session.Socket=$null }
    $endpoint=Get-BridgeEndpoint
    if (Test-BridgeTabPresent $endpoint) {
        Initialize-BridgeSocket $endpoint.Port
        if ($session['Agent']) { $session.Origin=Assert-BridgeAgentPage }
        return
    }
    if (!$session['Dom']) { throw 'cdp_disconnected' }
    New-BridgeTab
    if ($session['Agent']) { Open-BridgeAgentPage $session.InitialUrl }
    elseif ($session['ConversationUrl']) { Resume-BridgeConversation $session.ConversationUrl }
    else {
        Open-BridgePage $BridgeChatUrl
        Wait-BridgePage
    }
}

function Open-BridgePage($Url) {
    $null=Invoke-BridgeCdp Page.navigate @{url=$Url}
    do {
        Assert-BridgeActive $context
        Start-Sleep -Milliseconds 100
        $url=(Invoke-BridgeCdp Runtime.evaluate @{expression='location.href';returnByValue=$true}).result.value
    } while ($url -eq 'about:blank')
}

function Resume-BridgeConversation($Url) {
    $session.ResumePending=$Url
    Open-BridgePage $Url
    do {
        Assert-BridgeActive $context
        $actual=(Invoke-BridgeCdp Runtime.evaluate @{expression='location.href';returnByValue=$true}).result.value
        try {
            if ((Get-BridgeConversationUrl $actual) -ceq $Url) { break }
        } catch { if ($_.Exception.Message -ne 'invalid_resume') { throw } }
        Start-Sleep -Milliseconds 150
    } while ($true)
    Wait-BridgePage
    Save-BridgeConversation $actual
    $session.Remove('ResumePending')
}

function Assert-BridgeAgentPage {
    $actual=(Invoke-BridgeCdp Runtime.evaluate @{expression='location.href';returnByValue=$true}).result.value
    Assert-BridgeAgentLanding $session.InitialUrl $actual
}

function Open-BridgeAgentPage($Url) {
    Open-BridgePage $Url
    Wait-BridgePage
    $session.Origin=Assert-BridgeAgentPage
}

function Open-AgentChat($Url,[switch]$SkipAuto) {
    Close-BridgeTab
    New-BridgeTab
    $session.Selected='Auto'
    Open-BridgeAgentPage $Url
    if (!$SkipAuto) { Select-BridgeModel Auto }
}

$bridgeNewChatScript='const b=buttons.find(n=>n.dataset.testid==="new-chat-button"||/^(New chat|新しいチャット)/i.test(label(n)));if(b)b.click();return !!b;'
$bridgeTabMaxTurns=50

# 発言も回答も下書きも添付もなく、前の回答のエラーも残っていない、入力できる新しいチャットか。
function Test-BridgeChatReset {
    try { Invoke-BridgePage 'return fresh()&&composerReady()&&!residualError()&&!/^\/chat\/conversation\/[^/]/.test(location.pathname)&&clearStaleBanners();' }
    catch {
        # 画面の切り替わりの途中では、評価の場所が消えることがある。
        if ($_.Exception.Message -cne 'cdp_error') { throw }
        $false
    }
}

function Wait-BridgeChatReset([datetime]$Until) {
    $clear=0
    for ($poll=0;[datetime]::UtcNow -lt $Until;$poll++) {
        Assert-BridgeActive $context
        # 描き直しの一瞬だけ空に見えた画面を、戻ったと数えない。
        if (Test-BridgeChatReset) { $clear++ } else { $clear=0 }
        if ($clear -ge 2) { return $true }
        Start-Sleep -Milliseconds (Get-BridgeBackoffMs $poll)
    }
    $false
}

# 終わった会話のタブを、閉じずに新しいチャットへ戻す。同じタブを使い続けられるときは $true。
# 時間切れ、切断、想定外の場所では、そのタブを残さずに閉じて作り直し、$false を返す。
function Reset-BridgeChatTab {
    $kept=$false
    if ($session['Target'] -and $session['Socket'] -and $session.Socket.State -eq 'Open' -and !$session['Agent'] -and
        [int]$session['TabTurns'] -lt $bridgeTabMaxTurns) {
        $clock=$context.Clock
        $now=[datetime]::UtcNow
        $limit=$now.AddSeconds(6)
        $context.Clock=@{Last=$now;End=$limit}
        $session.Deadline=$limit
        # つなぎ直しの処理に、気づかないうちに別のタブを作らせない。
        $bridgeReadingResponse=$true
        try {
            $session.Origin=Get-BridgePageOrigin
            $kept=Test-BridgeChatReset
            if (!$kept) {
                if (Invoke-BridgePage $bridgeNewChatScript) { $kept=Wait-BridgeChatReset $now.AddSeconds(2) }
                if (!$kept) {
                    $null=Invoke-BridgeCdp Page.navigate @{url=$BridgeChatUrl}
                    $kept=Wait-BridgeChatReset $limit
                }
                if ($kept) { $session.Origin=Get-BridgePageOrigin }
            }
        } catch {
            $kept=$false
            if ($context.Shared.Exit) { throw 'cancelled' }
        } finally {
            $session.Remove('Deadline')
            $context.Clock=$clock
            $bridgeReadingResponse=$false
        }
    }
    foreach ($key in 'ResumePending','FailedLinks','PartialArtifacts') { $session.Remove($key) }
    if (!$kept) {
        $null=Open-NewChat
        return $false
    }
    $session.ConversationUrl=$null
    $session.Selected='Auto'
    $true
}

function Open-NewChat {
    Close-BridgeTab
    New-BridgeTab
    $session.Selected='Auto'
    Open-BridgePage $BridgeChatUrl
    Wait-BridgePage
    if (!(Invoke-BridgePage 'return fresh();')) {
        $null=Invoke-BridgePage $bridgeNewChatScript
        while (!(Invoke-BridgePage 'return fresh();')) { Assert-BridgeActive $context; Start-Sleep -Milliseconds 150 }
    }
    $model=Get-BridgePreferredModel
    if ($model -cne 'Auto') {
        try { Select-BridgeModel $model; return }
        catch {
            if ($_.Exception.Message -eq 'model_limit') { Set-BridgeModelLimited $model -LimitScope $_.Exception.Data['limitScope'] }
            elseif ($_.Exception.Message -ne 'model_unavailable') { throw }
        }
    }
    Select-BridgeModel Auto -Discover:(!$Shared.ModelsScanned)
}

function Select-BridgeModel($Name,[switch]$Discover,[switch]$ForceScan) {
    $session.Selected=$Name
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $scanned=!$Discover
    $retryScan=$false
    $elapsedMs=0
    $poll=0
    do {
        Assert-BridgeActive $context
        $previousMs=$elapsedMs
        $elapsedMs=$timer.ElapsedMilliseconds
        $step=Invoke-BridgePage 'return selectModel(data.selected,data.scan,data.poll,data.elapsedMs,data.force,data.previousMs,data.implicit,data.agent);' @{
            scan=(!$scanned);force=($ForceScan.IsPresent -or $retryScan);poll=$poll;elapsedMs=$elapsedMs;previousMs=$previousMs
        } -UserGesture
        $reason=if ($step.PSObject.Properties['reason']) { $step.reason }
        if ($reason -ceq 'menu_incomplete_timeout') { $retryScan=$true }
        if ($step.state -eq 'ready' -and $step.PSObject.Properties['skip'] -and $step.skip) {
            if ($ForceScan) { throw 'model_unavailable' }
            if ($session['Agent']) { return }
            [Threading.Monitor]::Enter($Shared.SyncRoot)
            try {
                if (!$Shared.ModelsScanned) { $Shared.Models=@('Auto') }
            } finally { [Threading.Monitor]::Exit($Shared.SyncRoot) }
            return
        }
        if ($step.names.Count) {
            if ($session['Agent']) {
                $session.Models=@($step.names)
                $session.ModelsScanned=$true
            } else {
                [Threading.Monitor]::Enter($Shared.SyncRoot)
                try {
                    $Shared.Models=@($step.names)
                    $Shared.ModelsScanned=$true
                } finally { [Threading.Monitor]::Exit($Shared.SyncRoot) }
            }
            $scanned=$true
        }
        if ($step.state -eq 'ready' -and ($scanned -or $reason -ceq 'menu_incomplete_timeout')) { return }
        if ($step.state -eq 'limited') { throw (New-BridgeLimitFailure $step) }
        if ($step.state -eq 'unavailable') { throw (New-BridgeFailure model_unavailable $reason) }
        $poll++
        Start-Sleep -Milliseconds 50
    } while ($timer.ElapsedMilliseconds -lt 25000)
    throw (New-BridgeFailure model_unavailable menu_incomplete_timeout)
}

function Stop-Running {
    $context=@{Shared=$context.Shared;Job=$null;Clock=$context.Clock}
    $session.Deadline=$context.Clock.End
    try {
        Stop-BridgeGeneration
        while (!(Invoke-BridgePage 'return !!editor&&!sendState().busy;')) {
            Assert-BridgeActive $context
            Start-Sleep -Milliseconds 150
        }
    } finally { $session.Remove('Deadline') }
}

function Stop-BridgeGeneration {
    try {
        $null=Invoke-BridgePage 'const stop=buttons.find(b=>/^(停止|生成を停止|応答を停止|Stop|Stop generating|Stop responding)$/i.test(label(b)));if(stop)stop.click();return !!stop;'
    } finally {
        try {
            foreach ($type in 'keyDown','keyUp') {
                $null=Invoke-BridgeCdp Input.dispatchKeyEvent @{type=$type;key='Escape';code='Escape';windowsVirtualKeyCode=27}
            }
        } finally { $null=Invoke-BridgeCdp Page.stopLoading @{} }
    }
}
