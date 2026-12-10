param($Run)
$free = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Run.temp)).AvailableFreeSpace / 1GB
if ($free -lt 15) { throw '[DOCTOR_BLOCKED] Temporary drive has less than 15 GiB available.' }
$Run.free = [Math]::Round($free,2)
$mutexName = 'Local\PdfKoseiVerifyDoctor_' + $Run.token
if ($Run.tier -eq 'live') {
    $mutexName = 'Global\HomeM365CopilotVerifyLock'
    $Run.profile = Join-Path $env:LOCALAPPDATA 'vpack\edge\copilot'
    if (![IO.File]::Exists((Join-Path $Run.profile 'Local State'))) { throw '[DOCTOR_BLOCKED] Dedicated Edge profile is missing.' }
}
if ($Run.tier -eq 'fast') {
    # The shared offline doctor checks profile layout before skipping network.
    [void][IO.Directory]::CreateDirectory((Join-Path $Run.profile 'Default'))
    [IO.File]::WriteAllText((Join-Path $Run.profile 'Local State'),'{}')
}
$doctor = Join-Path $Run.shared 'Test-HomeM365VerifyEnv.ps1'
& $doctor -EdgeProfileDir $Run.profile -MutexName $mutexName -SkipLiveNetwork:($Run.tier -eq 'fast') -TimeoutSec $Run.contract.stepTimeoutSec.'02-Doctor'
if ($LASTEXITCODE -ne 0) { throw '[DOCTOR_BLOCKED] Shared preflight failed.' }
