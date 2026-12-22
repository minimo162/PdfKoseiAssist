function Set-BridgeUploadFiles($Target,$Path) {
    $completed=$false
    try {
        Assert-BridgeActive $context
        $null=Invoke-BridgePage 'return true;'
        try { $null=Invoke-BridgeCdp DOM.setFileInputFiles ($Target+@{files=@($Path)}) }
        catch {
            if ($_.Exception.Data['BridgeSubreason'] -or $_.Exception.Message -in 'cancelled','timeout','untrusted_origin') { throw }
            throw (New-BridgeFailure upload_failed set_files_failed)
        }
        $completed=$true
    } finally {
        if ($Target.ContainsKey('objectId')) {
            try { $null=Invoke-BridgeCdp Runtime.releaseObject $Target }
            catch { if ($completed) { throw } }
        }
    }
}

function Add-BridgeAttachment($Path,$Remote) {
    if ($Remote) {
        for ($attempt=0;$attempt -lt 2;$attempt++) {
            Assert-BridgeActive $context
            $result=Invoke-BridgePage -UserGesture -Data @{url=$Path} -Script @'
if(!editor||!selectedModel(data.selected,data.implicit))return 'editor_unavailable';
editor.click();
editor.focus();
if(document.activeElement!==editor)return 'editor_unavailable';
const selection=getSelection();
selection.selectAllChildren(editor);
selection.collapseToEnd();
const range=document.createRange();
range.setStart(editor,editor.childNodes.length);
range.collapse(true);
selection.removeAllRanges();
selection.addRange(range);
const transfer=new DataTransfer();
transfer.setData('text/plain',data.url);
const event=new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true});
const count=all(chipSel,trayScope()).length,text=editor.innerText;
editor.dispatchEvent(event);
if(event.defaultPrevented)return 'accepted';
// Keep the editor contents in the page while waiting for asynchronous paste handlers.
return (async()=>{
    for(let i=0;i<=3;i++){
        if(i)await new Promise(resolve=>setTimeout(resolve,100));
        if(!editor.isConnected)return 'editor_unavailable';
        if(count!==all(chipSel,trayScope()).length||text!==editor.innerText)return 'accepted';
    }
    return 'ignored';
})();
'@
            if ($result -ceq 'accepted') { return }
            if ($result -cne 'ignored') { throw (New-BridgeFailure upload_failed editor_unavailable) }
        }
        throw (New-BridgeFailure upload_failed remote_paste_ignored)
    } else {
        $extension=[IO.Path]::GetExtension($Path).ToLowerInvariant()
        $timer=[Diagnostics.Stopwatch]::StartNew()
        do {
            Assert-BridgeActive $context
            $last=$timer.ElapsedMilliseconds -ge 11900
            $state=Invoke-BridgePage 'return uploadInput(data.final,data.extension)?"found":location.pathname.endsWith("/home")?"wait":"chooser";' @{final=$last;extension=$extension}
            if ($state -eq 'found') {
                $node=Invoke-BridgePage 'return uploadInput(true,data.extension);' @{extension=$extension} -Node
                Set-BridgeUploadFiles @{objectId=$node} $Path
                return
            }
            if ($state -ne 'wait' -or $last) { break }
            Start-Sleep -Milliseconds 100
        } while ($true)
        $null=Invoke-BridgeCdp Page.enable @{}
        $null=Invoke-BridgeCdp Page.setInterceptFileChooserDialog @{enabled=$true}
        $completed=$false
        try {
            Clear-BridgeCdpEvent Page.fileChooserOpened
            $pending=$null
            $chooser=$null
            $stats=@{}
            try { $chooser=Open-BridgeFileChooser $extension $stats }
            catch {
                if ($_.Exception.Data['BridgeSubreason'] -cne 'chooser_not_opened') { throw }
                $pending=$_.Exception
            }
            Assert-BridgeActive $context
            if ($null -ne $chooser) {
                if (!$chooser.PSObject.Properties['backendNodeId'] -or $chooser.backendNodeId -le 0) { throw (New-BridgeFailure upload_failed chooser_invalid) }
                $target=@{backendNodeId=$chooser.backendNodeId}
            } else {
                $node=Get-BridgeChooserNode 'return newFileInput();'
                if (!$node) { $node=Get-BridgeChooserNode 'return fallbackInput(data.extension);' @{extension=$extension} }
                if (!$node) {
                    if ($pending) { throw $pending }
                    $probe=Invoke-BridgePage 'return chooserProbe(data.extension);' @{extension=$extension}
                    $diag=Get-BridgeChooserDetail $probe $stats item_no_input
                    throw (New-BridgeFailure upload_failed input_not_found $diag)
                }
                $target=@{objectId=$node}
            }
            Set-BridgeUploadFiles $target $Path
            $completed=$true
        } finally {
            # Preserve the upload or origin error if cleanup also fails.
            try { $null=Invoke-BridgeCdp Page.setInterceptFileChooserDialog @{enabled=$false} }
            catch { if ($completed) { throw } }
        }
    }
}

