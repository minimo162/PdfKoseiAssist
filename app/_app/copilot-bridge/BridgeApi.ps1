# 応答を待たせる経路（/v1/chat/completions、/v2/chat）と、途中経過の配信（SSE）。
# どれも受付のループから少しずつ進める。ここでは待たず、送信はすべて非同期の列へ積む。

$BridgeChatIgnored='temperature','top_p','max_tokens','max_completion_tokens','presence_penalty','frequency_penalty',
    'user','seed','metadata','store','stream_options','reasoning_effort'
$BridgeChatKeys='messages','model','stream','response_format','copilot_session_id','copilot_create_session','lease_id','attachments',
    'allow_plain_links','agent_url','output_format','timeout_sec','queue_timeout_sec','idempotency_key'

function New-BridgeReject([int]$Status,[string]$Code) {
    $failure=[Exception]::new($Code)
    $failure.Data['BridgeStatus']=$Status
    $failure
}

function ConvertTo-BridgeApiJson($Value) { ConvertTo-Json -InputObject $Value -Depth 64 -Compress }

function Get-BridgeHeader($Http,[string]$Name) {
    if ($Http.PSObject.Methods['Header']) { $Http.Header($Name) }
}

function ConvertTo-BridgeApiError([string]$Code,[string]$Message,$JobId=$null) {
    @{error=@{message=$Message;type='bridge_error';code=$Code;job_id=$JobId}}
}

# 途中で終わった依頼の理由を、HTTP の状態へ置き換える。
function Get-BridgeFailureStatus([string]$Code) {
    switch ($Code) {
        'signin_required' { return 423 }
        { $_ -in 'untrusted_origin','security_check' } { return 403 }
        { $_ -in 'timeout','stall_timeout','queue_timeout' } { return 408 }
        { $_ -in 'model_limit','model_unavailable','pool_full','service_busy' } { return 503 }
        { $_ -in 'invalid_json_output','input_failed','upload_failed' } { return 422 }
        'cancelled' { return 409 }
        default { return 502 }
    }
}

function Test-BridgeEmptyValue($Value) {
    $null -eq $Value -or ($Value -is [bool] -and !$Value) -or ($Value -is [string] -and !$Value) -or ($Value -is [array] -and !$Value.Count)
}

