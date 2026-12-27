. "$PSScriptRoot\BridgeCdp.ps1"
. "$PSScriptRoot\BridgeAttach.ps1"
. "$PSScriptRoot\BridgeDownload.ps1"

$BridgeInputTiming=@{HydrateMs=5000;LexicalMs=3000;FocusMs=2000;ModelMs=4500;GrowthMs=1000;InsertMs=8000;InlineMs=2000}

function New-BridgeInputFailure($Subreason,$Stage,$Page,$Extra) {
    $detail=ConvertTo-BridgeFailureDetail $Subreason $Page
    $detail.stage=$Stage
    foreach ($key in $Extra.Keys) { $detail[$key]=$Extra[$key] }
    New-BridgeFailure input_failed $Subreason $detail
}

# Retry the entire guarded operation so each attempt sees a fresh DOM and origin.
function Invoke-BridgeModelPage($Script,$Data=@{},$Stage='focus',$Info=@{}) {
    $modelStart=$null
    $modelPoll=0
    $modelPrevMs=0
    $argsData=$Data.Clone()
    $argsData.attachCount=[int]$Info['attachCount']
    while ($true) {
        Assert-BridgeActive $context
        $argsData.modelPoll=$modelPoll
        $argsData.modelPrevMs=$modelPrevMs
        $argsData.modelElapsedMs=if ($modelStart) { $modelStart.ElapsedMilliseconds } else { 0 }
        $page=Invoke-BridgePage -UserGesture -Data $argsData -Script $Script
        if ($null -eq $page -or !$page.PSObject.Properties['state'] -or $page.state -cne 'model') { return $page }
        if (!$modelStart) { $modelStart=[Diagnostics.Stopwatch]::StartNew() }
        # ここはまだ送信前。次の候補で続けるときに、入れかけの本文を残さない。
        if ($page.modelError -cin 'limited','unavailable') { $session.ResetInput=$true }
        if ($page.modelError -ceq 'limited') { throw (New-BridgeLimitFailure $page) }
        if ($page.modelError -ceq 'unavailable') { throw (New-BridgeFailure model_unavailable $page.modelReason) }
        if ($modelStart.ElapsedMilliseconds -ge $BridgeInputTiming.ModelMs) {
            $Info.elapsedMs=$modelStart.ElapsedMilliseconds
            $session.ResetInput=$true
            throw (New-BridgeInputFailure model_not_selected $Stage $page $Info)
        }
        $modelPrevMs=$argsData.modelElapsedMs
        $modelPoll++
        $Info.attempts=[int]$Info['attempts']+1
        Start-Sleep -Milliseconds 100
    }
}

