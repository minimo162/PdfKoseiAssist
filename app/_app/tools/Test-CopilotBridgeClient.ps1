param([string]$AppRoot=(Split-Path -Parent $PSScriptRoot),[switch]$Borrowed,
    [ValidateSet('Standard','OwnerFirst','Reconnect')][string]$Scenario='Standard')
$ErrorActionPreference='Stop'
. "$AppRoot\src\Paths.ps1"
Set-KoseiRoot -Root $AppRoot
. "$AppRoot\src\Settings.ps1"
. "$AppRoot\src\CopilotClient.ps1"
function Start-KoseiCopilotEdge { throw 'Direct Edge launch forbidden in mock test' }

function New-SyntheticPdf($Path) {
    $pdf="%PDF-1.4`n"
    $xref="xref`n0 4`n0000000000 65535 f `n"
    $i=0
    foreach ($obj in '/Type /Catalog /Pages 2 0 R','/Type /Pages /Kids [3 0 R] /Count 1','/Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]') {
        $i++
        $xref+=('{0:D10} 00000 n ' -f $pdf.Length)+"`n"
        $pdf+="$i 0 obj`n<< $obj >>`nendobj`n"
    }
    $tail=$xref+"trailer`n<< /Size 4 /Root 1 0 R >>`nstartxref`n"
    $offset=1MB-$tail.Length-"0000000`n%%EOF`n".Length
    $pdf=$pdf.PadRight($offset-1)+"`n"+$tail+"$offset`n%%EOF`n"
    [IO.File]::WriteAllText($Path,$pdf,[Text.Encoding]::ASCII)
    if ((Get-Item -LiteralPath $Path).Length -ne 1MB) { throw 'PDF size' }
}

