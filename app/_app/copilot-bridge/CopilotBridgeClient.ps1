. "$PSScriptRoot\BridgeCommon.ps1"

function Invoke-BridgeHttp($Connection,$Method,$Route,$Body) {
    if (!(Test-BridgeProcess $Connection.pid $Connection.startTimeUtc)) { throw 'host_unavailable' }
    $port=[int]$Connection.port
    $req=[Net.HttpWebRequest]::Create("http://127.0.0.1:$port/v2/$Route")
    $req.Method=$Method
    $req.AllowAutoRedirect=$false
    $req.Proxy=$null
    $req.Timeout=if ($Route -eq 'signin') { ($Body.timeoutSec+30)*1000 }
        elseif ($Route -eq 'models') { 50000 } else { 10000 }
    $req.ReadWriteTimeout=$req.Timeout
    $req.KeepAlive=$false
    $req.ServicePoint.Expect100Continue=$false
    try {
        $token=Read-BridgeText ([IO.Path]::Combine($Connection.StateDir,'bridge.token'))
        if ($token -notmatch '^[a-f0-9]{64}$') { throw 'invalid_token' }
        $req.Headers['Authorization']='Bearer '+$token
        if ($Method -eq 'POST') {
            $data=[Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Body -Depth 16 -Compress))
            $req.ContentType='application/json; charset=utf-8'
            $req.ContentLength=$data.Length
            $stream=$req.GetRequestStream()
            try { $stream.Write($data,0,$data.Length) } finally { $stream.Dispose() }
        }
        $response=$req.GetResponse()
    } catch [IO.FileNotFoundException] { throw 'host_unavailable' }
    catch [Net.WebException] {
        if ($_.Exception.Response) {
            $response=$_.Exception.Response
            try {
                $status=[int]$response.StatusCode
                $message=if ($Route -eq 'signin' -and $status -eq 408) { 'signin_timeout' } else { "Bridge HTTP $status" }
                $failure=[Exception]::new($message)
                $failure.Data['BridgeStatusCode']=$status
                try {
                    $reader=[IO.StreamReader]::new($response.GetResponseStream(),[Text.Encoding]::UTF8)
                    try { $bodyJson=ConvertFrom-Json -InputObject $reader.ReadToEnd() -ErrorAction Stop }
                    finally { $reader.Dispose() }
                } catch {
                    # An unreadable error body must not replace the HTTP failure.
                    throw $failure
                }
                if ($bodyJson -and $bodyJson.PSObject.Properties['error'] -and $bodyJson.error) {
                    $detail=$bodyJson.error
                    if ($detail.PSObject.Properties['code']) { $failure.Data['BridgeErrorCode']=$detail.code }
                    if ($detail.PSObject.Properties['message']) { $failure.Data['BridgeErrorMessage']=$detail.message }
                }
                throw $failure
            } finally { $response.Dispose() }
        }
        throw 'host_unavailable'
    }
    try {
        $reader=[IO.StreamReader]::new($response.GetResponseStream(),[Text.Encoding]::UTF8)
        try { ConvertFrom-Json -InputObject $reader.ReadToEnd() -ErrorAction Stop }
        finally { $reader.Dispose() }
    } finally { $response.Dispose() }
}

