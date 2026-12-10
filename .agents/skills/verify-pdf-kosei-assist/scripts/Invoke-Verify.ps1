#Requires -Version 5.1
[CmdletBinding()]
param([ValidateSet('Fast','Live')][string]$Tier = 'Fast', [string[]]$FeatureIds, [string]$ArtifactPath)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..\..')).Path
$skill = Split-Path -Parent $PSScriptRoot
$contract = Get-Content -LiteralPath (Join-Path $skill 'contract.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$key = $Tier.ToLowerInvariant()
$required = @($contract.requiredFeatures.$key)
if ($FeatureIds -and @(Compare-Object $required @($FeatureIds -split ',')).Count) { throw 'Select every required feature for the tier.' }
if (!$ArtifactPath) {
    $artifact = Get-ChildItem -LiteralPath (Join-Path $repo 'dist') -File -Filter '*.zip' |
        Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
} else { $artifact = Get-Item -LiteralPath $ArtifactPath }
if (!$artifact -or $artifact.PSIsContainer -or !$artifact.FullName.StartsWith($repo + '\',[StringComparison]::OrdinalIgnoreCase)) {
    Write-Output '[LAUNCH_FAILED] A release ZIP under the repository is required.'
    exit 20
}
$token = 'verify-run-' + [guid]::NewGuid().ToString('N')
$base = Join-Path $repo '.verify-evidence'
$run = @{
    repo = $repo; skill = $skill; tier = $key; token = $token; start = [DateTime]::UtcNow
    artifact = $artifact.FullName; relative = $artifact.FullName.Substring($repo.Length+1).Replace('\','/')
    hash = (Get-FileHash -LiteralPath $artifact.FullName).Hash
    temp = Join-Path $env:TEMP $token; base = $base; dir = Join-Path $base $token
    shared = Join-Path $env:USERPROFILE '.agents\skills\assert-evidence\scripts'
    required = $required; contract = $contract
}
$run.profile = Join-Path $run.temp 'data\edge-profile'
$run.logs = Join-Path $run.temp 'logs'
$code = 20
$mutex = $null
$held = $false
try {
    [void][IO.Directory]::CreateDirectory($run.dir)
    [void][IO.Directory]::CreateDirectory($run.logs)
    & "$PSScriptRoot\steps\01-Launch.ps1" $run
    $code = 10
    if ($key -eq 'live') {
        $mutex = [Threading.Mutex]::new($false,'Global\HomeM365CopilotVerifyLock')
        try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { throw '[DOCTOR_BLOCKED] Home M365 verification already running.' }
    }
    & "$PSScriptRoot\steps\02-Doctor.ps1" $run
    $code = 30
    & "$PSScriptRoot\steps\03-Drive.ps1" $run
    $code = $LASTEXITCODE
} catch {
    Write-Output (($_.Exception.Message -replace '(?i)[a-z]:[\\/]users[\\/][^\\/\s]+','%USERPROFILE%') -replace '(?i)https?://\S+','<url>')
} finally {
    try {
        & "$PSScriptRoot\steps\05-Cleanup.ps1" $run
        if (!$code) { $code = $LASTEXITCODE }
    } catch {
        $message = $_.Exception.Message -replace '(?i)[a-z]:[\\/]users[\\/][^\\/\s]+','%USERPROFILE%'
        Write-Output "[CLEANUP_ORPHAN_LEAK] $message"
        if (!$code) { $code = 50 }
    } finally {
        if ($held) { $mutex.ReleaseMutex() }
        if ($mutex) { $mutex.Dispose() }
    }
}
if (!$code) {
    try {
        & "$PSScriptRoot\steps\04-Evidence.ps1" $run
        $code = $LASTEXITCODE
    } catch {
        Write-Output ('[EVIDENCE_INVALID] ' + ($_.Exception.Message -replace '(?i)[a-z]:[\\/]users[\\/][^\\/\s]+','%USERPROFILE%'))
        $code = 60
    }
}
exit $code
