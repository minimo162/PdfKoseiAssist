$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
. "$root\src\Settings.ps1"
. "$root\src\CopilotClient.ps1"
$settings=Get-KoseiDefaultSettings
$dir=Join-Path ([IO.Path]::GetTempPath()) ('attachments-'+[guid]::NewGuid().ToString('N'))
try {
    $null=New-Item -ItemType Directory -Path $dir
    $files=@("$dir\PROMPT.txt","$dir\TEXT.txt")
    foreach ($f in $files) { [IO.File]::WriteAllText($f,'合成 ⟦#ABC⟧') }
    $request=New-KoseiBridgeRequest $settings '校正' $files 'KOSEI_END_1' 'session'
    if ($request.attachments.Count -ne 2 -or $request.attachments[0] -cne $files[0] -or $request.attachments[1] -cne $files[1]) { throw 'attachment order or path' }
    if ($request.completion.timeouts.Count -ne 1 -or $request.completion.timeouts.stuckSec -ne 180) { throw 'text-only timeout' }
    Write-Host 'PASS masked-text paths and order'
} finally { if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force } }
