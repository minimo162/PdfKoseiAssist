function Add-BridgeAttachment($Path,$Remote) {
    if ($Remote) {
        $ok=Invoke-BridgePage @'
if(!editor||!selectedModel(data.selected))return false;
editor.focus();
const transfer=new DataTransfer();
transfer.setData('text/plain',data.url);
editor.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));
return true;
'@ @{url=$Path}
        if (!$ok) { throw 'upload_failed' }
    } else {
        $extension=[IO.Path]::GetExtension($Path).ToLowerInvariant()
        $timer=[Diagnostics.Stopwatch]::StartNew()
        do {
            Assert-BridgeActive $context
            $last=$timer.ElapsedMilliseconds -ge 11900
            $state=Invoke-BridgePage 'return uploadInput(data.final,data.extension)?"found":location.pathname.endsWith("/home")?"wait":"chooser";' @{final=$last;extension=$extension}
            if ($state -eq 'found') {
                $node=Invoke-BridgePage 'return uploadInput(true,data.extension);' @{extension=$extension} -Node
                try {
                    $null=Invoke-BridgePage 'return true;'
                    $null=Invoke-BridgeCdp DOM.setFileInputFiles @{objectId=$node;files=@($Path)}
                } finally { $null=Invoke-BridgeCdp Runtime.releaseObject @{objectId=$node} }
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
            $chooser=Open-BridgeFileChooser
            Assert-BridgeActive $context
            if ($null -ne $chooser) {
                if (!$chooser.PSObject.Properties['backendNodeId'] -or $chooser.backendNodeId -le 0) { throw 'upload_failed' }
                $null=Invoke-BridgePage 'return true;'
                $target=@{backendNodeId=$chooser.backendNodeId}
            } else {
                $target=@{objectId=(Invoke-BridgePage 'return newFileInput();' -Node)}
            }
            try {
                Assert-BridgeActive $context
                $null=Invoke-BridgeCdp DOM.setFileInputFiles ($target+@{files=@($Path)})
                $completed=$true
            } finally {
                if ($target.ContainsKey('objectId')) {
                    try { $null=Invoke-BridgeCdp Runtime.releaseObject $target }
                    catch { if ($completed) { $completed=$false; throw } }
                }
            }
        } finally {
            # Preserve the upload or origin error if cleanup also fails.
            try { $null=Invoke-BridgeCdp Page.setInterceptFileChooserDialog @{enabled=$false} }
            catch { if ($completed) { throw } }
        }
    }
}

function Open-BridgeFileChooser {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BridgeActive $context
        $state=Invoke-BridgePage -UserGesture -Script @'
const button=plusButton();
if(button.state!=='ready')return button.state;
markInputs();
for(const n of all(uploadSel))n.toggleAttribute('data-copilot-bridge-visible',visible(n));
button.node.click();
return 'clicked';
'@
        if ($state -eq 'clicked') { break }
        Start-Sleep -Milliseconds 200
    } while ($timer.ElapsedMilliseconds -lt 6000)
    if ($state -ne 'clicked') { throw 'upload_failed' }

    $timer.Restart()
    do {
        $event=Wait-BridgeCdpEvent Page.fileChooserOpened 0
        if ($null -ne $event) { return $event }
        $clicked=Invoke-BridgePage -UserGesture -Script @'
const item=uploadItem();
if(!item)return false;
markInputs();
item.click();
return true;
'@
        if ($clicked) { return Wait-BridgeCdpEvent Page.fileChooserOpened 5000 }
        Start-Sleep -Milliseconds 150
    } while ($timer.ElapsedMilliseconds -lt 3000)
    throw 'upload_failed'
}

function Get-BridgeUploadLimitSec([long]$Bytes,[double]$UpperSec=600,[Nullable[int]]$AttachSec) {
    if ($null -ne $AttachSec) { return $AttachSec }
    [Math]::Min($UpperSec,[Math]::Max(90.0,60 + 20 * ($Bytes / 1MB)))
}

function Wait-BridgeTray($Names,$Remote,$Confirmed,[switch]$Individual,[double]$LimitSec=90) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $stable=$null
    $window=if ($Remote) {4000} else {500}
    do {
        Assert-BridgeActive $context
        $status=Invoke-BridgePage 'return tray(data.names,data.remote,data.confirmed,data.individual);' @{
            names=$Names;remote=$Remote;confirmed=$Confirmed;individual=$Individual.IsPresent
        }
        if ((Get-BridgeElapsedSeconds $timer) -ge $LimitSec) { throw 'upload_failed' }
        if ($status -eq 'failed') { throw 'upload_failed' }
        if ($status -ne 'done') { $stable=$null }
        elseif (!$stable) { $stable=[datetime]::UtcNow }
        elseif (([datetime]::UtcNow-$stable).TotalMilliseconds -ge $window) { return }
        Start-Sleep -Milliseconds 150
    } while ($true)
}