function ConvertFrom-BridgeChatRequest($Body,$Http) {
    if ($Body -isnot [pscustomobject]) { throw (New-BridgeReject 422 invalid_job) }
    $in=@{}
    foreach ($p in $Body.PSObject.Properties) {
        # null は指定なしと同じに扱う。
        if ($null -eq $p.Value -or $p.Name -cin $BridgeChatIgnored) { continue }
        if ($p.Name -cin $BridgeChatKeys) { $in[$p.Name]=$p.Value; continue }
        $harmless=switch -CaseSensitive ($p.Name) {
            'n' { $p.Value -is [int] -and $p.Value -eq 1 }
            'tool_choice' { $p.Value -is [string] -and $p.Value -ceq 'none' }
            { $_ -cin 'functions','function_call' } { $false }
            default { Test-BridgeEmptyValue $p.Value }
        }
        if (!$harmless) { throw (New-BridgeReject 422 unsupported_parameter) }
    }
    foreach ($name in 'stream','copilot_create_session','allow_plain_links') {
        if ($in.ContainsKey($name) -and $in[$name] -isnot [bool]) { throw (New-BridgeReject 422 invalid_job) }
    }
    foreach ($pair in @(,@('copilot_session_id','X-Copilot-Session-Id'))+@(,@('lease_id','X-Copilot-Lease-Id'))+@(,@('idempotency_key','Idempotency-Key'))) {
        if ($in.ContainsKey($pair[0])) { continue }
        $value=Get-BridgeHeader $Http $pair[1]
        if ($value) { $in[$pair[0]]=$value }
    }
    $format='markdown'
    if ($in.ContainsKey('output_format')) { $format=$in.output_format }
    if ($format -isnot [string] -or $format -cnotin 'markdown','text') { throw (New-BridgeReject 422 invalid_job) }
    # messages がない依頼は、空の prompt と同じく受け付けない。
    if (!$in.ContainsKey('messages')) { throw (New-BridgeReject 422 invalid_job) }
    $job=@{messages=$in.messages}
    if ($in.ContainsKey('model')) {
        if ($in.model -isnot [string]) { throw (New-BridgeReject 422 invalid_job) }
        $job.model=if (!$in.model.Trim() -or $in.model -ceq 'copilot-auto') { 'Auto' } else { $in.model }
    }
    if ($in.ContainsKey('response_format')) {
        if ($in.response_format -isnot [pscustomobject] -or (Get-BridgeField $in.response_format type) -ceq 'markdown') { throw (New-BridgeReject 422 invalid_job) }
        $job.responseFormat=$in.response_format
    }
    if ($in.ContainsKey('timeout_sec')) {
        if ($in.timeout_sec -isnot [int] -or $in.timeout_sec -lt 1 -or $in.timeout_sec -gt 86400) { throw (New-BridgeReject 422 invalid_job) }
        $timeouts=@{totalSec=$in.timeout_sec}
        if ($in.timeout_sec -ge 60) { $timeouts.stallSec=[Math]::Min(120,[int][Math]::Floor($in.timeout_sec / 2)) }
        $job.completion=[pscustomobject]@{timeouts=[pscustomobject]$timeouts}
    }
    $names=@{copilot_session_id='sessionId';lease_id='leaseId';attachments='attachments';allow_plain_links='allowPlainLinks'
        agent_url='agentUrl';queue_timeout_sec='queueTimeoutSec';idempotency_key='idempotencyKey'}
    foreach ($name in $names.Keys) { if ($in.ContainsKey($name)) { $job[$names[$name]]=$in[$name] } }
    @{Body=[pscustomobject]$job;Stream=($in['stream'] -eq $true);CreateSession=($in['copilot_create_session'] -eq $true);Format=$format}
}

function Get-BridgeApiModels {
    $names=@('copilot-auto')+@($shared.Models)
    @{object='list';data=@(foreach ($name in $names) { @{id=$name;object='model';created=0;owned_by='copilot-bridge'} })}
}

function Get-BridgeJobHeaders($Item) {
    $headers=@{'X-Copilot-Job-Id'=$Item.View.jobId}
    if ($Item.SessionId) { $headers['X-Copilot-Session-Id']=$Item.SessionId }
    $headers
}

function Add-BridgeStream($Http,$Item,[string]$Api,[string]$Format,[bool]$Stream,[bool]$CanCancel) {
    if ($Stream -and !$Http.StartSseStream(200,(Get-BridgeJobHeaders $Item))) {
        Send-BridgeError $Http 409 service_busy
        return $false
    }
    $polls.Add(@{Http=$Http;Kind='chat';Id=$Item.View.jobId;Api=$Api;Format=$Format;Stream=$Stream;Json=[bool]$Item['Json']
        # 切断で取り消すのは、結果を受け取り直す手段がない依頼だけ。
        Cancel=$CanCancel -and !$Item.SessionId -and !$Item['IdempotencyKey']
        Seq=-1;Sent='';Last='';Opened=$false;Check=[datetime]::UtcNow;Created=[long]($Item.CreatedUtc-[datetime]'1970-01-01').TotalSeconds})
    $true
}

function Start-BridgeChat($Http,$Body,[string]$Api,[string]$Format,[bool]$Stream,[bool]$CreateSession) {
    if ($Stream -and !$listener.CanStartStream) { Send-BridgeError $Http 409 service_busy; return }
    try { $added=Add-BridgeJob $Body "/$Api/chat" $CreateSession }
    catch {
        if (!$_.Exception.Data['BridgeStatus']) { throw }
        $status=if ($Api -ceq 'v1' -and $_.Exception.Message -ceq 'pool_full') { 503 } else { $_.Exception.Data['BridgeStatus'] }
        Send-BridgeError $Http $status $_.Exception.Message
        return
    }
    if (!(Add-BridgeStream $Http $added.Item $Api $Format $Stream $true)) { $null=Get-BridgeRecord $added.Item.View.jobId $true }
}