function Add-BridgePromptPart($Part,$PartIndex=1,$PartCount=1,$AttachCount=0) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $info=@{partIndex=$PartIndex;partCount=$PartCount;partLen=$Part.Length;attachCount=$AttachCount;forced=$false;attempts=0}
    $focusStart=$null
    $lexicalStart=$null
    while ($true) {
        Assert-BridgeActive $context
        $info.attempts++
        $attempt=$info.attempts
        $focus=Invoke-BridgeModelPage -Info $info -Data @{part=$Part;force=$info.forced} -Script @'
const d=inputDiag(data.selected,data.implicit);
if(!d.composerReady)return {state:'hydrating',...d};
if(!d.lexicalReady&&!data.force)return {state:'lexical',...d};
if(!d.selectedModel)return recoverModel(data);
if(model?.getAttribute('aria-expanded')==='true')model.click();
editor.click();editor.focus();
const selection=getSelection();selection.selectAllChildren(editor);selection.collapseToEnd();
if(document.activeElement!==editor)return {state:'focus',...inputDiag(data.selected,data.implicit)};
return {state:'ok',...d,before:inputLength(),expected:lexicalText(data.part).length};
'@
        if ($attempt -ne $info.attempts) { $focusStart=$null }
        if ($null -eq $focus) { throw 'input_failed' }
        $info.elapsedMs=$timer.ElapsedMilliseconds
        if (!$focus.PSObject.Properties['state'] -or $focus.state -ceq 'ok') {
            if (!$focus.PSObject.Properties['before'] -or !$focus.PSObject.Properties['expected']) { throw 'input_failed' }
            break
        }
        if ($focus.state -ceq 'hydrating') {
            if ($info.elapsedMs -ge $BridgeInputTiming.HydrateMs) {
                throw (New-BridgeInputFailure composer_not_ready focus $focus $info)
            }
        } elseif ($focus.state -ceq 'lexical') {
            if ($null -eq $lexicalStart) { $lexicalStart=$info.elapsedMs }
            if ($info.elapsedMs-$lexicalStart -ge $BridgeInputTiming.LexicalMs) { $info.forced=$true; continue }
        } elseif ($focus.state -ceq 'focus') {
            if ($null -eq $focusStart) { $focusStart=$info.elapsedMs }
            if ($info.elapsedMs-$focusStart -ge $BridgeInputTiming.FocusMs) {
                throw (New-BridgeInputFailure focus_not_editor focus $focus $info)
            }
        } else { throw 'input_failed' }
        Start-Sleep -Milliseconds (Get-BridgeBackoffMs ($info.attempts-1))
    }
    Assert-BridgeActive $context
    $null=Invoke-BridgeCdp Input.insertText @{text=$Part}
    $timer.Restart()
    $info.before=$focus.before
    $info.expected=$focus.expected
    $info.fallbackUsed=$false
    $info.attempts=0
    $growthStart=0
    $growthPolls=0
    $focusStart=$null
    $stage='insert'
    $page=$focus
    while ($true) {
        Assert-BridgeActive $context
        $length=Invoke-BridgePage 'return inputLength();'
        $info.elapsedMs=$timer.ElapsedMilliseconds
        if ($length -lt 0) {
            $info.editorFound=$false
            throw (New-BridgeInputFailure editor_lost $stage $null $info)
        }
        $growth=$length-$focus.before
        if ($growth -ge $focus.expected*0.9) { return $info.forced }
        $info.length=$length
        $info.shrunk=$growth -lt 0
        $info.growth=if ($info.shrunk) { 0 } else { $growth }
        $info.lengthSame=$growth -eq 0
        if ($info.elapsedMs -ge $BridgeInputTiming.InsertMs) {
            throw (New-BridgeInputFailure growth_partial insert $page $info)
        }
        if ($info.elapsedMs-$growthStart -lt $BridgeInputTiming.GrowthMs) {
            Start-Sleep -Milliseconds (Get-BridgeBackoffMs $growthPolls)
            $growthPolls++
            continue
        }
        if ($info.fallbackUsed) { throw (New-BridgeInputFailure growth_after_fallback fallback $page $info) }
        if ($growth -ne 0) { throw (New-BridgeInputFailure growth_partial insert $page $info) }

        # Recheck length atomically with execCommand. Never replay partial input.
        Assert-BridgeActive $context
        $info.attempts++
        $attempt=$info.attempts
        $page=Invoke-BridgeModelPage -Stage fallback -Info $info -Data @{part=$Part;before=$focus.before} -Script @'
const d=inputDiag(data.selected,data.implicit);
if(!d.composerReady)return {state:'hydrating',...d};
if(!d.selectedModel)return recoverModel(data);
if(model?.getAttribute('aria-expanded')==='true')model.click();
editor.focus();
const selection=getSelection();selection.selectAllChildren(editor);selection.collapseToEnd();
if(document.activeElement!==editor)return {state:'focus',...inputDiag(data.selected,data.implicit)};
if(inputLength()!==data.before)return {state:'changed',...inputDiag(data.selected,data.implicit)};
const ok=document.execCommand('insertText',false,data.part);
return {state:ok?'ok':'exec',execOk:ok,...inputDiag(data.selected,data.implicit)};
'@
        $info.elapsedMs=$timer.ElapsedMilliseconds
        if ($attempt -ne $info.attempts) { $focusStart=$null }
        if ($page -is [bool] -and $page) { $state='ok' }
        elseif ($null -ne $page -and $page.PSObject.Properties['state']) { $state=$page.state }
        else { throw (New-BridgeInputFailure fallback_rejected fallback $page $info) }
        if ($state -ceq 'changed') { $info.lengthSame=$false; continue }
        if ($state -ceq 'ok') {
            $info.fallbackUsed=$true
            $stage='fallback'
            $growthStart=$info.elapsedMs
            $growthPolls=0
            continue
        }
        if ($state -ceq 'hydrating') {
            if ($info.elapsedMs -ge $BridgeInputTiming.HydrateMs) {
                throw (New-BridgeInputFailure fallback_not_ready fallback $page $info)
            }
        } elseif ($state -ceq 'focus') {
            if ($null -eq $focusStart) { $focusStart=$info.elapsedMs }
            if ($info.elapsedMs-$focusStart -ge $BridgeInputTiming.FocusMs) {
                throw (New-BridgeInputFailure fallback_rejected fallback $page $info)
            }
        } else {
            $info.fallbackUsed=$state -ceq 'exec'
            throw (New-BridgeInputFailure fallback_rejected fallback $page $info)
        }
        Start-Sleep -Milliseconds (Get-BridgeBackoffMs ($info.attempts-1))
    }
}

