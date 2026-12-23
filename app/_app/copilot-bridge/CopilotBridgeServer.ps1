. "$PSScriptRoot\BridgeRequest.ps1"
function Get-BridgePendingCount {
    $count = 0
    foreach ($item in $jobs.Values) { if ($item.View.status -eq 'queued') { $count++ } }
    $count
}

function Send-BridgeError($Http,[int]$Status,[string]$Code) {
    $json=ConvertTo-Json -InputObject @{ok=$false;error=@{code=$Code;message=(Get-BridgeMessage $Code)}} -Compress
    $Http.Respond($Status,$json)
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
        if (!(Test-BridgeProcess $lease.ProcessId $lease.Started)) { $leases.Remove($id) }
    }
    foreach ($id in @($sessions.Keys)) {
        $chat=$sessions[$id]
        if (!$leases.ContainsKey($chat.LeaseId) -or
            (!$chat.Pending -and ([datetime]::UtcNow-$chat.Last).TotalSeconds -ge $Options.SessionIdleSec)) {
            Remove-BridgeSession $id
        }
    }
    Remove-ReleasedBridgeArtifacts $jobs $leases $Options.Temp
    Remove-ExpiredBridgeJobs
}

function Submit-BridgeRequest($Body) {
    switch ($shared.State) {
        'untrusted_origin' { Send-BridgeError $http 403 'untrusted_origin'; return }
        'signin_required' { Send-BridgeError $http 423 'signin_required'; return }
    }
    try { $r=ConvertTo-BridgeJobRequest $Body $Options.MaxAttachmentBytes }
    catch {
        if ($_.Exception.Message -in 'untrusted_origin','signin_required') {
            Send-BridgeError $http 403 $_.Exception.Message
            return
        }
        $code=if ($_.Exception.Message -eq 'invalid_files') { 'invalid_files' } else { 'invalid_job' }
        Send-BridgeError $http 422 $code
        return
    }
    if ($r['leaseId'] -and !$leases.ContainsKey($r['leaseId'])) { Send-BridgeError $http 422 invalid_client; return }
    $chat=$null
    if ($r['sessionId']) {
        $chat=$sessions[$r['sessionId']]
        if (!$chat -or $chat.LeaseId -ne $r['leaseId']) { Send-BridgeError $http 422 invalid_session; return }
        $chat.Pending++
    }
    $id=New-BridgeHex 16
    $conversation=if ($chat) { $chat.ConversationUrl } elseif ($r['agentUrl']) { $null }
    $view=[hashtable]::Synchronized(@{
        jobId=$id;conversationUrl=$conversation;status='queued';stage='queued';elapsedMs=0;replyText=$null;modelUsed=$null
        partialText='';charCount=0;artifacts=@();partialArtifacts=@();error=$null
        completionInfo=@{endMarkerMatched=$false;truncated=$false;refused=$false;finishReason=$null}
    })
    $item=[hashtable]::Synchronized(@{
        LeaseId=$r['leaseId'];SessionId=$r['sessionId'];ArtifactsRemoved=$false
        Chat=$chat;FinishedUtc=$null
        View=$view;Request=$r;Cancel=$false;Finishing=$false;Timer=[Diagnostics.Stopwatch]::StartNew()
    })
    $jobs[$id]=$item
    $queue.Add($item)
    $http.Respond(202,(ConvertTo-Json -InputObject @{jobId=$id;status='queued'} -Compress))
}