function Connect-CopilotBridge {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowEmptyString()][string]$ClientName,
        [string]$StateDir,[string]$EdgeProfileDir,[switch]$Resident,
        [ValidateRange(1,16)][int]$PoolSize=4,
        [ValidateSet('cdp','mock')][string]$Transport='cdp',
        [ValidateRange(1,300)][int]$TimeoutSec=30,[scriptblock]$CancelCheck)
    $ErrorActionPreference='Stop'
    if ($Transport -eq 'mock' -and $env:COPILOT_BRIDGE_ALLOW_MOCK -cne '1') { throw 'mock_disabled' }
    $paths=Resolve-BridgeClientPaths $ClientName $StateDir $EdgeProfileDir
    $StateDir=$paths.StateDir
    $EdgeProfileDir=$paths.EdgeProfileDir
    $leased=$false
    $file=[IO.Path]::Combine($StateDir,'bridge.json')
    $child=$null
    $last=[datetime]::UtcNow
    $deadline=$last.AddSeconds($TimeoutSec)
    try {
        do {
            if ($CancelCheck -and (& $CancelCheck)) { throw 'cancelled' }
            if ([IO.File]::Exists($file)) {
                $info=ConvertFrom-Json -InputObject (Read-BridgeText $file)
                if ($info.host -cne '127.0.0.1' -or $info.port -isnot [int] -or
                    $info.port -lt 1 -or $info.port -gt 65535 -or $info.tokenFile -cne 'bridge.token') { throw 'invalid_discovery' }
                $started=[datetime]::Parse($info.startTimeUtc).ToUniversalTime()
                if (Test-BridgeProcess $info.pid $started) {
                    $connection=[pscustomobject]@{pid=$info.pid;startTimeUtc=$started;port=$info.port
                        clientName=$ClientName;clientKey=$paths.ClientKey;transport=$Transport;EdgeProfileDir=$EdgeProfileDir
                        StateDir=$StateDir;owned=($null -ne $child -and $child.Id -eq $info.pid);leaseId=$null}
                    $health=Invoke-BridgeHttp $connection GET health
                    if ($health.protocolVersion -ne 2 -or !$health.ok -or $health.transport -ne $Transport -or
                        ([version]$health.version).ToString(2) -ne ([version]$BridgeVersion).ToString(2)) { throw 'incompatible_host' }
                    $connection | Add-Member NoteProperty resident ([bool]$health.resident)
                    if ($CancelCheck -and (& $CancelCheck)) { throw 'cancelled' }
                    $lease=Invoke-BridgeHttp $connection POST lease @{clientName=$ClientName;clientPid=$PID;clientStartTimeUtc=[Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().ToString('o')}
                    $connection.leaseId=$lease.leaseId
                    $leased=$true
                    return $connection
                }
            }
            if (!$child) {
                $cmd='-NoLogo -NoProfile -STA -NonInteractive -ExecutionPolicy Bypass -File "{0}" -StateDir "{1}" -EdgeProfileDir "{2}" -Transport {3} -PoolSize {4} -ClientName {5}' -f
                    "$PSScriptRoot\Start-CopilotBridge.ps1",$StateDir,$EdgeProfileDir,$Transport,$PoolSize,$ClientName
                if ($Resident) { $cmd+=' -Resident' }
                $child=Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList $cmd -WindowStyle Hidden -PassThru
                $null=$child.Handle
            } elseif ($child.HasExited -and $child.ExitCode -ne 3) { throw 'host_start_failed' }
            Start-Sleep -Milliseconds 50
            $now=[datetime]::UtcNow
            $deadline=Update-BridgeDeadline $deadline $last $now
            $last=$now
        } while ($now -lt $deadline)
        throw 'host_start_timeout'
    } finally {
        if ($child) {
            try {
                if (!$leased -and !$Resident -and !$child.HasExited) {
                    $protected=$false
                    try {
                        if ([IO.File]::Exists($file)) {
                            $info=ConvertFrom-Json -InputObject (Read-BridgeText $file)
                            if ($info.pid -eq $child.Id) {
                                $pending=@{pid=$child.Id;startTimeUtc=$child.StartTime.ToUniversalTime();port=$info.port;StateDir=$StateDir}
                                $null=Invoke-BridgeHttp $pending POST shutdown @{}
                                $null=$child.WaitForExit(2000)
                            }
                        }
                    } catch { $protected=$_.Exception.Data['BridgeErrorCode'] -eq 'active_leases' }
                    if (!$protected -and !$child.HasExited) {
                        try { $child.Kill(); $null=$child.WaitForExit(5000) } catch [InvalidOperationException] {}
                    }
                }
            } finally { $child.Dispose() }
        }
    }
}

function Start-CopilotBridgeJob($Connection,[hashtable]$Request) {
    $body=$Request.Clone()
    $body['leaseId']=$Connection.leaseId
    Invoke-BridgeHttp $Connection POST jobs $body
}

function Get-CopilotBridgeJob($Connection,[ValidatePattern('^[a-f0-9]{32}$')][string]$JobId,[ValidateRange(0,5000)][int]$WaitMs=0) {
    Invoke-BridgeHttp $Connection GET "jobs/$($JobId)?waitMs=$WaitMs"
}