function Set-BridgeInlineAttachments($Action) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $attempts=0
    $script=if ($Action -eq 'reset') { 'return resetInlineAttachments();' } else { 'return markInlineAttachments();' }
    while ($true) {
        Assert-BridgeActive $context
        $attempts++
        if (Invoke-BridgePage -UserGesture -Script $script) { return }
        if ($timer.ElapsedMilliseconds -ge $BridgeInputTiming.InlineMs) {
            throw (New-BridgeInputFailure "inline_${Action}_failed" inline $null @{
                editorFound=$false;attempts=$attempts;elapsedMs=$timer.ElapsedMilliseconds})
        }
        Start-Sleep -Milliseconds (Get-BridgeBackoffMs ($attempts-1))
    }
}

function Wait-BridgeSent($Before,$Timer) {
    $polls=0
    while ($Timer.ElapsedMilliseconds -lt 5000) {
        Assert-BridgeActive $context
        $now=Invoke-BridgePage 'return sendState();'
        if ($Timer.ElapsedMilliseconds -gt 5000) { break }
        if (!$now.PSObject.Properties['users'] -or !$now.PSObject.Properties['busy'] -or !$now.PSObject.Properties['len']) { throw 'send_failed' }
        if ($now.users -gt $Before.users -or (!$Before.busy -and $now.busy) -or $now.len -eq 0) { return $true }
        Start-Sleep -Milliseconds ([Math]::Max(0,[Math]::Min((Get-BridgeBackoffMs $polls),5000-[int]$Timer.ElapsedMilliseconds)))
        $polls++
    }
    return $false
}

