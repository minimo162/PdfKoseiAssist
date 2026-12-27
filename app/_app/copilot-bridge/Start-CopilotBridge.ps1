[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ClientName,
    [ValidateRange(0,65535)][int]$Port=0,
    [string]$EdgeProfileDir,
    [string]$StateDir,
    [switch]$Resident,
    [ValidateRange(1,16)][int]$PoolSize=4,
    [ValidateRange(1,86400)][int]$SessionIdleSec=900,
    [ValidateSet('mock','cdp')][string]$Transport='cdp',
    [ValidateRange(1,2147483647)][int]$JobTtlSec=1800,
    [ValidateRange(1,2147483647)][int]$MaxAttachmentMiB=512
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version 2.0
if ($Transport -eq 'mock' -and $env:COPILOT_BRIDGE_ALLOW_MOCK -cne '1') { exit 2 }
. "$PSScriptRoot\BridgeCommon.ps1"
. "$PSScriptRoot\CopilotBridgeServer.ps1"
$paths=Resolve-BridgeClientPaths $ClientName $StateDir $EdgeProfileDir
$StateDir=$paths.StateDir
$name=Get-BridgeMutexName $StateDir
$mutex=[Threading.Mutex]::new($false,$name)
$locked=$false
try {
    try { $locked=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked=$true }
    if (!$locked) { exit 3 }
    # 1 回にまとめて、起動のたびに走るコンパイラとウイルス検査を減らす。
    Add-Type -LiteralPath @(foreach ($module in 'BridgeHttp','JobObject','ArtifactDirectory','BridgeJson') { "$PSScriptRoot\$module.cs" })
    [void][IO.Directory]::CreateDirectory($StateDir)
    $instance=$name.Substring($name.IndexOf('\')+1)
    $temp=[IO.Path]::Combine([IO.Path]::GetTempPath(),'copilot-bridge',$instance)
    Remove-BridgeDirectory $temp
    $options=@{ClientName=$ClientName;ClientKey=$paths.ClientKey
        StateDir=$StateDir;Profile=$paths.EdgeProfileDir;Transport=$Transport
        MaxAttachmentBytes=([long]$MaxAttachmentMiB * 1MB)
        PoolSize=$PoolSize;SessionIdleSec=$SessionIdleSec;JobTtlSec=$JobTtlSec;Temp=$temp;Group=[CopilotBridge.JobObject]::new()}
    try { Start-BridgeServer $options $Port $Resident }
    finally {
        try {
            # ジョブを閉じるだけでは、中のプロセスが消える前にホストが終わる。先に全部いなくなったことを確かめる。
            if (!$options.Group.WaitForExit(0)) { $null=$options.Group.Terminate(5000) }
            $options.Group.Dispose()
        }
        finally { if ($Transport -eq 'cdp') { Exit-BridgeEdgeProfile $options.Profile } }
        Remove-BridgeDirectory $temp
    }
} catch {
    [Console]::Error.WriteLine(('Bridge failed ({0} line {1})' -f $_.Exception.GetType().Name,$_.InvocationInfo.ScriptLineNumber))
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