# 画面の文字は、続きが届くと末尾の形が変わる。続けて 2 回同じだった先頭のうち、形の決まった所までを返す。
function Get-BridgeStableText([string]$Previous,[string]$Current) {
    $low=0
    $high=[Math]::Min($Previous.Length,$Current.Length)
    while ($low -lt $high) {
        $middle=[int][Math]::Ceiling(($low+$high)/2.0)
        if ([string]::CompareOrdinal($Previous,0,$Current,0,$middle) -eq 0) { $low=$middle } else { $high=$middle-1 }
    }
    $stable=$Current.Substring(0,$low)
    $start=$stable.LastIndexOf("`n")+1
    $head=$stable.Substring(0,$start)
    $tail=$stable.Substring($start)
    $fence=0
    foreach ($m in [regex]::Matches($head,'(?m)^[ \t>]*(`{3,})([^\r\n]*)$')) {
        $size=$m.Groups[1].Length
        if (!$fence) { $fence=$size }
        elseif ($size -ge $fence -and !$m.Groups[2].Value.Trim()) { $fence=0 }
    }
    if (!$fence) {
        # 表・見出し・箇条書き・囲みは、行が終わるまで形が決まらない。
        if ($tail -match '^\s*(?:[|`#>+*=<~\[-]|\d+[.)]?(?:\s|$))') { $tail='' }
        else {
            $masked=[regex]::Replace($tail,'\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|~~[^~]+~~|!?\[[^\]]*\]\([^)]*\)',{ param($m) 'x'*$m.Length })
            $open=[regex]::Match($masked,'[*_`~\[<|\\]|!$')
            if ($open.Success) { $tail=$tail.Substring(0,$open.Index) }
        }
    }
    $stable=($head+$tail).TrimEnd()
    if ($stable.Length -and [char]::IsHighSurrogate($stable[$stable.Length-1])) { $stable=$stable.Substring(0,$stable.Length-1) }
    $stable
}

# 終わった依頼を、返す本文と終わり方にまとめる。reason がなければ失敗として扱う。
function Get-BridgeChatOutcome($Record,$Poll) {
    $code=$null
    $message=$null
    if ($Record.status -ceq 'succeeded') {
        $content=if ($Poll.Json) { $Record.replyJson }
            elseif ($Poll.Format -ceq 'text' -or !$Record.replyMarkdown) { $Record.replyText } else { $Record.replyMarkdown }
        if ($content) { return @{reason='stop';content=[string]$content} }
        $code='empty_reply'
        $message=Get-BridgeMessage $code
    } else {
        $code=if ($Record.error) { $Record.error.code } else { [string]$Record.status }
        $message=if ($Record.error) { $Record.error.message } else { Get-BridgeMessage $code }
        # 途中までの本文があるときだけ、OpenAI の終わり方で返す。形式を約束した JSON では返さない。
        $partial=if ($Poll.Format -ceq 'text' -or !$Record.partialMarkdown) { $Record.partialText } else { $Record.partialMarkdown }
        if ($code -cin 'truncated','refused' -and $partial -and !$Poll.Json) {
            return @{reason=$(if ($code -ceq 'refused') { 'content_filter' } else { 'length' });content=[string]$partial}
        }
    }
    @{reason=$null;code=$code;message=$message}
}

function Get-BridgeChatMeta($Record,[bool]$Full) {
    $meta=@{jobId=$Record.jobId;sessionId=$Record.sessionId;conversationUrl=$Record.conversationUrl;elapsedMs=$Record.elapsedMs
        tabReused=$Record.tabReused;timingsMs=$Record.timingsMs;citations=@($Record.citations)}
    if ($Full) {
        $partial=$Record.status -cne 'succeeded'
        $meta.replyText=if ($partial) { $Record.partialText } else { $Record.replyText }
        $meta.replyMarkdown=if ($partial) { $Record.partialMarkdown } else { $Record.replyMarkdown }
        $meta.parsedJson=$Record.parsedJson
        $meta.codeBlocks=@($Record.codeBlocks)
        $meta.artifacts=@($Record.artifacts)
    }
    $meta
}