$BridgeChooserTiming=@{ReadyMs=6000;PressMs=3000;Presses=3;MenuMs=4000;ItemMs=5000}

function Get-BridgeChooserNode($Script,$Data=@{}) {
    try { return Invoke-BridgePage $Script $Data -Node }
    catch {
        if ($_.Exception.Data['BridgeSubreason'] -cne 'input_not_found') { throw }
        return $null
    }
}

function Get-BridgeChooserDetail($Probe,$Stats,$Stage) {
    $diag=ConvertTo-BridgeFailureDetail chooser_not_opened $Probe
    $diag.stage=$Stage
    $diag.elapsedMs=$Stats.timer.ElapsedMilliseconds
    foreach ($key in 'attempts','trusted','menuSeen','itemClicked') { $diag[$key]=$Stats[$key] }
    return $diag
}

function Open-BridgeFileChooser($Extension='', $Stats=@{}) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $Stats.timer=$timer
    $Stats.attempts=0
    $Stats.trusted=0
    $Stats.menuSeen=$false
    $Stats.itemClicked=$false
    $ready=0
    $data=@{extension=$Extension}
    do {
        Assert-BridgeActive $context
        $probe=Invoke-BridgePage 'return chooserProbe(data.extension);' $data
        if ($probe.composerReady -and $probe.plusState -ceq 'ready') { $ready++ } else { $ready=0 }
        if ($ready -ge 2) { break }
        Start-Sleep -Milliseconds 200
    } while ($timer.ElapsedMilliseconds -lt $BridgeChooserTiming.ReadyMs)
    if ($ready -lt 2) {
        $diag=Get-BridgeChooserDetail $probe $Stats plus_not_ready
        throw (New-BridgeFailure upload_failed chooser_unavailable $diag)
    }

    $newInputs=0
    while ($Stats.attempts -lt $BridgeChooserTiming.Presses) {
        Assert-BridgeActive $context
        $press=Invoke-BridgePage -UserGesture -Data @{attempt=$Stats.attempts+1} -Script @'
const button=plusButton();
if(button.state!=='ready'||!composerReady())return 'unavailable';
if(button.node.getAttribute('aria-expanded')==='true')return 'open';
if(data.attempt===1)chooserProbe(null,true);
if(data.attempt===2){
    const point=plusPoint();
    if(point)return point;
    for(const type of ['pointerdown','mousedown','pointerup','mouseup']){
        const EventType=type.startsWith('pointer')?PointerEvent:MouseEvent;
        button.node.dispatchEvent(new EventType(type,{bubbles:true,cancelable:true,button:0,buttons:type.endsWith('down')?1:0}));
    }
}
button.node.click();
return 'clicked';
'@
        if ($press -eq 'unavailable') {
            $diag=Get-BridgeChooserDetail $probe $Stats plus_not_ready
            throw (New-BridgeFailure upload_failed chooser_unavailable $diag)
        }
        if ($press -eq 'open') { $Stats.menuSeen=$true; $menuStart=$timer.ElapsedMilliseconds }
        else {
            $Stats.attempts++
            if ($press -isnot [string]) {
                foreach ($type in 'mouseMoved','mousePressed','mouseReleased') {
                    $mouse=@{type=$type;x=$press.x;y=$press.y}
                    if ($type -ne 'mouseMoved') { $mouse.button='left'; $mouse.clickCount=1 }
                    Assert-BridgeActive $context
                    $null=Invoke-BridgeCdp Input.dispatchMouseEvent $mouse
                }
                $Stats.trusted++
            }
        }
        $pressStart=$timer.ElapsedMilliseconds
        while ($true) {
            Assert-BridgeActive $context
            $event=Wait-BridgeCdpEvent Page.fileChooserOpened 0
            if ($null -ne $event) { return $event }
            $probe=Invoke-BridgePage 'return chooserProbe(data.extension);' $data
            if (!$Stats.menuSeen -and ($probe.menuCount -gt 0 -or $probe.expanded)) {
                $Stats.menuSeen=$true
                $menuStart=$timer.ElapsedMilliseconds
            }
            if ($probe.candidateCount -eq 1) {
                $clicked=Invoke-BridgePage -UserGesture -Script @'
const item=uploadItem();
if(!item)return false;
markInputs();
item.click();
return true;
'@
                if ($clicked) {
                    $Stats.itemClicked=$true
                    return Wait-BridgeCdpEvent Page.fileChooserOpened $BridgeChooserTiming.ItemMs
                }
            }
            if ($probe.newInputCount -eq 1) { $newInputs++ } else { $newInputs=0 }
            if ($newInputs -ge 2) { return $null }
            if ($Stats.menuSeen) {
                if ($timer.ElapsedMilliseconds-$menuStart -ge $BridgeChooserTiming.MenuMs) { break }
            } elseif ($timer.ElapsedMilliseconds-$pressStart -ge $BridgeChooserTiming.PressMs) { break }
            Start-Sleep -Milliseconds 150
        }
        if ($Stats.menuSeen) { break }
    }
    $stage=if (!$Stats.menuSeen) { 'menu_not_opened' } elseif ($probe.candidateCount -ge 2) { 'item_ambiguous' } else { 'menu_no_item' }
    try {
        Assert-BridgeActive $context
        $null=Invoke-BridgePage -UserGesture -Script @'
const button=plusButton();
if(button.node?.getAttribute('aria-expanded')==='true')button.node.click();
return true;
'@
    } catch {
        if ($_.Exception.Message -in 'untrusted_origin','cancelled','timeout') { throw }
    }
    $diag=Get-BridgeChooserDetail $probe $Stats $stage
    throw (New-BridgeFailure upload_failed chooser_not_opened $diag)
}

