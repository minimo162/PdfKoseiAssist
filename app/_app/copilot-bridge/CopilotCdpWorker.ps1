. "$PSScriptRoot\BridgeCdp.ps1"
. "$PSScriptRoot\BridgeAttach.ps1"
. "$PSScriptRoot\BridgeDownload.ps1"

function Add-BridgePromptPart($Part) {
    Assert-BridgeActive $context
    $focus=Invoke-BridgePage -UserGesture -Data @{part=$Part} -Script @'
if(!editor||!selectedModel(data.selected))return false;
editor.click();
editor.focus();
const selection=getSelection();
selection.selectAllChildren(editor);selection.collapseToEnd();
if(document.activeElement!==editor)return false;
return {before:inputLength(),expected:lexicalText(data.part).length};
'@
    if (!$focus.PSObject.Properties['before'] -or !$focus.PSObject.Properties['expected']) { throw 'input_failed' }
    Assert-BridgeActive $context
    $null=Invoke-BridgeCdp Input.insertText @{text=$Part}
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $fallback=$false
    while ($true) {
        Assert-BridgeActive $context
        $length=Invoke-BridgePage 'return inputLength();'
        if ($length -lt 0) { throw 'input_failed' }
        $growth=$length-$focus.before
        if ($growth -ge $focus.expected*0.9) { return }
        if ($timer.ElapsedMilliseconds -lt 1000) {
            Start-Sleep -Milliseconds 100
            continue
        }
        # Partial input must never be replayed. Recheck in the same evaluation as the fallback.
        if ($fallback -or $growth -ne 0) { throw 'input_failed' }
        Assert-BridgeActive $context
        $ok=Invoke-BridgePage -UserGesture -Data @{part=$Part;before=$focus.before} -Script @'
if(!editor||!selectedModel(data.selected))return false;
editor.focus();
const selection=getSelection();
selection.selectAllChildren(editor);selection.collapseToEnd();
return document.activeElement===editor&&inputLength()===data.before&&document.execCommand('insertText',false,data.part);
'@
        if (!$ok) { throw 'input_failed' }
        $fallback=$true
        $timer.Restart()
    }
}

function Wait-BridgeSent($Before,$Timer) {
    while ($Timer.ElapsedMilliseconds -lt 5000) {
        Assert-BridgeActive $context
        $now=Invoke-BridgePage 'return sendState();'
        if ($Timer.ElapsedMilliseconds -gt 5000) { break }
        if (!$now.PSObject.Properties['users'] -or !$now.PSObject.Properties['busy'] -or !$now.PSObject.Properties['len']) { throw 'send_failed' }
        if ($now.users -gt $Before.users -or (!$Before.busy -and $now.busy) -or $now.len -eq 0) { return $true }
        Start-Sleep -Milliseconds ([Math]::Max(0,[Math]::Min(100,5000-[int]$Timer.ElapsedMilliseconds)))
    }
    return $false
}

