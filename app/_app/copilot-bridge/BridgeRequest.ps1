. "$PSScriptRoot\BridgeMessages.ps1"

function Read-BridgeFields($Object,$Allowed) {
    if ($Object -isnot [pscustomobject]) { throw 'invalid_job' }
    $fields=@{}
    foreach ($p in $Object.PSObject.Properties) {
        if ($p.Name -cnotin $Allowed) { throw 'invalid_job' }
        if ($null -eq $p.Value) {
            if ($p.Name -ceq 'agentUrl') { continue }
            throw 'invalid_job'
        }
        $fields[$p.Name]=$p.Value
    }
    $fields
}

function Test-BridgeShare([uri]$Uri) {
    $Uri.IsAbsoluteUri -and $Uri.Scheme -eq 'https' -and !$Uri.UserInfo -and $Uri.Port -eq 443 -and
        $Uri.Host -match '^([a-z0-9-]+\.sharepoint\.com|1drv\.ms|onedrive\.live\.com)$'
}

function Resolve-BridgeSaveDirectory($Path) {
    if ($Path -isnot [string] -or $Path -notmatch '^[a-z]:[\\/][^:]*$' -or $Path -match '[\x00-\x1f*?"<>|]') { throw 'invalid_job' }
    $dir=[IO.DirectoryInfo]::new([IO.Path]::GetFullPath($Path))
    if ([IO.DriveInfo]::new($dir.Root.FullName).DriveType -notin 'Fixed','Removable','Ram') { throw 'invalid_job' }
    for ($item=$dir; $item; $item=$item.Parent) {
        if ([IO.File]::Exists($item.FullName) -or ($item.Exists -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) { throw 'invalid_job' }
    }
    $dir.FullName
}

function Resolve-BridgeAttachments($Files,$Plain,[long]$MaxAttachmentBytes) {
    if ($Files -isnot [array] -or $Files.Count -gt 20) { throw 'invalid_files' }
    $total=0L
    foreach ($entry in $Files) {
        $path=$entry
        $label=''
        $opaque=$false
        if ($entry -is [pscustomobject]) {
            try { $fields=Read-BridgeFields $entry path,url,name }
            catch { throw 'invalid_files' }
            if ($fields.ContainsKey('path')) {
                if ($fields.Count -ne 1 -or $fields.path -match '^https://') { throw 'invalid_files' }
                $path=$fields.path
            } else {
                $path=$fields['url']
                if ($path -notmatch '^https://') { throw 'invalid_files' }
                if ($fields.ContainsKey('name')) {
                    $label=$fields.name
                    if ($label -isnot [string] -or !$label.Trim() -or $label -match '[\\/:\x00-\x1f]') { throw 'invalid_files' }
                }
            }
        }
        if ($path -isnot [string] -or $path -match '[\x00-\x1f]') { throw 'invalid_files' }
        $remote=$path -match '^https://'
        $folder=$false
        if ($remote) {
            $uri=$null
            if (![uri]::TryCreate($path,'Absolute',[ref]$uri) -or !(Test-BridgeShare $uri)) { throw 'invalid_files' }
            $decoded=[uri]::UnescapeDataString($uri.AbsolutePath)
            $folder=$decoded -match '/:f:(/|$)'
            if ($folder -and !$Plain) { throw 'invalid_files' }
            $name=$decoded.TrimEnd('/').Split('/')[-1]
            $opaque=$decoded -match '/:[a-z]:/g/personal/(?:[^/]+/)+[^/]+/?$' -or
                (!$label -and !$folder -and $name -notmatch '\.[A-Za-z0-9]{1,8}$')
            if (@($name,$label) -match '\.(exe|bat|cmd|ps1|vbs|js|msi|scr|com|hta)$') { throw 'invalid_files' }
            if ($label) { $name=$label }
            elseif ($opaque) { $name='' }
        } else {
            if ($path -notmatch '^[a-z]:\\[^:]+$' -or $path -notmatch '\.(pdf|docx|pptx|xlsx|xlsm|xls|csv|tsv|json|txt|md|html|xml|png|jpe?g|webp|mp3|wav|m4a|mp4|mov|webm|mkv|zip)$' -or
                ![IO.File]::Exists($path)) { throw 'invalid_files' }
            $info=[IO.FileInfo]::new($path)
            $total+=$info.Length
            if ($total -gt $MaxAttachmentBytes -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'invalid_files' }
            $name=$info.Name
        }
        @{path=$path;remote=$remote;plain=$folder;name=$name;opaque=$opaque}
    }
}

function Set-BridgeModelOrder($Request) {
    $Request.requestedModel='Auto'
    if ($Request['model'] -is [string] -and $Request.model) { $Request.requestedModel=$Request.model }
    elseif ($Request['modelCandidates'] -is [array] -and $Request.modelCandidates.Length -and $Request.modelCandidates[0] -is [string]) {
        $Request.requestedModel=$Request.modelCandidates[0]
    }
    if ($BridgeModelPolicy -ceq 'app') { return }
    $asked=@($Request['model'])+@($Request['modelCandidates']) | Where-Object { $_ -is [string] -and $_ -match '\bsonnet\b' }
    foreach ($key in 'model','modelCandidates','fallbackOnLimit') { $Request.Remove($key) }
    if ($BridgeModelPolicy -ceq 'all' -or ($BridgeModelPolicy -ceq 'requested' -and $asked)) {
        $Request.modelCandidates=@('sonnet','Auto')
        $Request.fallbackOnLimit=$true
    }
}

function ConvertTo-BridgeJobRequest($Body,[long]$MaxAttachmentBytes=512MB,[bool]$Continuing=$false) {
    $r=Read-BridgeFields $Body prompt,promptMode,context,agentUrl,sessionId,leaseId,model,modelCandidates,fallbackOnLimit,attachments,allowPlainLinks,completion,artifacts,messages,system,responseFormat,idempotencyKey,queueTimeoutSec
    $sent=@()
    if ($r.ContainsKey('messages') -or $r.ContainsKey('system')) {
        $messages=@()
        if ($r.ContainsKey('messages')) { $messages=$r.messages }
        if ($messages -isnot [array]) { throw 'invalid_job' }
        # prompt を併記したときは、会話の最後に続く今回の依頼として扱う。
        if ($r.ContainsKey('prompt')) { $messages=@($messages)+[pscustomobject]@{role='user';content=$r.prompt} }
        $built=ConvertTo-BridgeMessagesPrompt $messages $r['system'] $Continuing
        $r.prompt=$built.prompt
        $sent=@($built.files)
        $r.Remove('messages')
        $r.Remove('system')
    }
    $r.responseFormat=if ($r.ContainsKey('responseFormat')) { Resolve-BridgeResponseFormat $r.responseFormat }
    if ($r.ContainsKey('idempotencyKey') -and ($r.idempotencyKey -isnot [string] -or $r.idempotencyKey -cnotmatch '\A[\x20-\x7e]{1,128}\z')) { throw 'invalid_job' }
    if ($r.ContainsKey('queueTimeoutSec') -and ($r.queueTimeoutSec -isnot [int] -or $r.queueTimeoutSec -lt 1 -or $r.queueTimeoutSec -gt 3600)) { throw 'invalid_job' }
    if ($r['prompt'] -isnot [string] -or !$r['prompt'].Trim()) { throw 'invalid_job' }
    if ($r.ContainsKey('agentUrl')) {
        $url=$r.agentUrl
        if ($url -isnot [string] -or $url -match '[\s\\\x00-\x1f]') { throw 'invalid_job' }
        if (!$url.Length) { $r.Remove('agentUrl') }
        else {
            if ($r.ContainsKey('sessionId')) { throw 'invalid_job' }
            $null=Get-BridgeOrigin $url
        }
    }
    if (!$r.ContainsKey('promptMode')) { $r.promptMode='raw' }
    if ($r.promptMode -isnot [string] -or $r.promptMode -cnotin 'raw','sanitize') { throw 'invalid_job' }
    foreach ($key in 'sessionId','leaseId') {
        if ($r.ContainsKey($key) -and ($r[$key] -isnot [string] -or $r[$key] -cnotmatch '^[a-f0-9]{32}$')) { throw 'invalid_job' }
    }
    $c=@{}
    $t=@{}
    $a=@{}
    if ($r.ContainsKey('completion')) { $c=Read-BridgeFields $r['completion'] endMarker,appendEndMarkerInstruction,verifyInput,timeouts }
    if ($c.ContainsKey('timeouts')) { $t=Read-BridgeFields $c['timeouts'] totalSec,stallSec,stuckSec,stableMs,incompleteStopSec,attachSec }
    if ($r.ContainsKey('artifacts')) { $a=Read-BridgeFields $r['artifacts'] enabled,expectedNames,maxCount,gzb64Prefixes,inlineJsonFallback,saveDir,allowPartial,excludeNames }
    if ($t.ContainsKey('attachSec') -and ($t.attachSec -isnot [int] -or $t.attachSec -lt 10 -or $t.attachSec -gt 3600)) { throw 'invalid_job' }
    if ($a.ContainsKey('saveDir')) { $a.saveDir=Resolve-BridgeSaveDirectory $a.saveDir }
    if ($c.ContainsKey('endMarker') -and ($c['endMarker'] -isnot [string] -or !$c['endMarker'].Trim() -or $c['endMarker'] -match '[\r\n]')) { throw 'invalid_job' }
    Set-BridgeModelOrder $r
    $r['implicitModel']=!$r.ContainsKey('model') -and !$r.ContainsKey('modelCandidates')
    if ($r.ContainsKey('modelCandidates')) {
        if ($r.ContainsKey('model') -or !$r['modelCandidates'].Length) { throw 'invalid_job' }
    } else {
        if ($r.ContainsKey('model') -and $r['model'] -isnot [string]) { throw 'invalid_job' }
        if (!$r.ContainsKey('model')) { $r['model']='Auto' }
        $r['modelCandidates']=@($r['model'])
    }
    foreach ($list in @($r,$a)) {
        foreach ($k in 'modelCandidates','expectedNames','excludeNames','gzb64Prefixes') {
            if (!$list.ContainsKey($k)) { continue }
            if ($list[$k] -isnot [array]) { throw 'invalid_job' }
            foreach ($v in $list[$k]) {
                if ($v -isnot [string] -or !$v.Trim() -or $v -match '[\r\n]') { throw 'invalid_job' }
                if ($k -in 'expectedNames','excludeNames' -and $v -match '[\\/:]') { throw 'invalid_job' }
            }
        }
    }
    foreach ($v in @($r['fallbackOnLimit'],$r['allowPlainLinks'],$c['verifyInput'],$c['appendEndMarkerInstruction'],$a['enabled'],$a['allowPartial'],$a['inlineJsonFallback'])) {
        if ($null -ne $v -and $v -isnot [bool]) { throw 'invalid_job' }
    }
    foreach ($v in @($t['totalSec'],$t['stallSec'],$t['stableMs'],$t['incompleteStopSec'],$a['maxCount'])) {
        if ($null -ne $v -and ($v -isnot [int] -or $v -lt 1)) { throw 'invalid_job' }
    }
    if (!$t['incompleteStopSec']) { $t.incompleteStopSec=45 }
    if (!$t['totalSec']) { $t['totalSec']=600 }
    if (!$t['stallSec']) { $t['stallSec']=120 }
    if (!$t.ContainsKey('stuckSec')) { $t.stuckSec=[Math]::Max([double]$t.stallSec,900.0) }
    elseif (($t.stuckSec -isnot [int] -and $t.stuckSec -isnot [long] -and $t.stuckSec -isnot [double] -and $t.stuckSec -isnot [decimal]) -or
        !($t.stuckSec -gt 0) -or [double]::IsInfinity($t.stuckSec) -or [double]::IsNaN($t.stuckSec)) { throw 'invalid_job' }
    if (!$c.ContainsKey('endMarker')) { $c.endMarker='' }
    if (!$t['stableMs']) {
        $t['stableMs']=if ($c.endMarker) { $BridgeMarkerStableMs } else { $BridgeDefaultStableMs }
    }
    if (!$a['maxCount']) { $a['maxCount']=20 }
    if (!$a.ContainsKey('gzb64Prefixes')) { $a['gzb64Prefixes']=@('BRIDGE-ARTIFACT-GZB64') }
    if (!$a.ContainsKey('expectedNames')) { $a['expectedNames']=@() }
    if (!$c.ContainsKey('verifyInput')) { $c['verifyInput']=$true }
    if (!$a.ContainsKey('allowPartial')) { $a.allowPartial=$false }
    if (!$a.ContainsKey('excludeNames')) { $a.excludeNames=@() }
    if (!$a.ContainsKey('enabled')) { $a.enabled=$false }
    $c['timeouts']=$t
    $r['completion']=$c
    $r['artifacts']=$a
    if (!$r.ContainsKey('attachments')) { $r['attachments']=@() }
    if ($sent.Count) {
        if ($r.attachments -isnot [array]) { throw 'invalid_files' }
        $r.attachments=@($r.attachments)+$sent
    }
    $r.maxAttachmentBytes=$MaxAttachmentBytes
    $r['files']=@(Resolve-BridgeAttachments $r['attachments'] $r['allowPlainLinks'] $MaxAttachmentBytes)
    $extra=''
    if ($r.ContainsKey('context')) {
        $extra=if ($r['context'] -is [string]) { $r['context'] } else { ConvertTo-Json -InputObject $r['context'] -Depth 64 -Compress }
    }
    $r['text']=ConvertTo-BridgePrompt $r['prompt'] $extra $r.promptMode
    foreach ($file in $r['files']) { if ($file.plain) { $r['text']+=[Environment]::NewLine+$file.path } }
    $shape=Get-BridgeJsonInstruction $r.responseFormat
    if ($shape) { $r['text']+=[Environment]::NewLine+[Environment]::NewLine+$shape }
    if ($c['appendEndMarkerInstruction'] -and $c['endMarker'] -and !$r['text'].Contains($c['endMarker'])) { $r['text']+=[Environment]::NewLine+'回答の末尾に次の文字列を一度だけ記載してください。'+$c['endMarker'] }
    $r
}