function Get-BridgeRecord($Id,$Cancel) {
    $item=$jobs[$Id]
    if (!$item) { Send-BridgeError $http 404 'not_found'; return }
    [Threading.Monitor]::Enter($item.SyncRoot)
    try {
        $view=$item.View
        if ($Cancel -and !$item.Finishing) {
            if ($view.status -eq 'queued') {
                $item.Chat=$null
                $item.Request=$null
                $view.completionInfo.finishReason='cancelled'
                $view.elapsedMs=[int]$item.Timer.ElapsedMilliseconds
                $view.stage='cancelled'
                $item.FinishedUtc=[datetime]::UtcNow
                $view.status='cancelled'
            } elseif ($view.status -eq 'running') { $item.Cancel=$true }
        }
        $record=$view.Clone()
        if ($record.status -in 'queued','running') { $record.elapsedMs=[int]$item.Timer.ElapsedMilliseconds }
        $record
    } finally { [Threading.Monitor]::Exit($item.SyncRoot) }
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
    foreach ($item in $queue.ToArray()) {
        $chat=$null
        if ($item.SessionId) { $chat=$sessions[$item.SessionId] }
        if ($item.View.status -eq 'cancelled') {
            if ($chat) { $chat.Pending-- }
            [void]$queue.Remove($item)
            continue
        }
        if ($chat -and $chat.Slot) { $slot=$chat.Slot }
        else {
            $slot=$null
            foreach ($candidate in $slots) {
                if (!$candidate.Task -and !$candidate.Assigned -and !$candidate.Owner -and !$candidate.Release) {
                    $slot=$candidate
                    if ($slot.Warm) { break }
                }
            }
        }
        if (!$slot -or $slot.Task -or $slot.Assigned -or $slot.Release) { continue }
        if ($chat) {
            $chat.Slot=$slot
            $slot.Owner=$item.SessionId
            $slot.Assigned=$chat
        }
        [void]$queue.Remove($item)
        if ($chat) { $item.View.conversationUrl=$chat.ConversationUrl }
        $item.View.status='running'
        $item.View.stage='preparing'
        $slot.Task=$item
        $shared.Target=[Math]::Max(1,[int]$shared.Target)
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
    $models=foreach ($name in $shared.Models) {
        $until=$shared.Limits[$name]
        if ($until -and [datetime]::Parse($until).ToUniversalTime() -le [datetime]::UtcNow) { $until=$null }
        @{name=$name;cooldownUntil=$until}
    }
    @{models=@($models)}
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
        '^GET /v2/jobs/([a-f0-9]{32})(?:\?waitMs=([0-9]{1,5}))?$' {
            $id=$Matches[1]
            $ms=[int]$Matches[2]
            if ($ms -gt 5000) { Send-BridgeError $http 422 invalid_wait; return }
            $record=Get-BridgeRecord $id $false
            if ($record -and $ms -and $record.status -in 'queued','running') {
                $polls.Add(@{Http=$http;Id=$id;End=[datetime]::UtcNow.AddMilliseconds($ms)})
                return
            }
            return $record
        }
        '^POST /v2/jobs/([a-f0-9]{32})/cancel$' { return Get-BridgeRecord $Matches[1] $true }
        '^POST /v2/lease$' {
            try {
                $started=[datetime]::Parse($body.clientStartTimeUtc).ToUniversalTime()
                if ($body.clientName -isnot [string] -or !(Test-BridgeClientName $body.clientName) -or $body.clientPid -isnot [int] -or
                    !(Test-BridgeProcess $body.clientPid $started)) { throw 'invalid_client' }
            } catch { Send-BridgeError $http 422 invalid_client; return }
            $id=New-BridgeHex 16
            $leases[$id]=@{ProcessId=$body.clientPid;Started=$started;ClientName=$body.clientName;ClientKey=$body.clientName.ToLowerInvariant()}
            $shared.Leased=$true
            return @{ok=$true;leaseId=$id}
        }
        '^POST /v2/(release|sessions)$' {
            $op=$Matches[1]
            if (!$body -or !$body.PSObject.Properties['leaseId'] -or $body.leaseId -isnot [string] -or !$leases.ContainsKey($body.leaseId)) {
                Send-BridgeError $http 404 unknown_lease; return
            }
            $owner=$leases[$body.leaseId]
            if (!(Test-BridgeProcess $owner.ProcessId $owner.Started)) {
                Update-BridgeOwners
                Send-BridgeError $http 404 unknown_lease
                return
            }
            if ($op -eq 'release') {
                $leases.Remove($body.leaseId)
                Update-BridgeOwners
                return @{ok=$true;leases=$leases.Count;resident=[bool]$Resident}
            }
            $resume=$null
            if ($body.PSObject.Properties['resumeUrl']) {
                try { $resume=Get-BridgeConversationUrl $body.resumeUrl }
                catch {
                    if ($_.Exception.Message -eq 'untrusted_origin') { Send-BridgeError $http 403 untrusted_origin }
                    else { Send-BridgeError $http 422 invalid_resume }
                    return
                }
            }
            if ($sessions.Count -ge $slots.Count) { Send-BridgeError $http 409 pool_full; return }
            $id=New-BridgeHex 16
            $sessions[$id]=[hashtable]::Synchronized(@{LeaseId=$body.leaseId;Slot=$null;Last=[datetime]::UtcNow;Pending=0
                ResumeUrl=$resume;ConversationUrl=$null})
            return @{sessionId=$id}
        }
        '^(GET|DELETE) /v2/sessions/([a-f0-9]{32})$' {
            $id=$Matches[2]
            if (!$sessions.ContainsKey($id)) { Send-BridgeError $http 404 unknown_session; return }
            if ($http.Method -eq 'DELETE') { Remove-BridgeSession $id; return @{ok=$true} }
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
            if ($jobs[$poll.Id].View.status -in 'queued','running' -and [datetime]::UtcNow -lt $poll.End) { continue }
            $result=Get-BridgeRecord $poll.Id $false
        } elseif ($shared.Models.Count) { $result=Get-BridgeModels }
        elseif ([datetime]::UtcNow -lt $poll.End -and $shared.State -notin 'error','untrusted_origin','signin_required') { continue }
        else { Send-BridgeError $poll.Http 503 models_unavailable; [void]$polls.Remove($poll); continue }
        $poll.Http.Respond(200,(ConvertTo-Json -InputObject $result -Depth 16 -Compress))
        [void]$polls.Remove($poll)
    }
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
    if ([IO.File]::Exists($cache)) {
        $saved=ConvertFrom-Json -InputObject (Read-BridgeText $cache)
        foreach ($prop in $saved.PSObject.Properties) {
            if ([datetime]::Parse($prop.Value).ToUniversalTime() -gt [datetime]::UtcNow) { $limits[$prop.Name]=$prop.Value }
        }
    }
    $shared=[hashtable]::Synchronized(@{
        Exit=$false;SigningIn=$null;Leased=$false;State='idle';Target=0;Models=@();ModelsScanned=$false;ModelScanLock=[object]::new();Limits=$limits;Cache=$cache
        Browser=@{Child=$null;Socket=$null;Sequence=0;Events=[Collections.Generic.List[object]]::new()}
        ProfileLock='free';DownloadLock=[object]::new()
    })
    $slots=@(0..($Options.PoolSize-1) | ForEach-Object {
        [hashtable]::Synchronized(@{Index=$_;Task=$null;Owner=$null;Release=$false;Retain=$false;Warm=$false;Assigned=$null})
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
            if (!$Resident -and !$shared.SigningIn -and !$leases.Count -and ($shared.Leased -or $now -ge $expiry)) {
                $active=$false
                foreach ($item in $jobs.Values) { if ($item.View.status -in 'queued','running') { $active=$true; break } }
                if (!$active) { break }
            }
        }
    } finally {
        $shared.Exit=$true
        if ($listener) { $listener.Dispose() }
        foreach ($poll in $polls) { $poll.Http.Reject(503,'shutdown') }
        foreach ($slot in $slots) {
            if ($slot['Worker']) {
                if ($slot['Async'] -and !$slot['Async'].AsyncWaitHandle.WaitOne(5000)) { $slot['Worker'].Stop() }
                $slot['Worker'].Dispose()
            }
        }
        $pool.Dispose()
        if ($Options.Transport -ceq 'cdp') {
            try {
                . "$PSScriptRoot\BridgeCdp.ps1"
                Stop-BridgeBrowser $shared.Browser
            } catch { Write-Warning 'Edge shutdown fallback' }
        }
        if ($shared.Browser.Socket) { $shared.Browser.Socket.Dispose() }
        if ($shared.Browser.Child) { $shared.Browser.Child.Dispose() }
        Invoke-BridgeFileOperation { [IO.File]::Delete($stateFile) }
        Invoke-BridgeFileOperation { [IO.File]::Delete($tokenFile) }
    }
}