function Stop-CopilotBridgeJob($Connection,[ValidatePattern('^[a-f0-9]{32}$')][string]$JobId) {
    Invoke-BridgeHttp $Connection POST "jobs/$JobId/cancel" @{}
}

function Invoke-CopilotBridge($Connection,[hashtable]$Request) {
    $accepted=Start-CopilotBridgeJob $Connection $Request
    do {
        $record=Get-CopilotBridgeJob $Connection $accepted.jobId -WaitMs 1000
    } while ($record.status -in 'queued','running')
    $record
}

function New-CopilotBridgeSession($Connection) {
    Invoke-BridgeTargetHttp $Connection POST sessions
}

function Get-CopilotBridgeSession($Connection,[ValidatePattern('^[a-f0-9]{32}$')][string]$SessionId) {
    Invoke-BridgeTargetHttp $Connection GET "sessions/$SessionId"
}

function Remove-CopilotBridgeSession($Connection,[ValidatePattern('^[a-f0-9]{32}$')][string]$SessionId) {
    Invoke-BridgeTargetHttp $Connection DELETE "sessions/$SessionId"
}

function Get-CopilotBridgeModels($Connection) { Invoke-BridgeTargetHttp $Connection GET models }

function Invoke-CopilotBridgeSignin($Connection,[ValidateRange(10,3600)][int]$TimeoutSec=300) {
    Invoke-BridgeHttp $Connection POST signin @{timeoutSec=$TimeoutSec}
}

function Initialize-CopilotBridge($Connection,[int]$TargetReadyTabs=1) {
    Invoke-BridgeHttp $Connection POST warmup @{targetReadyTabs=$TargetReadyTabs}
}

function Get-BridgeFailureCode($Failure) {
    $code=$Failure.Exception.Data['BridgeErrorCode']
    if ($code) { return $code }
    $Failure.Exception.Message
}

function Release-BridgeConnection($Connection) {
    if (!$Connection -or !$Connection.leaseId) { return }
    try { $release=Invoke-BridgeHttp $Connection POST release @{leaseId=$Connection.leaseId} }
    catch {
        if ((Get-BridgeFailureCode $_) -notin 'host_unavailable','unknown_lease') { throw }
        $release=$null
    }
    $Connection.leaseId=$null
    $release
}

function Wait-BridgeHostExit($Connection,$TimeoutMs,[switch]$ForceOwned) {
    if (!(Test-BridgeProcess $Connection.pid $Connection.startTimeUtc)) { return }
    try { $proc=[Diagnostics.Process]::GetProcessById($Connection.pid) }
    catch [ArgumentException] { return }
    try {
        if ($proc.StartTime.ToUniversalTime() -ne $Connection.startTimeUtc -or $proc.WaitForExit($TimeoutMs)) { return }
        if ($ForceOwned -and $Connection.owned) {
            # A new lease may have arrived while we waited.
            try { $null=Invoke-BridgeHttp $Connection POST shutdown @{} }
            catch { if ((Get-BridgeFailureCode $_) -ne 'host_unavailable') { return } }
            if (!$proc.HasExited) { $proc.Kill(); $null=$proc.WaitForExit(2000) }
        }
    } catch [InvalidOperationException] { if (!$proc.HasExited) { throw } }
    finally { $proc.Dispose() }
}

function Disconnect-CopilotBridge {
    [CmdletBinding()]
    param($Connection,[switch]$WaitForExit,[ValidateRange(100,60000)][int]$TimeoutMs=10000)
    $release=Release-BridgeConnection $Connection
    if ($WaitForExit -and $release -and !$release.resident -and !$release.leases) {
        Wait-BridgeHostExit $Connection $TimeoutMs
    }
}

