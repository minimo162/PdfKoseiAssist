$bridgeDownloadStartMs=20000

function Wait-BridgeDownload($Folder,[int]$StartMs,$Deadline=[Diagnostics.Stopwatch]::StartNew()) {
    $started=Get-BridgeElapsedSeconds $Deadline
    $elapsed=$started
    $downloads=@{}
    while ($elapsed -lt 300) {
        Assert-BridgeActive $context
        # Browser events arrive on the shared socket while a browser command is read.
        $null=Invoke-BridgeCdp Browser.getVersion @{}
        while ($begin=Receive-BridgeCdpEvent $session.Browser Browser.downloadWillBegin) {
            if ($begin.guid -match '^[a-f0-9-]{36}$') { $downloads[$begin.guid]='inProgress' }
        }
        while ($update=Receive-BridgeCdpEvent $session.Browser Browser.downloadProgress) {
            if ($downloads.ContainsKey($update.guid)) { $downloads[$update.guid]=$update.state }
        }
        $files=@([IO.Directory]::EnumerateFiles($Folder))
        foreach ($file in $files) {
            $info=[IO.FileInfo]::new($file)
            if (!$info.Exists) { continue }
            if ($info.Length -gt 250MB -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'invalid_artifact' }
            if ($downloads[$info.Name] -eq 'completed' -and !($files -match '\.(crdownload|tmp|part)$')) {
                if ((Get-BridgeElapsedSeconds $Deadline) -ge 300) { return }
                return ,([IO.File]::ReadAllBytes($file))
            }
        }
        $elapsed=Get-BridgeElapsedSeconds $Deadline
        if (!$files.Count -and $downloads.Values -notcontains 'inProgress' -and ($elapsed-$started)*1000 -ge $StartMs) { return }
        $remaining=[math]::Floor((300-$elapsed)*1000)
        if ($remaining -lt 1) { return }
        Start-Sleep -Milliseconds ([math]::Min(150.0,$remaining))
        $elapsed=Get-BridgeElapsedSeconds $Deadline
    }
}

function Receive-BridgeShare($Link,$Folder,$Fetch,$Deadline=[Diagnostics.Stopwatch]::StartNew()) {
    if (!(Test-BridgeShare $Link.href) -or [uri]::UnescapeDataString(([uri]$Link.href).AbsolutePath) -match '/:f:/') { return }
    $session=@{Browser=$Shared.Browser;Target=$null;Events=[Collections.Generic.List[object]]::new()}
    try {
        New-BridgeTab
        $null=Invoke-BridgeCdp Page.navigate @{url=$Link.href}
        $timer=[Diagnostics.Stopwatch]::StartNew()
        do {
            Assert-BridgeActive $context
            Start-Sleep -Milliseconds 200
            try { $url=(Invoke-BridgeCdp Runtime.evaluate @{expression='location.href';returnByValue=$true}).result.value }
            catch {
                if ($_.Exception.Message -ne 'cdp_error') { throw }
                $url='about:blank'
                continue
            }
            if ($url -ne 'about:blank' -and (Test-BridgeShare $url)) { break }
        } while ($timer.Elapsed.TotalSeconds -lt 8)
        if (!(Test-BridgeShare $url)) { return }
        $uri=[uri]$url
        $origin=ConvertTo-Json -InputObject $uri.GetLeftPart('Authority') -Compress
        $key=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Link.href)).TrimEnd('=').Replace('+','-').Replace('/','_')
        $expr="location.origin===${origin}?($Fetch)('/_api/v2.0/shares/u!$key/driveItem/content'):''"
        $encoded=(Invoke-BridgeCdp Runtime.evaluate @{expression=$expr;awaitPromise=$true;returnByValue=$true}).result.value
        if ($encoded) { return ,([Convert]::FromBase64String($encoded)) }
        $expr="location.origin===$origin && !!document.querySelector('#downloadCommand') && (document.querySelector('#downloadCommand').click(),true)"
        if ((Invoke-BridgeCdp Runtime.evaluate @{expression=$expr;userGesture=$true;returnByValue=$true}).result.value) {
            $bytes=Wait-BridgeDownload $Folder $bridgeDownloadStartMs $Deadline
            if ($null -ne $bytes) { return ,$bytes }
        }
        $builder=[UriBuilder]::new($Link.href)
        $builder.Query=($builder.Query.TrimStart('?')+'&download=1').TrimStart('&')
        foreach ($target in $builder.Uri.AbsoluteUri,($uri.GetLeftPart('Authority')+'/_layouts/15/download.aspx?SourceUrl='+[uri]::EscapeDataString($url))) {
            if ((Get-BridgeElapsedSeconds $Deadline) -ge 300) { return }
            $null=Invoke-BridgeCdp Page.navigate @{url=$target}
            $bytes=Wait-BridgeDownload $Folder $bridgeDownloadStartMs $Deadline
            if ($null -ne $bytes) { return ,$bytes }
        }
    } finally { Close-BridgeTab }
}

function Receive-BridgeLink($Link,$Directory) {
    $fetch=@'
async url=>{
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),7000);
    try {
        const r=await fetch(url,{credentials:'include',signal:controller.signal});
        if(!r.ok||/text\/html/i.test(r.headers.get('content-type')||''))return '';
        const blob=await r.blob();
        if(blob.size>40*1024*1024)return '';
        return await new Promise(resolve=>{
            const reader=new FileReader();
            reader.onload=()=>resolve(reader.result.split(',')[1]);
            reader.onerror=()=>resolve('');
            reader.readAsDataURL(blob);
        });
    } catch { return ''; } finally { clearTimeout(timer); }
}
'@
    if ($Link.kind -eq 'fetch') {
        $encoded=Invoke-BridgePage "return latest().links.some(a=>a.href===data.href)?($fetch)(data.href):'';" @{href=$Link.href}
        if ($encoded) { return ,([Convert]::FromBase64String($encoded)) }
        return
    }
    $folder=Join-Path $Directory (New-BridgeHex 8)
    while (![Threading.Monitor]::TryEnter($Shared.DownloadLock,100)) { Assert-BridgeActive $context }
    try {
        [void][IO.Directory]::CreateDirectory($folder)
        $null=Invoke-BridgeCdp Browser.setDownloadBehavior @{behavior='allowAndName';downloadPath=$folder;eventsEnabled=$true}
        try {
            $deadline=[Diagnostics.Stopwatch]::StartNew()
            if ($Link.kind -eq 'share') { return Receive-BridgeShare $Link $folder $fetch $deadline }
            $clicked=Invoke-BridgePage 'const a=latest().links.find(n=>n.href===data.href);if(a)a.click();return !!a;' @{href=$Link.href} -UserGesture
            if ($clicked) { return Wait-BridgeDownload $folder $bridgeDownloadStartMs $deadline }
        } finally { $null=Invoke-BridgeCdp Browser.setDownloadBehavior @{behavior='deny'} }
    } finally {
        [Threading.Monitor]::Exit($Shared.DownloadLock)
        Remove-BridgeDirectory $folder
    }
}