function Get-BridgeUploadLimitSec([long]$Bytes,[double]$UpperSec=600,[Nullable[double]]$AttachSec) {
    if ($null -ne $AttachSec) { return $AttachSec }
    [Math]::Min($UpperSec,[Math]::Max(90.0,60 + 20 * ($Bytes / 1MB)))
}

function Wait-BridgeTray($Names,$Remote,$Confirmed,[switch]$Individual,[double]$LimitSec=90,$Urls=@()) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $stable=$null
    $window=if ($Remote) {4000} else {500}
    do {
        Assert-BridgeActive $context
        $report=Invoke-BridgePage 'return trayReport(data.names,data.remote,data.confirmed,data.individual,data.urls);' @{
            names=$Names;urls=$Urls;remote=$Remote;confirmed=$Confirmed;individual=$Individual.IsPresent
        }
        if ((Get-BridgeElapsedSeconds $timer) -ge $LimitSec) {
            $reason=if (!$Individual) { 'final_timeout' } elseif ($Remote) { 'remote_timeout' } else { 'local_timeout' }
            throw (New-BridgeFailure upload_failed $reason $report.diag)
        }
        if ($report.status -eq 'failed') { throw (New-BridgeFailure upload_failed upload_banner) }
        if ($report.status -ne 'done') { $stable=$null }
        elseif (!$stable) { $stable=[datetime]::UtcNow }
        elseif (([datetime]::UtcNow-$stable).TotalMilliseconds -ge $window) { return }
        Start-Sleep -Milliseconds 150
    } while ($true)
}