function ConvertTo-CopilotBridgeState {
    [CmdletBinding()]
    param([Parameter(Mandatory)]$Health)
    $raw=[string]$Health.state
    $code=$null
    $phase=if ($raw -eq 'signin_required') { $code=$raw; 'signin_required' }
        elseif ($raw -in 'error','untrusted_origin') { $code=$raw; 'error' }
        elseif ($Health.pool.warm -ge 1 -or $raw -in 'ready','busy') { 'ready' }
        elseif ($raw -eq 'warming') { 'warming' }
        else { 'idle' }
    [pscustomobject]@{state=$phase;code=$code;rawState=$raw;warmTabs=[int]$Health.pool.warm
        busyTabs=[int]$Health.pool.busy;totalTabs=[int]$Health.pool.total;leases=[int]$Health.leases
        resident=[bool]$Health.resident;message=[string]$Health.message}
}

function New-CopilotBridgeAnchor {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowEmptyString()][string]$ClientName,[string]$StateDir,[string]$EdgeProfileDir,
        [ValidateRange(1,16)][int]$PoolSize=4,[ValidateRange(1,16)][int]$WarmTabs=1,
        [switch]$Resident,[ValidateSet('cdp','mock')][string]$Transport='cdp')
    if ($WarmTabs -gt $PoolSize) { throw 'invalid_target' }
    $paths=Resolve-BridgeClientPaths $ClientName $StateDir $EdgeProfileDir
    [hashtable]::Synchronized(@{
        ClientName=$ClientName;ClientKey=$paths.ClientKey;StateDir=$paths.StateDir;EdgeProfileDir=$paths.EdgeProfileDir
        PoolSize=$PoolSize;WarmTabs=$WarmTabs;Resident=[bool]$Resident;Transport=$Transport
        StateLock=[object]::new();ConnectLock=[Threading.SemaphoreSlim]::new(1,1)
        Phase='idle';Code=$null;Connection=$null;Closing=$false;Snapshot=$null;WarmupTask=$null
    })
}

function Set-BridgeAnchorPhase($Anchor,$Connection,$Phase,$Code,$Snapshot) {
    [Threading.Monitor]::Enter($Anchor.StateLock)
    try {
        if ($Anchor.Closing -or ![object]::ReferenceEquals($Anchor.Connection,$Connection)) { return }
        $Anchor.Phase=$Phase
        $Anchor.Code=$Code
        if ($Snapshot) { $Anchor.Snapshot=$Snapshot }
    } finally { [Threading.Monitor]::Exit($Anchor.StateLock) }
}

function Clear-BridgeAnchorConnection($Anchor,$Connection) {
    [Threading.Monitor]::Enter($Anchor.StateLock)
    try {
        if (!$Anchor.Closing -and [object]::ReferenceEquals($Anchor.Connection,$Connection)) {
            $Anchor.Connection=$null
            $Anchor.Snapshot=$null
            $Anchor.Phase='idle'
            $Anchor.Code=$null
        }
    } finally { [Threading.Monitor]::Exit($Anchor.StateLock) }
}

function Update-BridgeAnchorHealth($Anchor,$Connection) {
    $view=ConvertTo-CopilotBridgeState (Invoke-BridgeHttp $Connection GET health)
    Set-BridgeAnchorPhase $Anchor $Connection $view.state $view.code $view
    $view
}

function Get-CopilotBridgeAnchorState {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Anchor,[switch]$Refresh)
    $c=$Anchor.Connection
    if ($Refresh -and $c -and !$Anchor.Closing) {
        try { $null=Update-BridgeAnchorHealth $Anchor $c }
        catch {
            if ((Get-BridgeFailureCode $_) -ne 'host_unavailable') { throw }
            Clear-BridgeAnchorConnection $Anchor $c
        }
    }
    [Threading.Monitor]::Enter($Anchor.StateLock)
    try {
        $c=$Anchor.Connection
        $v=$Anchor.Snapshot
        $phase=$Anchor.Phase
        $code=$Anchor.Code
        [pscustomobject]@{state=$phase;code=$code;connected=($null -ne $c -and !$Anchor.Closing)
            leaseId=if ($c) { $c.leaseId };pid=if ($c) { $c.pid } else { $null }
            warmTabs=if ($v) { $v.warmTabs } else { 0 };busyTabs=if ($v) { $v.busyTabs } else { 0 }
            totalTabs=if ($v) { $v.totalTabs } else { 0 }
            resident=if ($c) { $c.resident } else { $Anchor.Resident }
            message=if ($code) { Get-BridgeMessage $code } else { Get-BridgeMessage $phase }}
    } finally { [Threading.Monitor]::Exit($Anchor.StateLock) }
}

