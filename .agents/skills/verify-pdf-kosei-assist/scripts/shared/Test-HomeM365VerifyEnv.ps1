#Requires -Version 5.1
<#
    検証の前提だけを確かめる（Edge の起動・サインイン・送信はしない）。
    0 = 前提がそろっている / 10 = そろっていない。足りないものは [DOCTOR_BLOCKED] の行で示す。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$EdgeProfileDir,
    [Parameter(Mandatory=$true)][string]$MutexName,
    [switch]$SkipLiveNetwork,
    [ValidateRange(1,600)][int]$TimeoutSec = 45,
    [string]$LiveHost = 'copilot.cloud.microsoft'
)
$ErrorActionPreference = 'Stop'
$problems = [Collections.Generic.List[string]]::new()

if ($PSVersionTable.PSVersion.Major -ne 5) { $problems.Add('Windows PowerShell 5.1 is required.') }
$edge = @(foreach ($base in ${env:ProgramFiles(x86)},$env:ProgramFiles,$env:LOCALAPPDATA) {
    if ($base) { Join-Path $base 'Microsoft\Edge\Application\msedge.exe' }
}) | Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
if (!$edge) { $problems.Add('Microsoft Edge is not installed.') }

# プロファイルの形（Local State と Default）が無いと、別のプロファイルを新しく作ってしまう。
$localState = Join-Path $EdgeProfileDir 'Local State'
if (![IO.File]::Exists($localState)) { $problems.Add('Edge profile has no Local State.') }
else {
    try { $null = [IO.File]::ReadAllText($localState) | ConvertFrom-Json } catch { $problems.Add('Edge profile Local State is not readable JSON.') }
}
if (![IO.Directory]::Exists((Join-Path $EdgeProfileDir 'Default'))) { $problems.Add('Edge profile has no Default directory.') }

# 同じ環境を使う別の検証と重なっていないこと。呼び出し元のスレッドが持っている分は再入で通る。
$mutex = [Threading.Mutex]::new($false,$MutexName)
$held = $false
try {
    try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { $problems.Add('Another verification is using this environment.') }
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

if (!$SkipLiveNetwork) {
    $client = [Net.Sockets.TcpClient]::new()
    try {
        $connect = $client.BeginConnect($LiveHost,443,$null,$null)
        if (!$connect.AsyncWaitHandle.WaitOne([TimeSpan]::FromSeconds($TimeoutSec))) { throw 'timeout' }
        $client.EndConnect($connect)
    } catch { $problems.Add("Cannot reach ${LiveHost}:443.") } finally { $client.Close() }
}

if ($problems.Count) {
    foreach ($problem in $problems) { Write-Output "[DOCTOR_BLOCKED] $problem" }
    exit 10
}
Write-Output ('DOCTOR ok edge=found profile=ready mutex=free network=' + $(if ($SkipLiveNetwork) { 'skipped' } else { 'reachable' }))
exit 0