function Send-BridgePrompt($Request) {
    Assert-BridgeActive $context
    $session.Origin=Get-BridgePageOrigin
    if ($session['ResetInput']) {
        $cleared=Invoke-BridgePage -UserGesture -Script @'
if(!editor||sendState().busy)return false;
if(inputLength()===0)return true;
editor.focus();
const selection=getSelection();
selection.selectAllChildren(editor);
return document.activeElement===editor&&document.execCommand('delete',false)&&inputLength()===0;
'@
        if (!$cleared) { throw 'input_failed' }
        $session.ResetInput=$false
    }
    $clean=Invoke-BridgePage @'
if(model&&model.getAttribute('aria-expanded')==='true')model.click();
if(!editor||!selectedModel(data.selected))return false;
for(const chip of all(chipSel,composer)) {
    const remove=all('button,[role=button]',chip).find(b=>/remove|削除|取り消し/i.test(label(b)));
    if(remove)remove.click();
}
return true;
'@
    if (!$clean) { throw 'chat_not_ready' }
    $cleanup=[Diagnostics.Stopwatch]::StartNew()
    while (!(Invoke-BridgePage 'return !!composer&&!all(chipSel,composer).some(visible);')) {
        Assert-BridgeActive $context
        if ($cleanup.ElapsedMilliseconds -ge 4000) { throw 'upload_failed' }
        Start-Sleep -Milliseconds 100
    }
    $remote=$false
    $names=@()
    $timeouts=$Request.completion.timeouts
    $totalBytes=0L
    foreach ($file in $Request.files) {
        if ($file.plain) { continue }
        Assert-BridgeActive $context
        $null=Resolve-BridgeAttachments $Request.attachments $Request['allowPlainLinks'] $Request.maxAttachmentBytes
        Add-BridgeAttachment $file.path $file.remote
        $remote=$remote -or $file.remote
        $pending=$names+@($file.name)
        $bytes=if ($file.remote) { 0 } else { [IO.FileInfo]::new($file.path).Length }
        $totalBytes+=$bytes
        Wait-BridgeTray $pending $file.remote $names -Individual -LimitSec (Get-BridgeUploadLimitSec $bytes $timeouts.totalSec $timeouts['attachSec'])
        $names=$pending
    }
    $text=$Request.text
    Assert-BridgeActive $context
    $null=Invoke-BridgeCdp Emulation.setFocusEmulationEnabled @{enabled=$true}
    foreach ($part in (Split-BridgePrompt $text 3000)) { Add-BridgePromptPart $part }
    if ($names.Count) { Wait-BridgeTray $names $remote $names -LimitSec (Get-BridgeUploadLimitSec $totalBytes $timeouts.totalSec $timeouts['attachSec']) }
    $data=@{text=$text;verify=$Request.completion.verifyInput;names=$names;remote=$remote;confirmed=$names}
    $prepare=@'
const trayState=tray(data.names,data.remote,data.confirmed,false);
if(trayState==='failed')return 'upload_failed';
if(!editor||!selectedModel(data.selected)||trayState!=='done')return 'send_failed';
if(data.before)editor.focus();
const state=sendState();
if(data.before){
    if(document.activeElement!==editor||state.users>data.before.users||(!data.before.busy&&state.busy)||state.len===0)return 'send_failed';
}
const expected=promptText(data.text);
const actual=promptText(editor.innerText);
// Remote file entities can precede the prompt inside the editor.
const prefix=data.remote?all(chipSel,editor).filter(n=>visible(n)&&!n.parentElement.closest(chipSel))
    .map(n=>promptText(n.innerText)).join(''):'';
if(!actual.length)return 'input_failed';
if(data.verify&&actual!==prefix+expected){
    const body=editor.innerText;
    if(!actual.startsWith(prefix))return 'input_failed';
    let start=0,consumed=0;
    while(consumed<prefix.length&&start<body.length)consumed+=promptText(body[start++]).length;
    const normalized=lexicalText(data.text);
    if(!normalized||lexicalText(body.slice(start))!==normalized)return 'input_failed';
}
if(data.before)return state;
const send=sendButton();
if(send)send.click();
return {...state,clicked:!!send};
'@
    Assert-BridgeActive $context
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $before=Invoke-BridgePage -UserGesture -Script $prepare -Data $data
    if ($before -is [string]) { throw $before }
    if (!$before.PSObject.Properties['clicked'] -or !$before.PSObject.Properties['users'] -or
        !$before.PSObject.Properties['busy']) { throw 'send_failed' }
    if ($before.clicked -and (Wait-BridgeSent $before $timer)) { return }

    # A delayed click must not be followed by Enter after the composer has changed.
    Assert-BridgeActive $context
    $data.before=$before
    $ready=Invoke-BridgePage -UserGesture -Script $prepare -Data $data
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
return {users:sendState().users,text:r.text,toolText:r.toolText,security:r.security,limit:r.limit,blocked:r.blocked,busy:r.busy,progress:r.progress,links,
    url:location.origin+location.pathname,conversation:/\/chat\/conversation\/[^/]+/.test(location.pathname),
    refused:r.refused,truncated:r.truncated};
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
    $null=Invoke-BridgePage 'return markStaleBanners();'
    Select-BridgeModel $Model
    $before=Get-BridgeSnapshot
    Send-BridgePrompt $Request
    Wait-BridgeResponse $Request $before
}