function Send-BridgeChatResult($Poll,$Item,$Record) {
    $headers=Get-BridgeJobHeaders $Item
    if ($Poll.Api -ceq 'v2') { $Poll.Http.RespondWithHeaders(200,(ConvertTo-BridgeApiJson $Record),$headers); return }
    $outcome=Get-BridgeChatOutcome $Record $Poll
    if (!$outcome.reason) {
        $Poll.Http.RespondWithHeaders((Get-BridgeFailureStatus $outcome.code),
            (ConvertTo-BridgeApiJson (ConvertTo-BridgeApiError $outcome.code $outcome.message $Record.jobId)),$headers)
        return
    }
    $Poll.Http.RespondWithHeaders(200,(ConvertTo-BridgeApiJson @{id="chatcmpl-$($Record.jobId)";object='chat.completion';created=$Poll.Created
        model=$Record.modelUsed;choices=@(@{index=0;message=@{role='assistant';content=$outcome.content};finish_reason=$outcome.reason})
        copilot=(Get-BridgeChatMeta $Record $true)}),$headers)
}

function New-BridgeChunk($Poll,$Record,$Delta,$Reason=$null,$Meta=$null) {
    $chunk=@{id="chatcmpl-$($Record.jobId)";object='chat.completion.chunk';created=$Poll.Created;model=$Record.modelUsed
        choices=@(@{index=0;delta=$Delta;finish_reason=$Reason})}
    if ($Meta) { $chunk.copilot=$Meta }
    'data: '+(ConvertTo-BridgeApiJson $chunk)+"`n`n"
}

function New-BridgeStreamError([string]$Code,[string]$Message,$JobId) {
    'data: '+(ConvertTo-BridgeApiJson (ConvertTo-BridgeApiError $Code $Message $JobId))+"`n`n"
}

# 積めなかったときは何も変えずに $false を返し、次の回でやり直す。
function Step-BridgeCompletionStream($Poll,$Record,[bool]$Done) {
    $block=''
    $sent=$Poll.Sent
    if (!$Done) {
        if ($Poll.Json) { return $true }
        $text=[string]$(if ($Poll.Format -ceq 'text') { $Record.partialText } else { $Record.partialMarkdown })
        if ($text -ceq $Poll.Last) { return $true }
        # 空に戻るのは、モデルの切り替えか画面の読み直し。続きが前と合うかどうかは、次の本文で決める。
        if ($text -and !$text.StartsWith($sent,[StringComparison]::Ordinal)) {
            $block=New-BridgeStreamError stream_rewritten (Get-BridgeMessage stream_rewritten) $Record.jobId
            if (!$Poll.Http.TryEnqueueSse($block)) { return $false }
            $Poll.Closed=$true
            return $true
        }
        $stable=Get-BridgeStableText $Poll.Last $text
        if ($stable.Length -gt $sent.Length) {
            if (!$Poll.Opened) { $block=New-BridgeChunk $Poll $Record @{role='assistant';content=''} }
            $block+=New-BridgeChunk $Poll $Record @{content=$stable.Substring($sent.Length)}
            if (!$Poll.Http.TryEnqueueSse($block)) { return $false }
            $Poll.Opened=$true
            $Poll.Sent=$stable
        }
        $Poll.Last=$text
        return $true
    }
    $outcome=Get-BridgeChatOutcome $Record $Poll
    if (!$outcome.reason) { $block=New-BridgeStreamError $outcome.code $outcome.message $Record.jobId }
    elseif (!$outcome.content.StartsWith($sent,[StringComparison]::Ordinal)) {
        $block=New-BridgeStreamError stream_rewritten (Get-BridgeMessage stream_rewritten) $Record.jobId
    } else {
        if (!$Poll.Opened) { $block=New-BridgeChunk $Poll $Record @{role='assistant';content=''} }
        if ($outcome.content.Length -gt $sent.Length) { $block+=New-BridgeChunk $Poll $Record @{content=$outcome.content.Substring($sent.Length)} }
        $block+=New-BridgeChunk $Poll $Record @{} $outcome.reason (Get-BridgeChatMeta $Record $false)
        $block+="data: [DONE]`n`n"
    }
    if (!$Poll.Http.TryEnqueueSse($block)) { return $false }
    $Poll.Closed=$true
    $true
}

