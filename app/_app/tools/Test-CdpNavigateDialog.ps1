$ErrorActionPreference='Stop'
. "$PSScriptRoot\..\copilot-bridge\BridgeCommon.ps1"
. "$PSScriptRoot\..\copilot-bridge\BridgeCdp.ps1"
$session=@{}
$context=@{}
function Assert-BridgeActive($Context) { if ($null -eq $Context) { throw 'missing context' } }
function Get-BridgePageOrigin { Get-BridgeOrigin $script:url }
function Invoke-BridgeCdp($Method,$Parameters) {
    $script:operations++
    if ($Method -ne 'Runtime.evaluate' -or !$Parameters.userGesture) { throw 'missing gesture' }
    @{result=[pscustomobject]@{type='boolean';value=$true}}
}
$script:operations=0
foreach ($url in 'https://m365.cloud.microsoft/chat/','https://copilot.cloud.microsoft/home') {
    $null=Invoke-BridgePage 'return true;' -UserGesture
}
foreach ($url in 'http://copilot.cloud.microsoft','https://copilot.cloud.microsoft.example.invalid','https://copilot.cloud.microsoft:444') {
    $blocked=$false
    try { $null=Invoke-BridgePage 'return true;' -UserGesture } catch { $blocked=$_.Exception.Message -eq 'untrusted_origin' }
    if (!$blocked) { throw 'untrusted navigation allowed' }
}
if ($script:operations -ne 2) { throw 'unexpected operation after redirect' }
Write-Host 'PASS bridge origin after navigation'
