param($Run)
# Watchdog owns the process tree. Check the run token for anything outside it.
$processes = @(Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -ne $PID -and $_.CommandLine -and
    $_.CommandLine.IndexOf($Run.temp,[StringComparison]::OrdinalIgnoreCase) -ge 0
})
foreach ($process in $processes) {
    $current = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $process.ProcessId)
    if ($current -and $current.CreationDate -eq $process.CreationDate) {
        Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
$transcript = Join-Path $Run.dir 'drive.log'
function Protect-DriveLog([string]$content) {
    foreach ($key in 'TEMP','LOCALAPPDATA','USERPROFILE') {
        $value = [Environment]::GetEnvironmentVariable($key)
        foreach ($form in $value,$value.Replace('\','/'),$value.Replace('\','\\')) {
            $content = $content -replace [regex]::Escape($form),"%$key%"
        }
    }
    $content = $content -replace '(?i)[a-z]:[\\/]+users[\\/]+[^\\/"''\s]+','%USERPROFILE%'
    $content = $content -replace '(?i)\b[\w.-]+\.(sharepoint|onmicrosoft)\.com\b','<home-tenant>' `
        -replace '(?i)\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b','<email>' `
        -replace '(?i)\b(?:https?|wss?)://[^\s"''<>]+','<url>'
    return $content
}
foreach ($process in $processes) {
    $line = Protect-DriveLog ("ORPHAN PID={0} Name={1} CmdLine={2}" -f $process.ProcessId,$process.Name,$process.CommandLine)
    [IO.File]::AppendAllText($transcript,$line + [Environment]::NewLine,[Text.UTF8Encoding]::new($false))
}
foreach ($name in '03-Drive.out.log','03-Drive.err.log','step-timeline.jsonl') {
    $source = Join-Path $Run.logs $name
    if (![IO.File]::Exists($source)) { continue }
    $content = [IO.File]::ReadAllText($source); if (!$content) { continue }
    $content = Protect-DriveLog $content
    [IO.File]::AppendAllText($transcript,$content + [Environment]::NewLine,[Text.UTF8Encoding]::new($false))
}
$expected = [IO.Path]::GetFullPath((Join-Path $env:TEMP $Run.token))
if ($Run.token -notmatch '^verify-run-[a-f0-9]{32}$' -or $expected -ne [IO.Path]::GetFullPath($Run.temp)) {
    throw 'Unexpected run directory.'
}
for ($attempt = 0; [IO.Directory]::Exists($expected); $attempt++) {
    try { Remove-Item -LiteralPath $expected -Recurse -Force -ErrorAction Stop }
    catch {
        if ($attempt -ge 4) { throw }
        Start-Sleep -Milliseconds 500
    }
}
if ($processes.Count) { exit 50 }
exit 0
