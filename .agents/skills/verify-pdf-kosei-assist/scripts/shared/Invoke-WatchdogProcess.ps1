#Requires -Version 5.1
<#
    子プロセスを1つ動かし、全体の制限時間と「出力が止まったままの時間」を見張る。
    子の終了コードをそのまま返す。時間切れ・停止なら、そのプロセスの木だけを止めて 40 を返す。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$FilePath,
    [string[]]$ArgumentList = @(),
    [Parameter(Mandatory=$true)][string]$WorkingDirectory,
    [Parameter(Mandatory=$true)][string]$LogDirectory,
    [Parameter(Mandatory=$true)][ValidatePattern('^[\w-]+$')][string]$StepName,
    [Parameter(Mandatory=$true)][string]$RunToken,
    [ValidateRange(1,7200)][int]$StepTimeoutSec = 300,
    [ValidateRange(1,7200)][int]$StallTimeoutSec = 60
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$null = [IO.Directory]::CreateDirectory($LogDirectory)
$outLog = Join-Path $LogDirectory "$StepName.out.log"
$errLog = Join-Path $LogDirectory "$StepName.err.log"
$timeline = Join-Path $LogDirectory 'step-timeline.jsonl'

function Add-Timeline([string]$Event,[hashtable]$Data=@{}) {
    $row = [ordered]@{ at_utc=[DateTime]::UtcNow.ToString('o'); run=$RunToken; step=$StepName; event=$Event }
    foreach ($key in $Data.Keys) { $row[$key] = $Data[$key] }
    [IO.File]::AppendAllText($timeline,(($row | ConvertTo-Json -Compress) + "`n"),$utf8)
}
# CommandLineToArgvW の規則で、空白・引用符・末尾の \ を含む引数をそのまま渡す。
function ConvertTo-NativeArgument([string]$Value) {
    if ($Value -and $Value -notmatch '[\s"]') { return $Value }
    return '"' + (($Value -replace '(\\*)"','$1$1\"') -replace '(\\+)$','$1$1') + '"'
}
function Get-LogLength {
    $total = 0L
    foreach ($path in $outLog,$errLog) {
        try {
            $stream = [IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)
            try { $total += $stream.Length } finally { $stream.Dispose() }
        } catch {}
    }
    return $total
}

$arguments = @($ArgumentList | ForEach-Object { ConvertTo-NativeArgument ([string]$_) }) -join ' '
$start = @{ FilePath=$FilePath; WorkingDirectory=$WorkingDirectory; WindowStyle='Hidden'; PassThru=$true
    RedirectStandardOutput=$outLog; RedirectStandardError=$errLog }
if ($arguments) { $start.ArgumentList = $arguments }
$process = Start-Process @start
$null = $process.Handle   # 先に握っておかないと、終了後に ExitCode を読めない。
Add-Timeline 'started' @{ pid=$process.Id }
$clock = [Diagnostics.Stopwatch]::StartNew()
$quiet = [Diagnostics.Stopwatch]::StartNew()
$seen = 0L
$reason = ''
try {
    while (!$process.WaitForExit(250)) {
        $length = Get-LogLength
        if ($length -ne $seen) { $seen = $length; $quiet.Restart() }
        if ($clock.Elapsed.TotalSeconds -ge $StepTimeoutSec) { $reason = 'step_timeout'; break }
        if ($quiet.Elapsed.TotalSeconds -ge $StallTimeoutSec) { $reason = 'stalled'; break }
    }
    if (!$reason) {
        $process.WaitForExit()
        $code = $process.ExitCode
        Add-Timeline 'exited' @{ exit_code=$code; elapsed_ms=$clock.ElapsedMilliseconds; output_bytes=(Get-LogLength) }
        exit $code
    }
    # ハンドルを握っている間は PID が使い回されない。自分が起動した木だけを止める。
    $null = & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F
    $stopped = $process.WaitForExit(10000)
    Add-Timeline $reason @{ stopped=$stopped; elapsed_ms=$clock.ElapsedMilliseconds; quiet_ms=$quiet.ElapsedMilliseconds }
    Write-Output "[WATCHDOG_$($reason.ToUpperInvariant())] $StepName elapsed_ms=$($clock.ElapsedMilliseconds) stopped=$stopped"
    exit 40
} finally { $process.Dispose() }