function Assert-BridgeAnchorOpen($Anchor,$CancelCheck) {
    if ($Anchor.Closing) { throw 'anchor_closed' }
    if ($CancelCheck -and (& $CancelCheck)) { throw 'cancelled' }
}

function Connect-CopilotBridgeAnchor {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Anchor,[ValidateRange(1,300)][int]$TimeoutSec=30,[scriptblock]$CancelCheck)
    $clock=[Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BridgeAnchorOpen $Anchor $CancelCheck
        if ($clock.Elapsed.TotalSeconds -ge $TimeoutSec) { throw 'host_start_timeout' }
    } until ($Anchor.ConnectLock.Wait(100))
    try {
        Assert-BridgeAnchorOpen $Anchor $CancelCheck
        $c=$Anchor.Connection
        if ($c -and $c.leaseId -and (Test-BridgeProcess $c.pid $c.startTimeUtc)) { return $c }
        Clear-BridgeAnchorConnection $Anchor $c
        Set-BridgeAnchorPhase $Anchor $null connecting
        $cancel=$CancelCheck
        $options=@{ClientName=$Anchor.ClientName;StateDir=$Anchor.StateDir;EdgeProfileDir=$Anchor.EdgeProfileDir
            PoolSize=$Anchor.PoolSize;Transport=$Anchor.Transport;Resident=$Anchor.Resident;TimeoutSec=$TimeoutSec
            CancelCheck={ $Anchor.Closing -or ($cancel -and (& $cancel)) }}
        try {
            $c=Connect-CopilotBridge @options
            [Threading.Monitor]::Enter($Anchor.StateLock)
            try { $Anchor.Connection=$c } finally { [Threading.Monitor]::Exit($Anchor.StateLock) }
            Assert-BridgeAnchorOpen $Anchor $null
            $null=Update-BridgeAnchorHealth $Anchor $c
            $c
        } catch {
            if ($Anchor.Closing) { throw 'anchor_closed' }
            $code=Get-BridgeFailureCode $_
            if ($code -eq 'cancelled') { Set-BridgeAnchorPhase $Anchor $Anchor.Connection idle }
            else { Set-BridgeAnchorPhase $Anchor $Anchor.Connection error $code }
            throw
        }
    } finally { $null=$Anchor.ConnectLock.Release() }
}

# Only retry before acceptance. A poll failure must never submit a second job.
function Invoke-BridgeWithConnection($Target,[scriptblock]$Action,[scriptblock]$CancelCheck) {
    if ($Target -isnot [hashtable] -or !$Target.ContainsKey('ConnectLock')) { return & $Action $Target }
    for ($attempt=0;$attempt -lt 2;$attempt++) {
        $c=Connect-CopilotBridgeAnchor $Target -CancelCheck $CancelCheck
        try { return & $Action $c }
        catch {
            $code=Get-BridgeFailureCode $_
            if ($code -eq 'signin_required') { Set-BridgeAnchorPhase $Target $c signin_required $code }
            if ($code -eq 'untrusted_origin') { Set-BridgeAnchorPhase $Target $c error $code }
            if ($attempt -or $code -notin 'host_unavailable','invalid_client','unknown_lease') { throw }
            Clear-BridgeAnchorConnection $Target $c
        }
    }
}

function Invoke-BridgeTargetHttp($Connection,$Method,$Route) {
    Invoke-BridgeWithConnection $Connection {
        param($current)
        $body=if ($Method -eq 'POST') { @{leaseId=$current.leaseId} }
        Invoke-BridgeHttp $current $Method $Route $body
    }
}

function Get-CopilotBridgeHealth {
    [CmdletBinding()]
    param([Parameter(Mandatory)]$Connection)
    Invoke-BridgeTargetHttp $Connection GET health
}

function Remove-BridgeWarmupTask($Task,$TimeoutMs) {
    if (!$Task) { return }
    try {
        if (!$Task.Handle.AsyncWaitHandle.WaitOne($TimeoutMs)) { $Task.Worker.Stop() }
        try { $null=$Task.Worker.EndInvoke($Task.Handle) } catch [Management.Automation.PipelineStoppedException] {}
    } finally { $Task.Worker.Dispose() }
}

