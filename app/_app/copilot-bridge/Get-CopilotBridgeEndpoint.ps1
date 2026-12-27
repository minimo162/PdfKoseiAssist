# ほかの言語から HTTP で使うための入口。ホストを用意し、つなぎ先を 1 行の JSON で標準出力に書いて終わる。
[CmdletBinding()]
param(
    [string]$ClientName='default',
    [ValidateRange(0,65535)][int]$Port=0,
    [ValidateRange(1,16)][int]$PoolSize=4,
    [ValidateRange(0,2147483647)][int]$OwnerPid=0,
    [ValidateRange(15,3600)][int]$LeaseTtlSec=300,
    [switch]$Resident,
    [switch]$IncludeToken,
    [string]$StateDir,
    [string]$EdgeProfileDir,
    [ValidateSet('cdp','mock')][string]$Transport='cdp'
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version 2.0
$connection=$null
$exit=0
try {
    . "$PSScriptRoot\CopilotBridgeClient.ps1"
    $connection=Connect-CopilotBridge -ClientName $ClientName -StateDir $StateDir -EdgeProfileDir $EdgeProfileDir -Resident:$Resident `
        -PoolSize $PoolSize -Transport $Transport -Port $Port
    # この入口はすぐ終わる。自分の lease を手放す前に、使う側の lease を残してホストを保つ。
    $lease=$null
    if ($OwnerPid) { $lease=Invoke-BridgeHttp $connection POST lease @{clientName=$ClientName;clientPid=$OwnerPid} }
    elseif (!$connection.resident) { $lease=Invoke-BridgeHttp $connection POST lease @{clientName=$ClientName;ttlSec=$LeaseTtlSec} }
    $health=Invoke-BridgeHttp $connection GET health
    $base="http://127.0.0.1:$($connection.port)"
    $file=[IO.Path]::Combine($connection.StateDir,'bridge.token')
    $result=[ordered]@{ok=$true;clientName=$ClientName;baseUrl=$base;v1BaseUrl="$base/v1";v2BaseUrl="$base/v2";host='127.0.0.1'
        port=$connection.port;pid=$connection.pid;protocolVersion=[int]$health.protocolVersion;version=[string]$health.version
        leaseId=(Get-BridgeField $lease leaseId);leaseExpiresAtUtc=(Get-BridgeField $lease expiresAtUtc);tokenFile=$file}
    if ($IncludeToken) { $result.token=Read-BridgeText $file }
} catch {
    $exit=1
    $code='internal_error'
    if (Get-Command Get-BridgeFailureCode -CommandType Function -ErrorAction SilentlyContinue) {
        $found=[string](Get-BridgeFailureCode $_)
        if ($found -cmatch '\A[a-z_]{1,40}\z') { $code=$found }
    }
    $message=if (Get-Command Get-BridgeMessage -CommandType Function -ErrorAction SilentlyContinue) { Get-BridgeMessage $code } else { $code }
    $result=[ordered]@{ok=$false;error=[ordered]@{code=$code;message=$message}}
}
try { $null=Release-BridgeConnection $connection } catch {}
$bytes=[Text.UTF8Encoding]::new($false).GetBytes((ConvertTo-Json -InputObject $result -Depth 8 -Compress)+"`n")
$out=[Console]::OpenStandardOutput()
$out.Write($bytes,0,$bytes.Length)
$out.Flush()
exit $exit