$realConnect=${function:Connect-CopilotBridge}
$realHttp=${function:Invoke-BridgeHttp}
$trace=@{jobs=@(); polls=0; stops=@(); releases=0; shutdowns=0; sessions=@()}
function Connect-CopilotBridge($ClientName,$StateDir,$EdgeProfileDir,$PoolSize,$Transport) {
    if ($Transport -ne 'mock' -or $EdgeProfileDir -ne $env:PDF_KOSEI_EDGE_PROFILE_DIR -or $PoolSize -ne 2 -or
        !$StateDir -or ![IO.Path]::GetFullPath($StateDir).StartsWith("$sandbox\") -or $StateDir -eq $EdgeProfileDir) { throw 'bridge isolation or pool' }
    if ($Borrowed -and !$trace.owner) {
        $trace.owner=& $realConnect -ClientName 'test-owner' -StateDir $StateDir -EdgeProfileDir $EdgeProfileDir -PoolSize $PoolSize -Transport mock
    }
    $trace.conn=& $realConnect -ClientName $ClientName -StateDir $StateDir -EdgeProfileDir $EdgeProfileDir -PoolSize $PoolSize -Transport mock
    return $trace.conn
}
function Invoke-BridgeHttp($Connection,$Method,$Route,$Body) {
    if ($Route -eq 'jobs') { $trace.jobs+=($Body | ConvertTo-Json -Depth 16 | ConvertFrom-Json) }
    if ($Route -eq 'jobs' -and $mockTimeouts) {
        $Body.completion=$Body.completion.Clone()
        $Body.completion.timeouts=$mockTimeouts
    }
    if ($Method -eq 'GET' -and $Route -like 'jobs/*') {
        if ($Route -notmatch '\?waitMs=400$') { throw 'wrong poll interval' }
        $trace.polls++
    }
    if ($Route -match '^jobs/([^/]+)/cancel$') { $trace.stops+=$Matches[1] }
    if ($Route -eq 'shutdown') { $trace.shutdowns++ }
    if ($Route -eq 'health' -and $trace.releases) { $trace.checkedAfterRelease=$true }
    $response=& $realHttp $Connection $Method $Route $Body
    switch ($Route) {
        'sessions' { $trace.sessions+=$response.sessionId }
        'jobs' { $trace.lastId=$response.jobId }
        'release' { $trace.releases++ }
    }
    if ($Method -eq 'GET' -and $Route -like 'jobs/*') { $trace.last=$response }
    return $response
}

function Test-ReviewTurn($Worker,$Mode,$Turn) {
    $marker="KOSEI_END_mock_1_${Turn}_abcd1234"
    $raw="金額は⟦#ABC⟧円です。`r`n**校正**してください。`n$answer`n$marker"
    $files=@()
    if ($Mode -ne 'Reuse') { $files=@($pdfPath,$notePath) }
    $result=Invoke-KoseiCopilotReviewRequest -Settings $cfg -Page $workers[$Worker] -ChatMode $Mode -Prompt $raw -Marker $marker -AttachPaths $files -ExpectedPacketId P1 -ExpectedPages @(1)
    $job=$trace.jobs[-1]
    if (!$result.ok -or !$result.sent -or ($result.json | ConvertFrom-Json).packet_id -cne 'P1') { throw 'review result' }
    if (!$raw.Equals($job.prompt) -or $job.promptMode -cne 'raw' -or !$trace.last.replyText.Equals($raw.Substring(0,$raw.Length-$marker.Length-1))) { throw 'raw round trip' }
    if ($job.completion.endMarker -cne $marker -or $false -ne $job.completion.appendEndMarkerInstruction -or
        ($job.completion.timeouts | ConvertTo-Json -Compress) -cne '{"stuckSec":180}') { throw 'completion options' }
    if ($Mode -eq 'Reuse') {
        if ($job.attachments) { throw 'Reuse attached again' }
    } else {
        $file=$job.attachments[0]
        if ($file -isnot [string]) { $file=$file.path }
        if ($job.attachments.Count -ne 2 -or $file -cne $pdfPath -or $job.attachments[1] -cne $notePath) { throw 'PDF or notes path' }
        if ($job.model -ne 'Second' -and $job.modelCandidates[0] -ne 'Second') { throw 'model' }
    }
    if (!$job.sessionId -or $trace.sessions -notcontains $job.sessionId) { throw 'missing session' }
    return $job.sessionId
}

function Test-BridgeReconnect {
    $first=Test-ReviewTurn 0 New 7
    $second=Test-ReviewTurn 1 New 8
    $dead=$workers[0].Connection
    if (!$dead.owned -or !(Test-BridgeProcess $dead.pid $dead.startTimeUtc)) { throw 'expected isolated owned bridge' }
    $hostProcess=Get-Process -Id $dead.pid
    $hostProcess.Kill()
    if (!$hostProcess.WaitForExit(5000)) { throw 'mock bridge did not exit' }

    $before=$trace.jobs.Count
    $workerShell=[powershell]::Create()
    try {
        $null=$workerShell.AddScript({
            param($root,$settings,$page)
            $ErrorActionPreference='Stop'
            . "$root\src\Paths.ps1"
            Set-KoseiRoot $root
            . "$root\src\Settings.ps1"
            . "$root\src\CopilotClient.ps1"
            Restore-KoseiCopilotPage -Settings $settings -Page $page
        }).AddArgument($AppRoot).AddArgument($cfg).AddArgument($workers[0])
        $restored=$workerShell.Invoke()
        if ($workerShell.HadErrors) { throw $workerShell.Streams.Error[0] }
    } finally { $workerShell.Dispose() }
    $trace.conn=$workers[0].Connection
    if (!$restored[0].replaced -or $script:KoseiBridgeState.Connection.leaseId -ne $trace.conn.leaseId) { throw 'parent lost renewed lease' }
    if ($workers[0].Connection.pid -eq $dead.pid -or $workers[0].SessionId) { throw 'restore retained stale connection or session' }
    $fresh=Test-ReviewTurn 0 New 9
    $other=Test-ReviewTurn 1 New 10
    if ($fresh -in $first,$second -or $other -in $first,$second,$fresh -or
        $workers[1].Connection.pid -ne $workers[0].Connection.pid -or $trace.jobs.Count -ne $before+2) { throw 'stale worker session or duplicate submission' }
    Write-Host 'PASS reconnect and reattach on both workers'
}

function Test-OwnerFirst {
    $owner=$workers[0].Connection
    $peer=& $realConnect -ClientName test-peer -StateDir $owner.StateDir -EdgeProfileDir $env:PDF_KOSEI_EDGE_PROFILE_DIR -PoolSize 2 -Transport mock
    try {
        if (!$owner.owned -or $peer.owned -or $peer.pid -ne $owner.pid -or $peer.leaseId -eq $owner.leaseId) { throw 'expected two leases on one host' }
        $session=New-CopilotBridgeSession $peer
        $marker='KOSEI_END_peer'
        $request=New-KoseiBridgeRequest $cfg "mock:delay=2500`n$marker" @() $marker $session.sessionId
        $id=(Start-CopilotBridgeJob $peer $request).jobId
        $timer=[Diagnostics.Stopwatch]::StartNew()
        do { $job=Get-CopilotBridgeJob $peer $id -WaitMs 400 } while ($job.status -eq 'queued' -and $timer.Elapsed.TotalSeconds -lt 10)
        if ($job.status -ne 'running') { throw 'peer job not running' }

        Close-KoseiCopilotWorkerPages -Settings $cfg -Pages $workers
        if ($trace.shutdowns -or $trace.releases -ne 1 -or (& $realHttp $peer GET health).leases -ne 1) { throw 'owner shutdown or incorrect lease count during peer job' }
        do { $job=Get-CopilotBridgeJob $peer $id -WaitMs 400 } while ($job.status -eq 'running' -and $timer.Elapsed.TotalSeconds -lt 20)
        if ($job.status -ne 'succeeded' -or $job.replyText -cne 'mock:delay=2500') { throw 'peer reply lost' }
    } finally {
        if (!$trace.shutdowns -and (Test-BridgeProcess $peer.pid $peer.startTimeUtc)) { Disconnect-CopilotBridge $peer }
    }
    if ($trace.shutdowns -or $trace.releases -ne 2) { throw 'unexpected shutdown or release count' }
    Write-Host 'PASS peer job survived owner close'
}

function Test-WorkerSessions {
    $a=Test-ReviewTurn 0 New 1
    $b=Test-ReviewTurn 1 New 2
    if ($a -eq $b -or (Test-ReviewTurn 0 Reuse 3) -ne $a -or (Test-ReviewTurn 1 Reuse 4) -ne $b) { throw 'worker isolation or reuse' }
    $next=Test-ReviewTurn 0 New 5
    if ($next -in $a,$b -or (Test-ReviewTurn 0 RestartWithContext 6) -in $a,$b,$next) { throw 'fresh chat reused' }
    Write-Host 'PASS sessions, raw echo, PDF, completion'
}

function Test-PartialReview($Code,$Stable,$Stall) {
    # Shorten only the mock host's wait after capturing the application request.
    $mockTimeouts=@{incompleteStopSec=$Stable;stallSec=$Stall}
    $cut=$answer.Substring(0,$answer.Length-1)
    $result=Invoke-KoseiCopilotReviewRequest -Settings $cfg -Page $workers[0] -ChatMode New -Prompt $cut -Marker "KOSEI_END_$Code" -ExpectedPacketId P1 -ExpectedPages @(1)
    if ($trace.jobs[-1].completion.timeouts.stuckSec -ne 180) { throw 'partial timeout settings' }
    if ($trace.last.error.code -ne $Code -or $trace.last.partialText -cne $cut -or !$result.ok) { throw "partial $Code" }
    $parsed=$result.json | ConvertFrom-Json
    if ($parsed.findings.Count -ne 1 -or $parsed.findings[0].quote -cne '確認しまた' -or $parsed.findings[0].suggestion -cne '確認しました') { throw 'lost correction' }
    Write-Host "PASS $Code 校正指摘を復元"
}

function Test-Cancellation {
    $before=$trace.jobs.Count
    $argsReview=@{Settings=$cfg;Page=$workers[1];ChatMode='Reuse';Prompt='mock:delay=5000';Marker='KOSEI_END_cancel'}
    $r=Invoke-KoseiCopilotReviewRequest @argsReview -ShouldCancel { $true }
    if ($r.sent -or $r.completedBy -ne 'cancelled' -or $trace.jobs.Count -ne $before) { throw 'submitted after cancellation' }
    $trace.polls=0
    $r=Invoke-KoseiCopilotReviewRequest @argsReview -ShouldCancel { $trace.polls -ge 2 }
    if ($r.completedBy -ne 'cancelled' -or $trace.polls -ne 2 -or $trace.stops.Count -ne 1 -or $trace.stops[0] -ne $trace.lastId) { throw 'late or missing stop' }
    Write-Host 'PASS cancellation before submit and during poll'
}

function Test-BridgeFailures {
    $issues=[Collections.Generic.List[string]]::new()
    $page=$workers[0]
    $log=Join-Path (Get-KoseiSubDir 'logs') 'pdf-kosei.log'
    Write-KoseiLog 'begin failure tests'
    foreach ($mode in 'New','RestartWithContext','Reuse') {
        foreach ($code in 'invalid_session','invalid_job') {
            if (!$page.SessionId) { $page.SessionId=(New-CopilotBridgeSession $page.Connection).sessionId }
            $before=[IO.File]::ReadAllText($log,[Text.Encoding]::UTF8).Length
            $submit=${function:Start-CopilotBridgeJob}
            $failure=& {
                function Start-CopilotBridgeJob($Connection,$Request) {
                    if ($code -eq 'invalid_session') {
                        $null=Remove-CopilotBridgeSession $Connection $Request.sessionId
                        return & $submit $Connection $Request
                    }
                    $ex=[Exception]::new('Bridge HTTP 422')
                    $ex.Data['BridgeStatusCode']=422
                    $ex.Data['BridgeErrorCode']=$code
                    $ex.Data['BridgeErrorMessage']='synthetic HTTP failure'
                    throw $ex
                }
                try { $null=Invoke-KoseiCopilotReviewRequest -Settings $cfg -Page $page -ChatMode $mode -Prompt 'test' }
                catch { return $_.Exception }
                throw 'expected HTTP failure'
            }
            if ($failure.GetBaseException().Message -ne 'Bridge HTTP 422') { throw $failure }
            $lines=[IO.File]::ReadAllText($log,[Text.Encoding]::UTF8).Substring($before)
            if (!$lines.Contains($code) -or ($code -eq 'invalid_job' -and !$lines.Contains('synthetic HTTP failure'))) { $issues.Add("$mode missing log $code") }
            $kind=$failure.Data['KoseiFailureKind']
            if ($code -eq 'invalid_job') {
                if ($kind -like 'cdp_*') { $issues.Add("$mode invalid_job reconnect") }
                continue
            }
            if ($kind -ne 'cdp_reconnect_required' -or $page.SessionId) { $issues.Add("$mode invalid_session kind/session") }
            if ($mode -eq 'RestartWithContext') {
                $prior=@($trace.sessions)
                $null=Restore-KoseiCopilotPage -Settings $cfg -Page $page
                if ((Test-ReviewTurn 0 RestartWithContext 14) -in $prior) { throw 'RestartWithContext reused invalid session' }
            }
            $previous=@($trace.sessions)
            $null=Restore-KoseiCopilotPage -Settings $cfg -Page $page
            $null=Invoke-KoseiCopilotReviewRequest -Settings $cfg -Page $page -ChatMode New -Prompt "$answer KOSEI_END_test" -Marker 'KOSEI_END_test' -ExpectedPacketId P1 -ExpectedPages @(1)
            if ($trace.sessions.Count -ne $previous.Count+1 -or $trace.jobs[-1].sessionId -in $previous -or $trace.jobs[-1].sessionId -ne $page.SessionId) { throw "$mode session recreation" }
        }
    }
    foreach ($reason in 'host_start_failed','host_start_timeout') {
        & {
            function Connect-CopilotBridge { throw $reason }
            $offline=@{Connection=@{pid=-1;startTimeUtc=[datetime]::MinValue};BridgeState=[hashtable]::Synchronized(@{Connection=$null})}
            try { $null=Invoke-KoseiCopilotReviewRequest -Settings $cfg -Page $offline -Prompt 'test' }
            catch {
                if ($_.Exception.GetBaseException().Message -ne $reason) { throw }
                if ($_.Exception.Data['KoseiFailureKind'] -ne 'cdp_transport') { $issues.Add($reason) }
                return
            }
            throw 'expected host failure'
        }
    }
    $before=[IO.File]::ReadAllText($log,[Text.Encoding]::UTF8).Length
    $record=@{status='failed';error=@{code='input_failed';message='synthetic input failure'}}
    try { $null=ConvertFrom-KoseiBridgeResult $record @() P1 1 }
    catch { if ($_.Exception.Data['KoseiFailureKind'] -ne 'send_not_ready') { throw } }
    $lines=[IO.File]::ReadAllText($log,[Text.Encoding]::UTF8).Substring($before)
    if (!$lines.Contains($record.error.code) -or !$lines.Contains($record.error.message)) { $issues.Add('job failure log') }
    return $issues.ToArray()
}

function Test-ParallelStartup($Reason,$Failures,$Expected,$Cancel) {
    # Exercise stage setup before dispatch into independent worker runspaces.
    $source=[IO.File]::ReadAllText("$AppRoot\src\ReviewJob.ps1",[Text.Encoding]::UTF8)
    $start=$source.IndexOf('$maxWorkers = [Math]::Min([int]$reviewFlags.review_max_workers')
    $end=$source.IndexOf('if ($maxWorkers -gt 1)',$start)
    $setup=[scriptblock]::Create($source.Substring($start,$end-$start) + '}')
    $stageIndices=@(0,1)
    $stageIndex=1
    $reviewFlags=$cfg
    $settings=$cfg
    $state=[hashtable]::Synchronized(@{cancel_requested=$false;packets_done=0;per_packet=@(
        @{packet_id='P1';status='queued'},@{packet_id='P2';status='queued'}
    )})
    $calls=@{attempts=0;closed=0}
    function Start-Sleep($Seconds,$Milliseconds) {}
    function Close-KoseiBridgeConnection { $calls.closed++ }
    function Connect-CopilotBridge($Transport,$PoolSize) {
        $calls.attempts++
        if ($Transport -ne 'mock' -or $PoolSize -ne 2) { throw 'unexpected transport or pool' }
        if ($calls.attempts -le $Failures) {
            if ($Cancel) { $state.cancel_requested=$true }
            throw $Reason
        }
        return @{pid=$PID;startTimeUtc=(Get-Process -Id $PID).StartTime.ToUniversalTime();leaseId='setup'}
    }
    $created=[Collections.Generic.List[string]]::new()
    function New-CopilotBridgeSession($Connection) {
        if ($Connection.leaseId -ne 'setup') { throw 'wrong worker connection' }
        $created.Add("worker-$($created.Count)")
        return @{sessionId=$created[-1]}
    }
    function Start-CopilotBridgeJob($Connection,$Request) {
        if (!$Request.sessionId -or $Request.sessionId -ne $created[-1]) { throw 'wrong worker session' }
        return @{jobId="job-$($created.Count)"}
    }
    function Get-CopilotBridgeJob($Connection,$JobId,$WaitMs) {
        return @{jobId=$JobId;status='succeeded';replyText=$answer}
    }
    $saved=$script:KoseiBridgeState
    try {
        $script:KoseiBridgeState=[hashtable]::Synchronized(@{Connection=$null})
        . $setup
        if ($calls.attempts -ne $Expected) { throw "$Reason attempts=$($calls.attempts) expected=$Expected" }
        if ($Cancel) { return }
        if ($Failures -ge $Expected) {
            if ($maxWorkers -ne 0 -or $state.packets_done -ne 2 -or @($state.per_packet | Where-Object status -ne error).Count) { throw "$Reason missing packet errors" }
            return
        }
        if (($Failures -and !$calls.closed) -or $workerPages.Count -ne 2 -or $maxWorkers -ne 2 -or $state.packets_done) { throw "$Reason incomplete setup" }
        foreach ($page in $workerPages) {
            $result=Invoke-KoseiCopilotReviewRequest -Settings $cfg -Page $page -ChatMode New -Prompt 'test' -ExpectedPacketId P1 -ExpectedPages @(1)
            if (!$result.ok) { throw "$Reason worker request failed" }
        }
        if ($created.Count -ne 2 -or $workerPages[0].SessionId -eq $workerPages[1].SessionId) { throw "$Reason missing fresh sessions" }
    } finally { $script:KoseiBridgeState=$saved }
}

function Test-MultipassInvalidSession {
    $page=$workers[0]
    $packet=[hashtable]::Synchronized(@{
        packet_id='P1';kind='proofread';profile='';has_ref=$false;target_pages=@(1)
        prompt_path=$notePath;prompt_sha256=(Get-KoseiFileSha256 -Path $notePath)
        text_path='';text_sha256='';pdf_path=$pdfPath;pdf_sha256=(Get-KoseiFileSha256 -Path $pdfPath)
        status='running';passes=@();warning='';error=''
    })
    $state=[hashtable]::Synchronized(@{id=('a'*32);attach_mode='pdf';cancel_requested=$false;packets_done=0;per_packet=@($packet)})
    $flags=[pscustomobject]@{review_engine='multipass';review_profile_single='x';review_gap_pass=$true}
    function Get-KoseiPassSchedule {
        [pscustomobject]@{passes=@(
            @{pass_index=0;kind='broad';lens='broad'},@{pass_index=1;kind='lens';lens='a'},@{pass_index=2;kind='lens';lens='b'}
        );skipped=@()}
    }
    $submit=${function:Start-CopilotBridgeJob}
    $turns=[Collections.Generic.List[string]]::new()
    function Start-CopilotBridgeJob($Connection,$Request) {
        $turns.Add($Request.sessionId)
        if ($turns.Count -eq 1) {
            # The echo host returns the supplied prompt as its answer.
            $Request.prompt="$answer KOSEI_END_test"
            $Request.completion.endMarker='KOSEI_END_test'
        } elseif ($turns.Count -eq 2) {
            $null=Remove-CopilotBridgeSession $Connection $Request.sessionId
        }
        & $submit $Connection $Request
    }
    $fatal=Invoke-KoseiPacket -Packet $packet -State $state -Settings $cfg -ReviewFlags $flags -AnswersDir $sandbox -PacketIndex 1 -Page $page
    if ($fatal -or $packet.status -ne 'warning' -or $page.SessionId -or $turns.Count -ne 2 -or $turns[0] -ne $turns[1]) {
        throw "Reuse recovery turns=$($turns.Count) status=$($packet.status) error=$($packet.error)"
    }
    if ((Test-ReviewTurn 0 New 13) -eq $turns[0]) { throw 'Reuse retained invalid session' }
    Write-Host 'PASS multipass invalid_session and next New'
}

function Test-TransportFailure {
    try { $null=Invoke-KoseiCopilotReviewRequest -Settings $cfg -Page $workers[0] -Prompt 'mock:broken' -Marker 'KOSEI_END_error' }
    catch {
        if ($trace.last.error.code -ne 'cdp_disconnected' -or $_.Exception.Data['KoseiFailureKind'] -notin 'cdp_transport','cdp_reconnect_required') { throw }
        Write-Host 'PASS transport failure kind'
        return
    }
    throw 'missing transport failure'
}

$sandbox=Join-Path ([IO.Path]::GetTempPath()) ('kosei-bridge-'+[guid]::NewGuid().ToString('N'))
$vars=@{PDF_KOSEI_DATA_DIR=$sandbox; PDF_KOSEI_EDGE_PROFILE_DIR="$sandbox\profile"; COPILOT_BRIDGE_ALLOW_MOCK='1'
    PDF_KOSEI_BRIDGE_TRANSPORT='mock'; COPILOT_BRIDGE_MOCK_SCENARIO='echo-input'; COPILOT_BRIDGE_MOCK_ORIGIN='https://copilot.cloud.microsoft/'
    COPILOT_BRIDGE_MOCK_NEWCHAT_MS='0'; PDF_KOSEI_VERIFY_MODE='fast'}
$old=@{}
try {
    foreach ($key in $vars.Keys) { $old[$key]=[Environment]::GetEnvironmentVariable($key); [Environment]::SetEnvironmentVariable($key,$vars[$key]) }
    $null=New-Item -ItemType Directory -Path $sandbox
    $pdfPath="$sandbox\校正 原稿.pdf"
    New-SyntheticPdf $pdfPath
    $notePath="$sandbox\notes.txt"
    [IO.File]::WriteAllText($notePath,'合成メモ',[Text.Encoding]::UTF8)
    $answer='{"packet_id":"P1","checked_pages":[1],"findings":[{"page":1,"quote":"確認しまた","reason":"脱字","suggestion":"確認しました"}],"read_error":""}'
    $cfg=Get-KoseiDefaultSettings
    $cfg.review_max_workers=2
    $cfg.copilot_model='Second'
    $cfg.copilot_attach_mode='pdf'
    $cfg.response_stall_seconds=37
    $cfg.request_timeout=123
    $workers=@(New-KoseiCopilotWorkerPages -Settings $cfg -Count 2)
    try {
        if ($Scenario -eq 'Reconnect') { Test-BridgeReconnect; return }
        if ($Scenario -eq 'OwnerFirst') { Test-OwnerFirst; return }
        . "$AppRoot\src\ReviewJob.ps1"
        $issues=@(Test-BridgeFailures)
        Test-MultipassInvalidSession
        foreach ($case in @(
            @('none',0,1,$false),@('host_start_failed',1,2,$false),@('host_start_timeout',1,2,$false),
            @('host_start_failed',3,3,$false),@('host_start_timeout',1,1,$true),
            @('host_start_failed_other',1,1,$false)
        )) {
            try { Test-ParallelStartup @case; Write-Host "PASS startup $case" }
            catch { $issues+="$case $($_.Exception.Message)" }
        }
        if ($issues.Count) { Write-Host ($issues -join ', ') }
        Test-WorkerSessions
        if ($issues.Count) { throw ($issues -join ', ') }
        Test-Cancellation
        Test-PartialReview truncated 2 10
        Test-PartialReview stall_timeout 10 2
        Test-TransportFailure
    } finally {
        if ($script:KoseiBridgeState.Connection) { Close-KoseiCopilotWorkerPages -Settings $cfg -Pages $workers }
    }
    if ($trace.releases -ne 1) { throw 'missing or duplicate release' }
    if ($Borrowed) {
        if ($trace.conn.owned -or $trace.shutdowns -or !(& $realHttp $trace.owner GET health).ok) { throw 'borrowed host stopped' }
    } elseif (!$trace.conn.owned -or !$trace.checkedAfterRelease -or $trace.shutdowns -gt 1 -or
        (!$trace.shutdowns -and (Test-BridgeProcess $trace.conn.pid $trace.conn.startTimeUtc))) { throw 'owned host did not shut down' }
    Write-Host "PASS cleanup borrowed=$Borrowed"
    if (!$Borrowed) {
        # A non-resident host can exit before health responds. Exercise a still-running owner separately.
        & {
            $activeLeases=$false
            $calls=[Collections.Generic.List[string]]::new()
            function Invoke-BridgeHttp($Connection,$Method,$Route,$Body) {
                $calls.Add("$Method $Route")
                if ($activeLeases -and $Route -eq 'shutdown') {
                    $failure=[Exception]::new('HTTP 409')
                    $failure.Data['BridgeStatusCode']=409
                    $failure.Data['BridgeErrorCode']='active_leases'
                    throw $failure
                }
                if ($Route -eq 'health') { return @{ok=$true;leases=0} }
                return @{ok=$true}
            }
            $script:KoseiBridgeState.Connection=@{owned=$true;pid=$PID;startTimeUtc=(Get-Process -Id $PID).StartTime.ToUniversalTime();leaseId='mock'}
            Close-KoseiBridgeConnection
            if (($calls -join ',') -ne 'POST release,GET health,POST shutdown') { throw 'owned shutdown sequence' }

            $calls.Clear()
            $activeLeases=$true
            $script:KoseiBridgeState.Connection=@{owned=$true;pid=$PID;startTimeUtc=(Get-Process -Id $PID).StartTime.ToUniversalTime();leaseId='mock'}
            $timer=[Diagnostics.Stopwatch]::StartNew()
            Close-KoseiBridgeConnection
            if ($timer.Elapsed.TotalSeconds -ge 5) { throw 'waited on active leases' }
            if (($calls -join ',') -ne 'POST release,GET health,POST shutdown') { throw 'active leases shutdown sequence' }
        }
        foreach ($case in 'OwnerFirst','Reconnect') {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -AppRoot $AppRoot -Scenario $case
            if ($LASTEXITCODE) { throw "$case failed" }
        }
    }
} finally {
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key,$old[$key]) }
    if ($trace.owner -and (Test-BridgeProcess $trace.owner.pid $trace.owner.startTimeUtc)) {
        $null=& $realHttp $trace.owner POST release @{leaseId=$trace.owner.leaseId}
    }
    if ($trace.conn -and (Test-BridgeProcess $trace.conn.pid $trace.conn.startTimeUtc)) {
        Wait-Process -Id $trace.conn.pid -Timeout 15 -ErrorAction SilentlyContinue
        if (Test-BridgeProcess $trace.conn.pid $trace.conn.startTimeUtc) { throw 'bridge still running' }
    }
    if ($trace.conn) {
        $events=Join-Path $trace.conn.StateDir 'mock-events.jsonl'
        $children=@(Get-Content -LiteralPath $events -Encoding UTF8 | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object op -eq child)
        if (!$children.Count) { throw 'missing mock child evidence' }
        foreach ($child in $children) {
            if (Test-BridgeProcess $child.childPid ([datetime]$child.startTimeUtc)) { throw 'orphan mock child' }
        }
        Write-Host "PASS bridge exited, mock children=$($children.Count), orphans=0"
    }
    if (Test-Path -LiteralPath $sandbox) { Remove-Item -LiteralPath $sandbox -Recurse -Force }
}
