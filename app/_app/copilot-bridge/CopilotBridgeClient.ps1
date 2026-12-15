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
    try { $response=$req.GetResponse() }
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
    param([Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$ClientName,
        [string]$StateDir=$BridgeStateDefault,[string]$EdgeProfileDir=$BridgeProfileDefault,
        [ValidateRange(1,16)][int]$PoolSize=4,
        [ValidateSet('cdp','mock')][string]$Transport='cdp')
    $ErrorActionPreference='Stop'
    if ($Transport -eq 'mock' -and $env:COPILOT_BRIDGE_ALLOW_MOCK -cne '1') { throw 'mock_disabled' }
    $StateDir=[IO.Path]::GetFullPath($StateDir).TrimEnd('\')
    $EdgeProfileDir=[IO.Path]::GetFullPath($EdgeProfileDir).TrimEnd('\')
    $file=[IO.Path]::Combine($StateDir,'bridge.json')
    $child=$null
    $last=[datetime]::UtcNow
    $deadline=$last.AddSeconds(30)
    try {
        do {
            if ([IO.File]::Exists($file)) {
                $info=ConvertFrom-Json -InputObject (Read-BridgeText $file)
                if ($info.host -cne '127.0.0.1' -or $info.port -isnot [int] -or
                    $info.port -lt 1 -or $info.port -gt 65535 -or $info.tokenFile -cne 'bridge.token') { throw 'invalid_discovery' }
                $started=[datetime]::Parse($info.startTimeUtc).ToUniversalTime()
                if (Test-BridgeProcess $info.pid $started) {
                    $connection=[pscustomobject]@{pid=$info.pid;startTimeUtc=$started;port=$info.port
                        StateDir=$StateDir;owned=($null -ne $child -and $child.Id -eq $info.pid);leaseId=$null}
                    $health=Invoke-BridgeHttp $connection GET health
                    if ($health.protocolVersion -ne 2 -or !$health.ok -or $health.transport -ne $Transport -or
                        ([version]$health.version).ToString(2) -ne ([version]$BridgeVersion).ToString(2)) { throw 'incompatible_host' }
                    $lease=Invoke-BridgeHttp $connection POST lease @{clientName=$ClientName;clientPid=$PID;clientStartTimeUtc=[Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().ToString('o')}
                    $connection.leaseId=$lease.leaseId
                    return $connection
                }
            }
            if (!$child) {
                $cmd='-NoLogo -NoProfile -STA -NonInteractive -ExecutionPolicy Bypass -File "{0}" -StateDir "{1}" -EdgeProfileDir "{2}" -Transport {3} -PoolSize {4}' -f
                    "$PSScriptRoot\Start-CopilotBridge.ps1",$StateDir,$EdgeProfileDir,$Transport,$PoolSize
                $child=Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList $cmd -WindowStyle Hidden -PassThru
                $null=$child.Handle
            } elseif ($child.HasExited -and $child.ExitCode -ne 3) { throw 'host_start_failed' }
            Start-Sleep -Milliseconds 50
            $now=[datetime]::UtcNow
            $deadline=Update-BridgeDeadline $deadline $last $now
            $last=$now
        } while ($now -lt $deadline)
        throw 'host_start_timeout'
    } finally { if ($child) { $child.Dispose() } }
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
    Invoke-BridgeHttp $Connection POST sessions @{leaseId=$Connection.leaseId}
}

function Get-CopilotBridgeSession($Connection,[ValidatePattern('^[a-f0-9]{32}$')][string]$SessionId) {
    Invoke-BridgeHttp $Connection GET "sessions/$SessionId"
}

function Remove-CopilotBridgeSession($Connection,[ValidatePattern('^[a-f0-9]{32}$')][string]$SessionId) {
    Invoke-BridgeHttp $Connection DELETE "sessions/$SessionId"
}

function Get-CopilotBridgeModels($Connection) { Invoke-BridgeHttp $Connection GET models }

function Invoke-CopilotBridgeSignin($Connection,[ValidateRange(10,3600)][int]$TimeoutSec=300) {
    Invoke-BridgeHttp $Connection POST signin @{timeoutSec=$TimeoutSec}
}

function Initialize-CopilotBridge($Connection,[int]$TargetReadyTabs=1) {
    Invoke-BridgeHttp $Connection POST warmup @{targetReadyTabs=$TargetReadyTabs}
}

function Disconnect-CopilotBridge($Connection) {
    $null=Invoke-BridgeHttp $Connection POST release @{leaseId=$Connection.leaseId}
}