function New-BridgeEventBlock([string]$Name,$Id,$Data) {
    "event: $Name`nid: $Id`ndata: "+(ConvertTo-BridgeApiJson $Data)+"`n`n"
}

# 本文は毎回全体を載せる。遅い受信側では途中を飛ばしてよく、最後の done だけは必ず届ける。
function Step-BridgeEventStream($Poll,$Record,[bool]$Done) {
    $block=''
    if (!$Poll.Opened) { $block=New-BridgeEventBlock snapshot $Record.progressSeq $Record }
    elseif (!$Done) {
        if ($Poll.Http.QueuedBytes -gt 1MB) { return $false }
        $text=[string]$Record.partialText
        $data=@{replace=!$text.StartsWith($Poll.Last,[StringComparison]::Ordinal)}
        foreach ($name in 'jobId','status','stage','progressSeq','partialText','partialMarkdown','charCount','modelUsed','elapsedMs') { $data[$name]=$Record[$name] }
        $block=New-BridgeEventBlock progress $Record.progressSeq $data
    }
    if ($Done) { $block+=New-BridgeEventBlock done $Record.progressSeq $Record }
    if (!$Poll.Http.TryEnqueueSse($block)) { return $false }
    $Poll.Opened=$true
    $Poll.Last=[string]$Record.partialText
    if ($Done) { $Poll.Closed=$true }
    $true
}

# 待たせている 1 件を進める。相手をしなくてよくなったら $true を返す。
function Step-BridgeChat($Poll) {
    $http=$Poll.Http
    $now=[datetime]::UtcNow
    if ($now -ge $Poll.Check) {
        $Poll.Check=$now.AddMilliseconds(250)
        if ($http.IsClientDisconnected) {
            if ($Poll.Cancel -and $jobs[$Poll.Id]) { $null=Get-BridgeRecord $Poll.Id $true }
            $http.Reject(503,'client_closed')
            return $true
        }
    }
    $item=$jobs[$Poll.Id]
    if (!$item) { $http.Reject(404,'not_found'); return $true }
    $view=$item.View
    if ($view.status -cin 'queued','running' -and (!$Poll.Stream -or $view.progressSeq -eq $Poll.Seq)) { return $false }
    $record=Get-BridgeRecord $Poll.Id $false
    $done=$record.status -cnotin 'queued','running'
    if (!$Poll.Stream) {
        if (!$done) { return $false }
        Send-BridgeChatResult $Poll $item $record
        return $true
    }
    $taken=if ($Poll.Api -ceq 'v1') { Step-BridgeCompletionStream $Poll $record $done } else { Step-BridgeEventStream $Poll $record $done }
    if ($taken) { $Poll.Seq=$record.progressSeq }
    if (!$Poll['Closed']) { return $false }
    $http.CloseStream()
    $true
}

function Stop-BridgePoll($Poll) {
    if ($Poll['Stream'] -and $Poll.Http.IsStreamStarted) {
        $message=Get-BridgeMessage shutdown
        $block=if ($Poll.Api -ceq 'v1') { New-BridgeStreamError shutdown $message $Poll.Id }
            else { New-BridgeEventBlock error 0 (ConvertTo-BridgeApiError shutdown $message $Poll.Id) }
        $null=$Poll.Http.TryEnqueueSse($block)
    }
    $Poll.Http.Reject(503,'shutdown')
}
