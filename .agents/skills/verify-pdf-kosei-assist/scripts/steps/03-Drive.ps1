param($Run)
$context = Join-Path $Run.temp 'context.json'
[IO.File]::WriteAllText($context,($Run | ConvertTo-Json -Depth 12),[Text.UTF8Encoding]::new($false))
$watchdog = Join-Path $Run.shared 'Invoke-WatchdogProcess.ps1'
& $watchdog -FilePath "$PSHOME\powershell.exe" -ArgumentList @(
    '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
    (Join-Path $PSScriptRoot '..\Drive-Distribution.ps1'),'-Context',$context
) -WorkingDirectory $Run.temp -LogDirectory $Run.logs -StepName '03-Drive' -RunToken $Run.token `
    -StepTimeoutSec $Run.contract.stepTimeoutSec.($Run.tier) -StallTimeoutSec $Run.contract.stallTimeoutSec.($Run.tier)
exit $LASTEXITCODE