function Start-CopilotBridgeWarmup {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Anchor,[ValidateRange(0,16)][int]$TargetReadyTabs=0,
        [ValidateRange(1,300)][int]$TimeoutSec=60,[switch]$Async,[scriptblock]$CancelCheck)
    Assert-BridgeAnchorOpen $Anchor $CancelCheck
    $target=if ($TargetReadyTabs) { $TargetReadyTabs } else { $Anchor.WarmTabs }
    if ($target -gt $Anchor.PoolSize) { throw 'invalid_target' }
    if ($Async) {
        # Serialize task publication with Close, independently of snapshot reads.
        [Threading.Monitor]::Enter($Anchor)
        try {
            Assert-BridgeAnchorOpen $Anchor $null
            $task=$Anchor.WarmupTask
            if ($task -and !$task.Handle.IsCompleted) { return Get-CopilotBridgeAnchorState $Anchor }
            $Anchor.WarmupTask=$null
            Remove-BridgeWarmupTask $task 0
            $c=$Anchor.Connection
            if (!$c) { Set-BridgeAnchorPhase $Anchor $null connecting }
            elseif ($Anchor.Phase -ne 'ready') { Set-BridgeAnchorPhase $Anchor $c warming }
            $worker=[powershell]::Create()
            try {
                $null=$worker.AddScript({
                    param($path,$a,$goal,$seconds,$check)
                    $ErrorActionPreference='Stop'
                    . $path
                    try { $null=Start-CopilotBridgeWarmup $a $goal $seconds -CancelCheck $check }
                    catch {
                        $code=Get-BridgeFailureCode $_
                        if ($code -eq 'cancelled') { Set-BridgeAnchorPhase $a $a.Connection idle }
                        else { Set-BridgeAnchorPhase $a $a.Connection error $code }
                    }
                }).AddArgument("$PSScriptRoot\CopilotBridgeClient.ps1").AddArgument($Anchor).AddArgument($target).AddArgument($TimeoutSec).AddArgument($CancelCheck)
                $Anchor.WarmupTask=@{Worker=$worker;Handle=$worker.BeginInvoke()}
            } catch { $worker.Dispose(); throw }
            return Get-CopilotBridgeAnchorState $Anchor
        } finally { [Threading.Monitor]::Exit($Anchor) }
    }
    $c=Connect-CopilotBridgeAnchor $Anchor $TimeoutSec $CancelCheck
    Assert-BridgeAnchorOpen $Anchor $CancelCheck
    $null=Initialize-CopilotBridge $c $target
    Set-BridgeAnchorPhase $Anchor $c warming
    $timer=[Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-BridgeAnchorOpen $Anchor $CancelCheck
        $view=Update-BridgeAnchorHealth $Anchor $c
        if ($view.warmTabs -ge $target -or $view.state -in 'signin_required','error') { break }
        Start-Sleep -Milliseconds 200
    } while ($timer.Elapsed.TotalSeconds -lt $TimeoutSec)
    Get-CopilotBridgeAnchorState $Anchor
}

