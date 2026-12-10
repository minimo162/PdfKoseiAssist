param($Run)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$extract = Join-Path $Run.temp 'unzip'
$Run.distribution = Join-Path $Run.temp '配布 テスト (1)'
[IO.Compression.ZipFile]::ExtractToDirectory($Run.artifact,$extract)
$roots = @(Get-ChildItem -LiteralPath $extract -Force)
if ($roots.Count -ne 1 -or !$roots[0].PSIsContainer) { throw 'Unexpected distribution ZIP layout.' }
[IO.Directory]::Move($roots[0].FullName,$Run.distribution)
$Run.launcher = Join-Path $Run.distribution '_app\Launch-KoseiAssist.ps1'
if (![IO.File]::Exists($Run.launcher) -or ![IO.File]::Exists((Join-Path $Run.distribution 'PDF校正アシスト起動.cmd'))) {
    throw 'Distribution launcher is missing.'
}
$release = Get-Content -LiteralPath (Join-Path $Run.distribution '_app\release-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Run.version = [string]$release.version
foreach ($file in Get-ChildItem -LiteralPath $Run.distribution -Recurse -File -Force) {
    Set-Content -LiteralPath $file.FullName -Stream Zone.Identifier -Encoding Ascii -Value '[ZoneTransfer]','ZoneId=3'
    if ((Get-Content -LiteralPath $file.FullName -Stream Zone.Identifier) -notcontains 'ZoneId=3') {
        throw 'Could not mark a distribution file with ZoneId=3.'
    }
}
