. "$PSScriptRoot\BridgeRequest.ps1"
. "$PSScriptRoot\BridgeApi.ps1"
function Get-BridgePendingCount {
    $count = 0
    foreach ($item in $jobs.Values) { if ($item.View.status -eq 'queued') { $count++ } }
    $count
}

function Send-BridgeError($Http,[int]$Status,[string]$Code) {
    $message=Get-BridgeMessage $Code
    # /v1 は OpenAI の形、/v2 は従来の形で返す。
    $body=if ([string](Get-BridgeField $Http Path) -clike '/v1/*') { ConvertTo-BridgeApiError $Code $message }
        else { @{ok=$false;error=@{code=$Code;message=$message}} }
    $Http.Respond($Status,(ConvertTo-Json -InputObject $body -Compress))
}

function Remove-ReleasedBridgeArtifacts($Jobs,$Leases,$Temp) {
    foreach ($item in $Jobs.Values) {
        if (!$item.LeaseId -or $Leases.ContainsKey($item.LeaseId) -or $item.ArtifactsRemoved) { continue }
        $view=$item.View
        if ($view.status -ne 'succeeded' -or !$view.artifacts.Count) { continue }
        try {
            Remove-BridgeDirectory ([IO.Path]::Combine($Temp,$view.jobId))
            $item.ArtifactsRemoved=$true
        } catch [IO.IOException],[UnauthorizedAccessException] {
            # A reader may still hold a file. Leave this job eligible for the next sweep.
            continue
        }
    }
}