function Invoke-CopilotBridgeAnchorTurn {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Anchor,[Parameter(Mandatory)][hashtable]$Request,
        [ValidateRange(0,120)][int]$WarmWaitSec=20,[ValidateRange(50,5000)][int]$PollWaitMs=250,
        [scriptblock]$OnProgress,[scriptblock]$CancelCheck)
    $accepted=Invoke-BridgeWithConnection $Anchor {
        param($current)
        $timer=[Diagnostics.Stopwatch]::StartNew()
        while ($true) {
            Assert-BridgeAnchorOpen $Anchor $CancelCheck
            $view=Update-BridgeAnchorHealth $Anchor $current
            if ($view.state -eq 'signin_required') { throw 'signin_required' }
            if ($view.state -ne 'warming' -or $timer.Elapsed.TotalSeconds -ge $WarmWaitSec) { break }
            Start-Sleep -Milliseconds 250
        }
        Assert-BridgeAnchorOpen $Anchor $CancelCheck
        @{Connection=$current;Job=(Start-CopilotBridgeJob $current $Request)}
    } $CancelCheck
    $c=$accepted.Connection
    $id=$accepted.Job.jobId
    $reason=$null
    do {
        try {
            if (!$reason -and ($Anchor.Closing -or ($CancelCheck -and (& $CancelCheck)))) {
                $reason=if ($Anchor.Closing) { 'anchor_closed' } else { 'cancelled' }
                $null=Stop-CopilotBridgeJob $c $id
            }
            $record=Get-CopilotBridgeJob $c $id -WaitMs $PollWaitMs
        } catch {
            if ($Anchor.Closing) { throw 'anchor_closed' }
            if ($reason -and (Get-BridgeFailureCode $_) -eq 'host_unavailable') { throw $reason }
            throw
        }
        if ($OnProgress) { $null=& $OnProgress $record }
    } while ($record.status -in 'queued','running')
    if ($record.status -eq 'succeeded') { Set-BridgeAnchorPhase $Anchor $c ready }
    elseif ($record.error) {
        switch ($record.error.code) {
            'signin_required' { Set-BridgeAnchorPhase $Anchor $c signin_required signin_required }
            'untrusted_origin' { Set-BridgeAnchorPhase $Anchor $c error untrusted_origin }
        }
    }
    $record
}

function Invoke-CopilotBridgeAnchorSignin {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Anchor,[ValidateRange(10,3600)][int]$TimeoutSec=300,
        [ValidateRange(0,16)][int]$WarmTabsAfterSignin=1,[scriptblock]$CancelCheck)
    Assert-BridgeAnchorOpen $Anchor $CancelCheck
    if ($WarmTabsAfterSignin -gt $Anchor.PoolSize) { throw 'invalid_target' }
    Invoke-BridgeWithConnection $Anchor {
        param($current)
        for ($retry=0;;$retry++) {
            Assert-BridgeAnchorOpen $Anchor $CancelCheck
            try { $result=Invoke-CopilotBridgeSignin $current $TimeoutSec; break }
            catch {
                if ($retry -ge 5 -or (Get-BridgeFailureCode $_) -ne 'service_busy') { throw }
                Start-Sleep -Seconds 1
            }
        }
        Set-BridgeAnchorPhase $Anchor $current ready
        if ($WarmTabsAfterSignin) { $null=Initialize-CopilotBridge $current $WarmTabsAfterSignin }
        $result
    } $CancelCheck
}

function Close-CopilotBridgeAnchor {
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Anchor,[switch]$StopHost,[ValidateRange(100,60000)][int]$TimeoutMs=10000)
    [Threading.Monitor]::Enter($Anchor.StateLock)
    try {
        if ($Anchor.Closing) { return }
        $Anchor.Closing=$true
        $Anchor.Phase='closed'
        $Anchor.Code=$null
        $Anchor.Snapshot=$null
    } finally { [Threading.Monitor]::Exit($Anchor.StateLock) }
    [Threading.Monitor]::Enter($Anchor)
    try { $task=$Anchor.WarmupTask; $Anchor.WarmupTask=$null }
    finally { [Threading.Monitor]::Exit($Anchor) }
    try { Remove-BridgeWarmupTask $task $TimeoutMs }
    finally {
        $Anchor.ConnectLock.Wait()
        try {
            [Threading.Monitor]::Enter($Anchor.StateLock)
            try { $c=$Anchor.Connection; $Anchor.Connection=$null }
            finally { [Threading.Monitor]::Exit($Anchor.StateLock) }
        } finally { $null=$Anchor.ConnectLock.Release() }
        if ($c) {
            $release=Release-BridgeConnection $c
            $wait=(!$c.resident -or $StopHost) -and (!$release -or !$release.leases)
            if ($StopHost -and $wait) {
                try { $null=Invoke-BridgeHttp $c POST shutdown @{} }
                catch {
                    $code=Get-BridgeFailureCode $_
                    if ($code -eq 'active_leases') { $wait=$false }
                    elseif ($code -ne 'host_unavailable') { throw }
                }
            }
            if ($wait) { Wait-BridgeHostExit $c $TimeoutMs -ForceOwned }
        }
    }
}