function Send-BridgePrompt($Request) {
    Assert-BridgeActive $context
    $session.Origin=Get-BridgePageOrigin
    if ($session['ResetInput']) {
        $cleared=Invoke-BridgePage -UserGesture -Script @'
if(!editor||sendState().busy)return inputDiag(data.selected,data.implicit);
if(inputLength()===0)return true;
editor.focus();
const selection=getSelection();
selection.selectAllChildren(editor);
return document.activeElement===editor&&document.execCommand('delete',false)&&inputLength()===0||inputDiag(data.selected,data.implicit);
'@
        if ($cleared -isnot [bool] -or !$cleared) { throw (New-BridgeInputFailure reset_failed reset $cleared @{}) }
        $session.ResetInput=$false
    }
    $clean=Invoke-BridgeModelPage -Script @'
if(!data.implicit||(data.selected&&data.selected!=='Auto'))clearImplicitModel();
if(!editor)return false;
if(!selectedModel(data.selected,data.implicit))return recoverModel(data);
if(model?.getAttribute('aria-expanded')==='true')model.click();
for(const chip of all(chipSel,composer)) {
    const remove=all('button,[role=button]',chip).find(b=>/remove|削除|取り消し/i.test(label(b)));
    if(remove)remove.click();
}
return true;
'@
    if (!$clean) { throw 'chat_not_ready' }
    $cleanup=[Diagnostics.Stopwatch]::StartNew()
    $polls=0
    while (!(Invoke-BridgePage 'return !!composer&&!all(chipSel,composer).some(visible);')) {
        Assert-BridgeActive $context
        if ($cleanup.ElapsedMilliseconds -ge 4000) { throw (New-BridgeFailure upload_failed cleanup_timeout) }
        Start-Sleep -Milliseconds (Get-BridgeBackoffMs $polls)
        $polls++
    }
    $remote=$false
    $names=@()
    $urls=@()
    $null=Invoke-BridgeCdp Emulation.setFocusEmulationEnabled @{enabled=$true}
    $timeouts=$Request.completion.timeouts
    $totalBytes=0L
    Set-BridgeInlineAttachments reset
    foreach ($file in $Request.files) {
        if ($file.plain) { continue }
        Assert-BridgeActive $context
        $null=Resolve-BridgeAttachments $Request.attachments $Request['allowPlainLinks'] $Request.maxAttachmentBytes
        $session.Origin=Get-BridgePageOrigin
        Add-BridgeAttachment $file.path $file.remote
        $remote=$remote -or $file.remote
        $pending=$names+@($file.name)
        $bytes=if ($file.remote) { 0 } else { [IO.FileInfo]::new($file.path).Length }
        $totalBytes+=$bytes
        $limit=Get-BridgeUploadLimitSec $bytes $timeouts.totalSec $timeouts['attachSec']
        if ($file.remote) {
            $urls+=$file.path
            $limit=[Math]::Min(90.0,[Math]::Min([double]$timeouts.totalSec,$limit))
        } else { $urls+='' }
        Wait-BridgeTray $pending $file.remote $names -Individual -LimitSec $limit -Urls $urls
        $names=$pending
    }
    $text=$Request.text
    Assert-BridgeActive $context
    Set-BridgeInlineAttachments mark
    $parts=@(Split-BridgePrompt $text)
    $forced=$false
    for ($i=0;$i -lt $parts.Count;$i++) {
        if (Add-BridgePromptPart $parts[$i] ($i+1) $parts.Count $names.Count) { $forced=$true }
    }
    if ($names.Count) { Wait-BridgeTray $names $remote $names -Urls $urls -LimitSec (Get-BridgeUploadLimitSec $totalBytes $timeouts.totalSec $timeouts['attachSec']) }
    $data=@{text=$text;verify=$Request.completion.verifyInput;names=$names;urls=$urls;remote=$remote;confirmed=$names}
    $prepare=@'
if(data.selected&&data.selected!=='Auto'&&hasLimitBanner())return {state:'model',modelError:'limited',limitScope:hasLimitBanner()};
const trayState=tray(data.names,data.remote,data.confirmed,false,data.urls);
if(trayState==='failed')return 'upload_failed';
if(!editor||trayState!=='done')return 'send_failed';
if(!selectedModel(data.selected,data.implicit))return recoverModel(data);
if(model?.getAttribute('aria-expanded')==='true')model.click();
if(data.before)editor.focus();
const state=sendState();
if(data.before){
    if(document.activeElement!==editor||state.users>data.before.users||(!data.before.busy&&state.busy)||state.len===0)return 'send_failed';
}
const expected=promptText(data.text);
const body=promptBody(data.remote);
const actual=promptText(body);
function verifyDiag(){
    const a=lexicalText(body),b=lexicalText(data.text);
    const diag={...inputDiag(data.selected,data.implicit),verify:data.verify,attachCount:data.names.length,
        actualLen:actual.length,expectedLen:expected.length,exactMatch:actual===expected,
        normActualLen:a.length,normExpectedLen:b.length,lexicalMatch:a===b};
    function compare(x,y,first,tail){
        if(x===y)return;
        const n=Math.min(x.length,y.length);
        let i=0,j=0;
        while(i<n&&x[i]===y[i])i++;
        while(j<n&&x[x.length-1-j]===y[y.length-1-j])j++;
        diag[first]=i;diag[tail]=j;
    }
    compare(actual,expected,'firstDiff','tailMatch');
    compare(a,b,'firstLexDiff','lexTailMatch');
    return diag;
}
if(!actual.length)return {failure:'verify_empty',...verifyDiag()};
if(data.verify&&actual!==expected){
    const normalized=lexicalText(data.text);
    if(!normalized||lexicalText(body)!==normalized)return {failure:'verify_mismatch',...verifyDiag()};
}
const status={};
const send=sendButton(status);
if(!composerReady()||(!send&&status.pending))return 'send_pending';
if(data.before)return state;
if(send)send.click();
return {...state,clicked:!!send};
'@
    Assert-BridgeActive $context
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $polls=0
    do {
        Assert-BridgeActive $context
        $before=Invoke-BridgeModelPage -Script $prepare -Data $data -Stage verify -Info @{attachCount=$names.Count}
        if ($before.PSObject.Properties['failure']) {
            throw (New-BridgeInputFailure $before.failure verify $before @{forced=$forced})
        }
        if ($before -is [string]) {
            if ($before -cne 'send_pending') { break }
            if ($timer.ElapsedMilliseconds -ge 4000) { throw 'send_failed' }
        } elseif (!$before.PSObject.Properties['clicked'] -or $before.clicked -or $timer.ElapsedMilliseconds -ge 4000) { break }
        Start-Sleep -Milliseconds (Get-BridgeBackoffMs $polls)
        $polls++
    } while ($true)
    $timer.Restart()
    if ($before -ceq 'upload_failed') { throw (New-BridgeFailure upload_failed final_failed) }
    if ($before -is [string]) { throw $before }
    if (!$before.PSObject.Properties['clicked'] -or !$before.PSObject.Properties['users'] -or
        !$before.PSObject.Properties['busy']) { throw 'send_failed' }
    if ($before.clicked -and (Wait-BridgeSent $before $timer)) { return }

    # A delayed click must not be followed by Enter after the composer has changed.
    Assert-BridgeActive $context
    $data.before=$before
    $ready=Invoke-BridgeModelPage -Script $prepare -Data $data -Stage verify -Info @{attachCount=$names.Count}
    if ($ready.PSObject.Properties['failure']) {
        throw (New-BridgeInputFailure $ready.failure verify $ready @{forced=$forced})
    }
    if ($ready -ceq 'upload_failed') { throw (New-BridgeFailure upload_failed final_failed) }
    if ($ready -ceq 'send_pending') { throw 'send_failed' }
    if ($ready -is [string]) { throw $ready }
    if (!$ready.PSObject.Properties['len'] -or $ready.len -le 0 -or
        !$ready.PSObject.Properties['users'] -or !$ready.PSObject.Properties['busy']) { throw 'send_failed' }
    $key=@{key='Enter';code='Enter';windowsVirtualKeyCode=13;nativeVirtualKeyCode=13}
    Assert-BridgeActive $context
    $timer.Restart()
    $null=Invoke-BridgeCdp Input.dispatchKeyEvent ($key+@{type='keyDown';text=[string][char]13;unmodifiedText=[string][char]13})
    Assert-BridgeActive $context
    $null=Invoke-BridgePage 'return true;' -UserGesture
    Assert-BridgeActive $context
    $null=Invoke-BridgeCdp Input.dispatchKeyEvent ($key+@{type='keyUp'})
    if (!(Wait-BridgeSent $ready $timer)) { throw 'send_failed' }
}