function Remove-ExpiredBridgeJobs {
    $cutoff=[datetime]::UtcNow.AddSeconds(-$Options.JobTtlSec)
    foreach ($id in @($jobs.Keys)) {
        $item=$jobs[$id]
        if ($item.View.status -notin 'succeeded','failed','cancelled' -or !$item.FinishedUtc -or $item.FinishedUtc -gt $cutoff) { continue }
        if ($item.LeaseId -and $leases.ContainsKey($item.LeaseId) -and $item.View.artifacts.Count) {
            $heldArtifacts[$id]=$item.LeaseId
        }
        $jobs.Remove($id)
    }
    foreach ($id in @($heldArtifacts.Keys)) {
        if (!$leases.ContainsKey($heldArtifacts[$id])) { $heldArtifacts.Remove($id) }
    }
    $root=[IO.DirectoryInfo]::new($Options.Temp)
    if (!$root.Exists -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($root.Parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    foreach ($dir in $root.GetDirectories()) {
        $id=$dir.Name
        if ($dir.LastWriteTimeUtc -gt $cutoff -or $id -cnotmatch '^[a-f0-9]{32}$' -or $jobs.ContainsKey($id) -or $heldArtifacts.ContainsKey($id) -or
            ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        try { Remove-BridgeDirectory $dir.FullName }
        catch [IO.IOException],[UnauthorizedAccessException] { continue }
        catch { if ($_.Exception.Message -ne 'unsafe_directory') { throw } }
    }
}

function Remove-BridgeSession($Id) {
    $chat=$sessions[$Id]
    $sessions.Remove($Id)
    foreach ($item in $jobs.Values) {
        if ($item.SessionId -eq $Id -and $item.View.status -in 'queued','running') {
            $null=Get-BridgeRecord $item.View.jobId $true
        }
    }
    if ($chat.Slot) { $chat.Slot.Release=$true }
}

function Update-BridgeOwners {
    foreach ($id in @($leases.Keys)) {
        $lease=$leases[$id]
        if (!(Test-BridgeLease $lease)) { $leases.Remove($id) }
    }
    foreach ($id in @($sessions.Keys)) {
        $chat=$sessions[$id]
        $idle=if ($chat['IdleSec']) { $chat.IdleSec } else { $Options.SessionIdleSec }
        # lease のないセッションは持ち主を見張れないので、使われなくなってからの時間だけで片付ける。
        if (($chat.LeaseId -and !$leases.ContainsKey($chat.LeaseId)) -or
            (!$chat.Pending -and ([datetime]::UtcNow-$chat.Last).TotalSeconds -ge $idle)) {
            Remove-BridgeSession $id
        }
    }
    Remove-ReleasedBridgeArtifacts $jobs $leases $Options.Temp
    Remove-ExpiredBridgeJobs
}

function Test-BridgeLease($Lease) {
    if ($Lease['ExpiresAt'] -and $Lease.ExpiresAt -le [datetime]::UtcNow) { return $false }
    !$Lease.ProcessId -or (Test-BridgeProcess $Lease.ProcessId $Lease.Started)
}

# clientPid があればそのプロセスの終了まで、なければ ttlSec の間だけ有効。leaseId を渡すと期限を延ばす。
function New-BridgeLease($Body) {
    $ttl=Get-BridgeField $Body ttlSec 300
    if ($ttl -isnot [int] -or $ttl -lt 15 -or $ttl -gt 3600) { throw (New-BridgeReject 422 invalid_ttl) }
    $expires=[datetime]::UtcNow.AddSeconds($ttl)
    $id=Get-BridgeField $Body leaseId
    if ($null -ne $id) {
        if ($id -isnot [string] -or !$leases.ContainsKey($id) -or !(Test-BridgeLease $leases[$id])) { throw (New-BridgeReject 404 unknown_lease) }
        $lease=$leases[$id]
        # プロセスだけで見張っている lease に、後から期限を付けて短くしない。
        if ($lease['ExpiresAt']) { $lease.ExpiresAt=$expires }
    } else {
        $owner=Get-BridgeField $Body clientPid
        $start=Get-BridgeField $Body clientStartTimeUtc
        $name=Get-BridgeField $Body clientName
        $started=$null
        try {
            if ($null -eq $name -and $null -eq $start) { $name='default' }
            if ($name -isnot [string] -or !(Test-BridgeClientName $name)) { throw 'invalid_client' }
            if ($null -ne $owner) {
                if ($owner -isnot [int] -or $owner -le 0) { throw 'invalid_client' }
                if ($null -ne $start) { $started=[datetime]::Parse($start).ToUniversalTime() }
                else {
                    $process=[Diagnostics.Process]::GetProcessById($owner)
                    try { $started=$process.StartTime.ToUniversalTime() } finally { $process.Dispose() }
                }
                if (!(Test-BridgeProcess $owner $started)) { throw 'invalid_client' }
            } elseif ($null -ne $start) { throw 'invalid_client' }
        } catch { throw (New-BridgeReject 422 invalid_client) }
        $lease=@{ProcessId=$owner;Started=$started;ClientName=$name;ClientKey=$name.ToLowerInvariant();ExpiresAt=$null}
        if ($null -eq $owner -or $null -ne (Get-BridgeField $Body ttlSec)) { $lease.ExpiresAt=$expires }
        $id=New-BridgeHex 16
        $leases[$id]=$lease
        $shared.Leased=$true
    }
    $result=@{ok=$true;leaseId=$id}
    if ($lease['ExpiresAt']) { $result.expiresAtUtc=$lease.ExpiresAt.ToString('o') }
    $result
}

function New-BridgeSession($LeaseId,$ResumeUrl,$IdleSec) {
    if ($sessions.Count -ge $slots.Count) { throw (New-BridgeReject 409 pool_full) }
    $id=New-BridgeHex 16
    $sessions[$id]=[hashtable]::Synchronized(@{LeaseId=$LeaseId;Slot=$null;Last=[datetime]::UtcNow;Pending=0
        ResumeUrl=$ResumeUrl;ConversationUrl=$null;IdleSec=$IdleSec;Turns=0})
    $id
}

function Find-BridgeIdempotentJob([string]$Key) {
    foreach ($item in $jobs.Values) { if ($item['IdempotencyKey'] -ceq $Key) { return $item } }
}

# 依頼を確かめて列に加える。受けられないときは、HTTP の状態を持たせた例外を投げる。
function Add-BridgeJob($Body,[string]$Route,[bool]$CreateSession=$false) {
    $key=Get-BridgeField $Body idempotencyKey
    if ($key -is [string]) {
        $known=Find-BridgeIdempotentJob "$Route $key"
        if ($known) { return @{Item=$known;Duplicate=$true} }
    }
    if ($shared.State -eq 'untrusted_origin') { throw (New-BridgeReject 403 untrusted_origin) }
    if ($shared.State -eq 'signin_required') { throw (New-BridgeReject 423 signin_required) }
    $asked=Get-BridgeField $Body sessionId
    $chat=if ($asked -is [string]) { $sessions[$asked] }
    $continuing=[bool]($chat -and ($chat.ConversationUrl -or $chat.Pending -gt 0 -or [int]$chat['Turns'] -gt 0))
    try { $r=ConvertTo-BridgeJobRequest $Body $Options.MaxAttachmentBytes $continuing }
    catch {
        $code=$_.Exception.Message
        if ($code -in 'untrusted_origin','signin_required') { throw (New-BridgeReject 403 $code) }
        if ($code -notin 'invalid_files','unsupported_content_part','unsupported_json_schema') { $code='invalid_job' }
        throw (New-BridgeReject 422 $code)
    }
    if ($r['leaseId'] -and !$leases.ContainsKey($r['leaseId'])) { throw (New-BridgeReject 422 invalid_client) }
    if ($CreateSession -and !$r['sessionId']) {
        if ($r['agentUrl']) { throw (New-BridgeReject 422 invalid_job) }
        $r.sessionId=New-BridgeSession $r['leaseId'] $null $null
    }
    $chat=$null
    if ($r['sessionId']) {
        $chat=$sessions[$r['sessionId']]
        if (!$chat -or ($chat.LeaseId -and $chat.LeaseId -ne $r['leaseId'])) { throw (New-BridgeReject 422 invalid_session) }
        $chat.Pending++
    }
    $id=New-BridgeHex 16
    $conversation=$null
    if ($chat) { $conversation=$chat.ConversationUrl }
    $view=[hashtable]::Synchronized(@{
        jobId=$id;sessionId=$r['sessionId'];conversationUrl=$conversation;status='queued';stage='queued';elapsedMs=0;replyText=$null;modelUsed=$null
        partialText='';charCount=0;artifacts=@();partialArtifacts=@();error=$null
        replyMarkdown=$null;partialMarkdown='';codeBlocks=@();citations=@();replyJson=$null;parsedJson=$null;progressSeq=1;tabReused=$false
        timingsMs=@{queueMs=0;prepareMs=0;inputMs=0;waitMs=0;totalMs=0}
        completionInfo=@{endMarkerMatched=$false;truncated=$false;refused=$false;finishReason=$null}
    })
    $item=[hashtable]::Synchronized(@{
        LeaseId=$r['leaseId'];SessionId=$r['sessionId'];ArtifactsRemoved=$false
        Chat=$chat;FinishedUtc=$null;CreatedUtc=[datetime]::UtcNow;Order=[Diagnostics.Stopwatch]::GetTimestamp()
        IdempotencyKey=$(if ($r['idempotencyKey']) { "$Route $($r.idempotencyKey)" })
        Json=(Test-BridgeJsonFormat $r['responseFormat'])
        # 誰にもつながれていない呼び出しだけ、終わった後もしばらくホストを残す。
        Grace=(!$leases.Count)
        View=$view;Request=$r;Cancel=$false;Finishing=$false;Timer=[Diagnostics.Stopwatch]::StartNew()
    })
    $jobs[$id]=$item
    $queue.Add($item)
    # つないだだけでは Edge を起動しない。一度でも依頼があれば、次のために 1 枚は裏で用意しておく。
    $shared.Target=[Math]::Max(1,[int]$shared.Target)
    @{Item=$item;Duplicate=$false}
}

function Submit-BridgeRequest($Body) {
    try { $added=Add-BridgeJob $Body '/v2/jobs' }
    catch {
        if (!$_.Exception.Data['BridgeStatus']) { throw }
        Send-BridgeError $http $_.Exception.Data['BridgeStatus'] $_.Exception.Message
        return
    }
    $view=$added.Item.View
    if ($added.Duplicate) {
        $code=if ($view.status -in 'queued','running') { 202 } else { 200 }
        $http.Respond($code,(ConvertTo-Json -InputObject @{jobId=$view.jobId;status=$view.status;deduplicated=$true} -Compress))
        return
    }
    $http.Respond(202,(ConvertTo-Json -InputObject @{jobId=$view.jobId;status='queued'} -Compress))
}

# まだ割り当てていない依頼を、画面に触れずに終わらせる。
function Complete-BridgeQueuedJob($Item,[string]$Status,[string]$Code) {
    $view=$Item.View
    $Item.Chat=$null
    $Item.Request=$null
    $view.completionInfo=@{endMarkerMatched=$false;truncated=$false;refused=$false;finishReason=$Code}
    $view.elapsedMs=[int]$Item.Timer.ElapsedMilliseconds
    $view.timingsMs=@{queueMs=$view.elapsedMs;prepareMs=0;inputMs=0;waitMs=0;totalMs=$view.elapsedMs}
    if ($Status -ceq 'failed') { $view.error=@{code=$Code;message=(Get-BridgeMessage $Code)} }
    $view.stage=$Status
    $view.progressSeq++
    $Item.FinishedUtc=[datetime]::UtcNow
    $view.status=$Status
}

function Get-BridgeRecord($Id,$Cancel) {
    $item=$jobs[$Id]
    if (!$item) { Send-BridgeError $http 404 'not_found'; return }
    [Threading.Monitor]::Enter($item.SyncRoot)
    try {
        $view=$item.View
        if ($Cancel -and !$item.Finishing) {
            if ($view.status -eq 'queued') { Complete-BridgeQueuedJob $item cancelled cancelled }
            elseif ($view.status -eq 'running') { $item.Cancel=$true }
        }
        $record=$view.Clone()
        if ($record.status -in 'queued','running') { $record.elapsedMs=[int]$item.Timer.ElapsedMilliseconds }
        $record
    } finally { [Threading.Monitor]::Exit($item.SyncRoot) }
}

function Set-BridgeQueueTime($Item) {
    $Item.MarkStart=[long]$Item.Timer.ElapsedMilliseconds
    $Item.View.timingsMs=@{queueMs=$Item.MarkStart;prepareMs=0;inputMs=0;waitMs=0;totalMs=0}
}

function Get-BridgeJobList([string]$Status,[int]$Limit) {
    $found=@($jobs.Values | Where-Object { !$Status -or $_.View.status -ceq $Status } | Sort-Object { $_.Order } -Descending | Select-Object -First $Limit)
    @{jobs=@(foreach ($item in $found) {
        $record=Get-BridgeRecord $item.View.jobId $false
        $row=@{leaseId=$item.LeaseId}
        foreach ($name in 'jobId','status','stage','sessionId','modelUsed','elapsedMs','tabReused','charCount','progressSeq','error') { $row[$name]=$record[$name] }
        $row
    })}
}

function Update-BridgeSlots {
    foreach ($slot in $slots) {
        if ($slot.Task -or !$slot.Assigned) { continue }
        $chat=$slot.Assigned
        $chat.Pending--
        $chat.Last=[datetime]::UtcNow
        $slot.Assigned=$null
        if (!$slot.Warm -and !$slot.Retain -and $slot.Owner -and $sessions.ContainsKey($slot.Owner)) { Remove-BridgeSession $slot.Owner }
    }
    # 使い終えたタブを戻している間は短いので、新しいタブを開くより待つほうが早い。
    $returning=0
    $limit=[datetime]::UtcNow.AddSeconds(-8)
    foreach ($slot in $slots) { if ($slot['Recycling'] -and $slot.Recycling -gt $limit) { $returning++ } }
    foreach ($item in $queue.ToArray()) {
        $chat=$null
        if ($item.SessionId) { $chat=$sessions[$item.SessionId] }
        if ($item.View.status -eq 'cancelled') {
            if ($chat) { $chat.Pending-- }
            [void]$queue.Remove($item)
            continue
        }
        $wait=[int](Get-BridgeField $item.Request queueTimeoutSec 0)
        if ($wait -and $item.Timer.Elapsed.TotalSeconds -ge $wait) {
            if ($chat) { $chat.Pending--; $chat.Last=[datetime]::UtcNow }
            Complete-BridgeQueuedJob $item failed queue_timeout
            [void]$queue.Remove($item)
            continue
        }
        if ($chat -and $chat.Slot) { $slot=$chat.Slot }
        else {
            # 使い回せるタブ、用意だけしたタブ、これから開くタブの順に選ぶ。
            $slot=$null
            $rank=0
            foreach ($candidate in $slots) {
                if ($candidate.Task -or $candidate.Assigned -or $candidate.Owner -or $candidate.Release) { continue }
                $value=if (!$candidate.Warm) { 1 } elseif ($candidate['Used']) { 3 } else { 2 }
                if ($value -gt $rank) { $slot=$candidate; $rank=$value }
            }
            if ($rank -le 1 -and $returning -gt 0) { $returning--; continue }
        }
        if (!$slot -or $slot.Task -or $slot.Assigned -or $slot.Release) { continue }
        if ($chat) {
            $chat.Slot=$slot
            $slot.Owner=$item.SessionId
            $slot.Assigned=$chat
        }
        [void]$queue.Remove($item)
        if ($chat) { $item.View.conversationUrl=$chat.ConversationUrl }
        Set-BridgeQueueTime $item
        $item.View.progressSeq++
        $item.View.stage='preparing'
        $item.View.status='running'
        $slot.Task=$item
    }
    if ($shared.SigningIn -or $shared.State -in 'error','signin_required','untrusted_origin') { return }
    $ready=0
    foreach ($slot in $slots) {
        if ($slot.Task -eq 'warm' -or (!$slot.Task -and $slot.Warm -and !$slot.Owner)) { $ready++ }
    }
    foreach ($slot in $slots) {
        if ($ready -ge $shared.Target) { break }
        if (!$slot.Owner -and !$slot.Task -and !$slot.Warm -and !$slot.Release) {
            $slot.Task='warm'
            $ready++
        }
    }
}

function Get-BridgeHealth {
    $busy=$warm=$warming=0
    foreach ($slot in $slots) {
        if ($slot.Task -eq 'warm') { $warming++ }
        elseif ($slot.Task) { $busy++ }
        elseif ($slot.Warm -and !$slot.Owner) { $warm++ }
    }
    $state=$shared.State
    if ($state -notin 'error','signin_required','untrusted_origin') {
        if ($busy) { $state='busy' } elseif ($warming) { $state='warming' }
    }
    @{ok=$true;version=$BridgeVersion;clientName=$Options.ClientName;resident=[bool]$Resident;protocolVersion=2;state=$state;trustedOrigins=$BridgeOrigins
      pool=@{total=$slots.Count;busy=$busy;idle=($slots.Count-$busy-$warming);warm=$warm}
      activeSessions=$sessions.Count;leases=$leases.Count;queuedJobs=(Get-BridgePendingCount)
      profileLockState=$shared.ProfileLock;transport=$Options.Transport;message=(Get-BridgeMessage $state)}
}

function Get-BridgeModels {
    Sync-BridgeLimits
    $models=foreach ($name in $shared.Models) {
        $until=$shared.Limits[$name]
        if ($until -and [datetime]::Parse($until).ToUniversalTime() -le [datetime]::UtcNow) { $until=$null }
        @{name=$name;cooldownUntil=$until}
    }
    @{models=@($models)}
}

function Read-BridgeQuery([string]$Text) {
    $query=@{}
    foreach ($pair in $Text.Split('&')) {
        $name,$value=$pair.Split('=',2)
        if ($name) { $query[$name]=$value }
    }
    $query
}

function Invoke-BridgeRoute($http) {
    $body=$null
    if ($http.Body) {
        try { $body=ConvertFrom-Json -InputObject $http.Body -ErrorAction Stop }
        catch { Send-BridgeError $http 400 invalid_json; return }
        if (!$http.Body.TrimStart().StartsWith('{')) { Send-BridgeError $http 400 invalid_json; return }
    }
    switch -CaseSensitive -Regex ("$($http.Method) $($http.Path)") {
        '^GET /v2/health$' { return Get-BridgeHealth }
        '^POST /v2/signin$' {
            $seconds=300
            if ($body -and $body.PSObject.Properties['timeoutSec']) { $seconds=$body.timeoutSec }
            if ($seconds -isnot [int] -or $seconds -lt 10 -or $seconds -gt 3600) { Send-BridgeError $http 422 invalid_timeout;return }
            if ($shared.SigningIn) { Send-BridgeError $http 409 service_busy;return }
            $slot=$slots | Where-Object { !$_.Task -and !$_.Assigned -and !$_.Release } | Select-Object -First 1
            if (!$slot) { Send-BridgeError $http 409 service_busy;return }
            $signin=[hashtable]::Synchronized(@{End=[datetime]::UtcNow.AddSeconds($seconds);Result=$null})
            $shared.SigningIn=$signin
            $polls.Add(@{Http=$http;Signin=$signin})
            $slot.Task='signin'
            return
        }
        '^POST /v2/warmup$' {
            $target=1
            if ($body -and $body.PSObject.Properties['targetReadyTabs']) { $target=$body.targetReadyTabs }
            if ($target -isnot [int] -or $target -lt 1 -or $target -gt $slots.Count) { Send-BridgeError $http 422 invalid_target; return }
            $shared.Target=[Math]::Max([int]$shared.Target,$target)
            if ($shared.State -ne 'ready') { $shared.State='warming' }
            return @{ok=$true;targetReadyTabs=$shared.Target}
        }
        '^GET /v2/models$' {
            if ($shared.Models.Count) { return Get-BridgeModels }
            $shared.Target=[Math]::Max(1,[int]$shared.Target)
            $polls.Add(@{Http=$http;Id=$null;End=[datetime]::UtcNow.AddSeconds(45)})
            return
        }
        '^POST /v2/jobs$' { return Submit-BridgeRequest $body }
        '^GET /v2/jobs(?:\?((?:status|limit)=[a-z0-9]*(?:&(?:status|limit)=[a-z0-9]*)?))?$' {
            $query=Read-BridgeQuery $Matches[1]
            $limit=if ($query.ContainsKey('limit')) { $query.limit } else { '50' }
            if ($limit -cnotmatch '\A[0-9]{1,3}\z' -or [int]$limit -lt 1 -or [int]$limit -gt 100 -or
                ($query.ContainsKey('status') -and $query.status -cnotin 'queued','running','succeeded','failed','cancelled')) {
                Send-BridgeError $http 422 invalid_query
                return
            }
            return Get-BridgeJobList $query['status'] ([int]$limit)
        }
        '^GET /v2/jobs/([a-f0-9]{32})(?:\?((?:waitMs|afterSeq)=[0-9]{1,18}(?:&(?:waitMs|afterSeq)=[0-9]{1,18})?))?$' {
            $id=$Matches[1]
            $query=Read-BridgeQuery $Matches[2]
            $ms=[long]$query['waitMs']
            if ($ms -gt 5000) { Send-BridgeError $http 422 invalid_wait; return }
            $after=if ($query.ContainsKey('afterSeq')) { [long]$query.afterSeq } else { [long]::MaxValue }
            $record=Get-BridgeRecord $id $false
            if ($record -and $ms -and $record.status -in 'queued','running' -and $record.progressSeq -le $after) {
                $polls.Add(@{Http=$http;Id=$id;After=$after;End=[datetime]::UtcNow.AddMilliseconds($ms)})
                return
            }
            return $record
        }
        '^GET /v2/jobs/([a-f0-9]{32})/events$' {
            $item=$jobs[$Matches[1]]
            if (!$item) { Send-BridgeError $http 404 not_found; return }
            $null=Add-BridgeStream $http $item v2 markdown $true $false
            return
        }
        '^POST /v2/chat$' {
            $flags=@{createSession=$false;stream=$false}
            foreach ($name in @($flags.Keys)) {
                if (!$body -or !$body.PSObject.Properties[$name]) { continue }
                if ($body.$name -isnot [bool]) { Send-BridgeError $http 422 invalid_job; return }
                $flags[$name]=$body.$name
                $body.PSObject.Properties.Remove($name)
            }
            Start-BridgeChat $http $body v2 markdown $flags.stream $flags.createSession
            return
        }
        '^POST /v1/chat/completions$' {
            try { $chat=ConvertFrom-BridgeChatRequest $body $http }
            catch {
                if (!$_.Exception.Data['BridgeStatus']) { throw }
                Send-BridgeError $http $_.Exception.Data['BridgeStatus'] $_.Exception.Message
                return
            }
            Start-BridgeChat $http $chat.Body v1 $chat.Format $chat.Stream $chat.CreateSession
            return
        }
        '^GET /v1/models(\?refresh=[01])?$' {
            # 一覧をまだ読んでいなくても待たせない。画面から読み直すのは refresh=1 のときだけ。
            if ($Matches[1] -cne '?refresh=1' -or $shared.ModelsScanned) { return Get-BridgeApiModels }
            $shared.Target=[Math]::Max(1,[int]$shared.Target)
            $polls.Add(@{Http=$http;Id=$null;Api='v1';End=[datetime]::UtcNow.AddSeconds(45)})
            return
        }
        '^POST /v2/jobs/([a-f0-9]{32})/cancel$' { return Get-BridgeRecord $Matches[1] $true }
        '^POST /v2/lease$' {
            try { return New-BridgeLease $body }
            catch {
                if (!$_.Exception.Data['BridgeStatus']) { throw }
                Send-BridgeError $http $_.Exception.Data['BridgeStatus'] $_.Exception.Message
                return
            }
        }
        '^POST /v2/(release|sessions)$' {
            $op=$Matches[1]
            $lease=Get-BridgeField $body leaseId
            if ($null -ne $lease -or $op -eq 'release') {
                if ($lease -isnot [string] -or !$leases.ContainsKey($lease)) { Send-BridgeError $http 404 unknown_lease; return }
                if (!(Test-BridgeLease $leases[$lease])) {
                    Update-BridgeOwners
                    Send-BridgeError $http 404 unknown_lease
                    return
                }
            }
            if ($op -eq 'release') {
                $leases.Remove($lease)
                Update-BridgeOwners
                return @{ok=$true;leases=$leases.Count;resident=[bool]$Resident}
            }
            $idle=Get-BridgeField $body idleSec
            if ($null -ne $idle -and ($idle -isnot [int] -or $idle -lt 60 -or $idle -gt 3600)) { Send-BridgeError $http 422 invalid_idle; return }
            $resume=$null
            if ($body -and $body.PSObject.Properties['resumeUrl']) {
                try { $resume=Get-BridgeConversationUrl $body.resumeUrl }
                catch {
                    if ($_.Exception.Message -eq 'untrusted_origin') { Send-BridgeError $http 403 untrusted_origin }
                    else { Send-BridgeError $http 422 invalid_resume }
                    return
                }
            }
            try { return @{sessionId=(New-BridgeSession $lease $resume $idle)} }
            catch {
                if (!$_.Exception.Data['BridgeStatus']) { throw }
                Send-BridgeError $http $_.Exception.Data['BridgeStatus'] $_.Exception.Message
                return
            }
        }
        '^(GET|DELETE) /v2/sessions/([a-f0-9]{32})$' {
            $id=$Matches[2]
            if (!$sessions.ContainsKey($id)) { Send-BridgeError $http 404 unknown_session; return }
            if ($http.Method -eq 'DELETE') { Remove-BridgeSession $id; return @{ok=$true} }
            if (!$sessions[$id].LeaseId) { $sessions[$id].Last=[datetime]::UtcNow }
            return @{sessionId=$id;leaseId=$sessions[$id].LeaseId;conversationUrl=$sessions[$id].ConversationUrl}
        }
        '^POST /v2/shutdown$' {
            Update-BridgeOwners
            if ($body -and $body.PSObject.Properties['leaseId']) {
                if ($body.leaseId -isnot [string]) { Send-BridgeError $http 422 invalid_client; return }
                $leases.Remove($body.leaseId)
                Update-BridgeOwners
            }
            if ($leases.Count) { Send-BridgeError $http 409 active_leases; return }
            $shared.Exit=$true
            return @{ok=$true}
        }
        default { Send-BridgeError $http 404 not_found; return }
    }
}

function Complete-BridgePolls {
    foreach ($poll in $polls.ToArray()) {
        if ($poll['Kind'] -ceq 'chat') {
            try { $finished=Step-BridgeChat $poll }
            catch {
                # 1 件の配信の失敗で、受付を止めない。
                Send-BridgeError $poll.Http 500 internal_error
                $finished=$true
            }
            if ($finished) {
                [void]$polls.Remove($poll)
                $item=$jobs[$poll.Id]
                if ($item -and $item['Grace']) { $shared.GraceUntil=[datetime]::UtcNow.AddSeconds($BridgeGraceSec) }
            }
            continue
        }
        if ($poll['Signin']) {
            $code=$poll.Signin.Result
            if (!$code) { continue }
            $shared.SigningIn=$null
            if ($code -eq 'ready') { $poll.Http.Respond(200,'{"ok":true,"state":"ready"}') }
            else {
                $status=switch ($code) { 'signin_timeout' {408} 'untrusted_origin' {403} default {503} }
                Send-BridgeError $poll.Http $status $code
            }
            [void]$polls.Remove($poll)
            continue
        }
        if ($poll.Id) {
            $view=$jobs[$poll.Id].View
            if ($view.status -in 'queued','running' -and $view.progressSeq -le $poll.After -and [datetime]::UtcNow -lt $poll.End) { continue }
            $result=Get-BridgeRecord $poll.Id $false
        } elseif ($poll['Api'] -ceq 'v1' -and $shared.ModelsScanned) { $result=Get-BridgeApiModels }
        elseif ($poll['Api'] -cne 'v1' -and $shared.Models.Count) { $result=Get-BridgeModels }
        elseif ([datetime]::UtcNow -lt $poll.End -and $shared.State -notin 'error','untrusted_origin','signin_required') { continue }
        else { Send-BridgeError $poll.Http 503 models_unavailable; [void]$polls.Remove($poll); continue }
        $poll.Http.Respond(200,(ConvertTo-Json -InputObject $result -Depth 64 -Compress))
        [void]$polls.Remove($poll)
    }
}

# 常駐しないホストが、もう誰にも使われていないか。裏で用意しているだけのタブは、使われているうちに入れない。
$BridgeGraceSec=30
function Test-BridgeHostIdle([datetime]$Now) {
    if ($polls.Count -or ($shared['GraceUntil'] -and $shared.GraceUntil -gt $Now)) { return $false }
    foreach ($chat in $sessions.Values) { if (!$chat.LeaseId) { return $false } }
    foreach ($item in $jobs.Values) {
        if ($item.View.status -in 'queued','running') { return $false }
        if ($item['Grace'] -and $item.FinishedUtc -and $item.FinishedUtc.AddSeconds($BridgeGraceSec) -gt $Now) { return $false }
    }
    $true
}

function Start-BridgeServer($Options,$Port,$Resident) {
    $leases=@{}
    $sessions=@{}
    $jobs=@{}
    $heldArtifacts=@{}
    $queue=[Collections.Generic.List[object]]::new()
    $polls=[Collections.Generic.List[object]]::new()
    $limits=[hashtable]::Synchronized(@{})
    $cache=Join-Path $Options.StateDir 'cooldown.json'
    $shared=[hashtable]::Synchronized(@{
        Exit=$false;SigningIn=$null;Leased=$false;State='idle';Target=0;Models=@();ModelsScanned=$false;ModelScanLock=[object]::new();Limits=$limits;Cache=$cache
        Browser=@{Child=$null;Socket=$null;Sequence=0;Events=[Collections.Generic.List[object]]::new()}
        ProfileLock='free';DownloadLock=[object]::new()
    })
    $slots=@(0..($Options.PoolSize-1) | ForEach-Object {
        [hashtable]::Synchronized(@{Index=$_;Task=$null;Owner=$null;Release=$false;Retain=$false;Warm=$false;Used=$false;Recycling=$null;Assigned=$null})
    })
    $pool=[runspacefactory]::CreateRunspacePool(1,$slots.Count)
    $pool.ApartmentState='STA'
    $listener=$null
    $token=New-BridgeHex 32
    $stateFile=Join-Path $Options.StateDir 'bridge.json'
    $tokenFile=Join-Path $Options.StateDir 'bridge.token'
    try {
        $listener=[CopilotBridge.BridgeHttp]::new($Port,$token)
        $pool.Open()
        foreach ($slot in $slots) {
            $worker=[powershell]::Create()
            $worker.RunspacePool=$pool
            $null=$worker.AddCommand("$PSScriptRoot\BridgeWorker.ps1").AddArgument($shared).AddArgument($Options).AddArgument($slot)
            $slot['Worker']=$worker
            $slot['Async']=$worker.BeginInvoke()
        }
        $info=@{version=$BridgeVersion;clientName=$Options.ClientName;resident=[bool]$Resident;pid=$PID;startTimeUtc=[Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().ToString('o')
            host='127.0.0.1';port=$listener.Port;tokenFile='bridge.token'}
        Write-BridgeState $tokenFile $token
        Write-BridgeState $stateFile (ConvertTo-Json -InputObject $info -Compress)
        $last=[datetime]::UtcNow
        $sweep=$last
        $expiry=$last.AddSeconds(60)
        while (!$shared.Exit) {
            foreach ($slot in $slots) { if ($slot['Async'].IsCompleted) { throw 'worker_stopped' } }
            Update-BridgeSlots
            Complete-BridgePolls
            $http=$listener.Poll()
            if ($http) {
                try {
                    $response=Invoke-BridgeRoute $http
                    if ($null -ne $response) { $http.Respond(200,(ConvertTo-Json -InputObject $response -Compress -Depth 64)) }
                } catch { Send-BridgeError $http 500 'internal_error' }
            } else { Start-Sleep -Milliseconds 5 }
            $now=[datetime]::UtcNow
            $expiry=Update-BridgeDeadline $expiry $last $now
            $last=$now
            if ($now -ge $sweep) {
                Update-BridgeOwners
                $sweep=$now.AddSeconds(1)
            }
            if (!$Resident -and !$shared.SigningIn -and !$leases.Count -and ($shared.Leased -or $now -ge $expiry) -and
                (Test-BridgeHostIdle $now)) { break }
        }
    } finally {
        $shared.Exit=$true
        # 開いている配信を閉じてから受付を止める。止めるときに、残りの送信を短い時間だけ待つ。
        foreach ($poll in $polls) { Stop-BridgePoll $poll }
        if ($listener) { $listener.Dispose() }
        # 待つのは全部のスロットを合わせて 5 秒まで。残ったものは、まとめて止めてから片付ける。
        $closing=[Diagnostics.Stopwatch]::StartNew()
        $late=@(foreach ($slot in $slots) {
            if ($slot['Async'] -and !$slot['Async'].AsyncWaitHandle.WaitOne([int][Math]::Max(0,5000-$closing.ElapsedMilliseconds))) { $slot }
        })
        foreach ($slot in $late) { $null=$slot['Worker'].BeginStop($null,$null) }
        foreach ($slot in $slots) { if ($slot['Worker']) { $slot['Worker'].Dispose() } }
        $pool.Dispose()
        if ($Options.Transport -ceq 'cdp') {
            try {
                . "$PSScriptRoot\BridgeCdp.ps1"
                Stop-BridgeBrowser $shared.Browser -Group $Options['Group']
            } catch { Write-Warning 'Edge shutdown fallback' }
        }
        if ($shared.Browser.Socket) { $shared.Browser.Socket.Dispose() }
        if ($shared.Browser.Child) { $shared.Browser.Child.Dispose() }
        Invoke-BridgeFileOperation { [IO.File]::Delete($stateFile) }
        Invoke-BridgeFileOperation { [IO.File]::Delete($tokenFile) }
    }
}