function Get-BridgeSnapshot {
    $snapshot=Invoke-BridgePage @'
const r=latest();
const links=r.links.map(a=>({href:a.href,name:a.download||label(a)||a.pathname.split('/').pop(),
    kind:/^(blob:|https:\/\/asyncgw\.)/i.test(a.href)?'fetch':a.protocol==='sandbox:'?'download':'share'}));
return {users:sendState().users,text:r.text,toolText:r.toolText,activityHash:String(r.activityHash),activityLen:r.activityLen,security:r.security,limit:r.limit,limitScope:r.limitScope,blocked:r.blocked,busy:r.busy,progress:r.progress,links,
    shellKind:r.shellKind,shellLen:r.shellLen,bannerError:r.bannerError,bannerTextCount:r.bannerTextCount,
    answerCount:r.answerCount,articleCount:r.articleCount,bannerCount:r.bannerCount,bannerLimit:r.bannerLimit,
    url:location.origin+location.pathname,conversation:/\/chat\/conversation\/[^/]+/.test(location.pathname),
    refused:r.refused,truncated:r.truncated,markdown:r.markdown,codeBlocks:r.codeBlocks,citations:r.citations,pendingCode:r.pendingCode};
'@
    if ($snapshot.conversation) { Save-BridgeConversation $snapshot.url }
    $snapshot
}

function Restart-BridgeConversation {
    $null=Get-BridgePageOrigin
    $null=Invoke-BridgeCdp Page.reload @{ignoreCache=$true}
    Wait-BridgePage
}

function Invoke-Job($Request,$Model) {
    $null=Invoke-BridgePage 'return (data.auto||!fresh())&&markStaleBanners();' @{auto=($Model -ceq 'Auto')}
    try {
        Select-BridgeModel $Model
        $before=Get-BridgeSnapshot
        if ($Model -cne 'Auto' -and (Get-BridgeField $before bannerLimit $false)) { throw (New-BridgeLimitFailure $before) }
        Send-BridgePrompt $Request
        $session.AttemptSent=$true
        Set-BridgeMark $context.Job Sent
        Wait-BridgeResponse $Request $before $Model
    } catch {
        if ($_.Exception.Message -ceq 'model_limit' -and $Model -cne 'Auto' -and $Request['fallbackOnLimit']) {
            $null=Invoke-BridgePage 'return markStaleBanners();'
        }
        throw
    }
}
