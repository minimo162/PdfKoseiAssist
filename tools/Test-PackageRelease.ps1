#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$package = Join-Path $repo 'tools\Package-Release.ps1'
$out = Join-Path ([System.IO.Path]::GetTempPath()) ('kosei-package-test-' + [guid]::NewGuid().ToString('N'))
$marker = 'KOSEI_SECRET_MUST_NOT_SHIP_' + [guid]::NewGuid().ToString('N')
$probeDir = Join-Path $repo 'app\_app\docs\benchmarks\.tmp'
$probe = Join-Path $probeDir 'package-secret-probe.pdf'

$share = Join-Path $out 'share 共有'

try {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $package -Version deploy-rejected -SkipVerify -SkipEvidenceGate -OutputDirectory $out -DeployTo $share
    if ($LASTEXITCODE -eq 0) { throw 'DeployTo accepted SkipEvidenceGate' }
    if ((Test-Path -LiteralPath $share) -or (Test-Path -LiteralPath $out)) {
        throw 'Rejected DeployTo created deployment or package output'
    }

    New-Item -ItemType Directory -Path $probeDir -Force | Out-Null
    [System.IO.File]::WriteAllText($probe, $marker, [System.Text.Encoding]::UTF8)
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $package -Version test -SkipVerify -SkipEvidenceGate -OutputDirectory $out
    if ($LASTEXITCODE -ne 0) { throw "Package-Release.ps1 failed: $LASTEXITCODE" }
    $zipPath = @(Get-ChildItem -LiteralPath $out -Filter '*.zip' -File)
    if ($zipPath.Count -ne 1) { throw "ZIP count must be 1, actual=$($zipPath.Count)" }
    # 配布名はアプリ名「PDF校正アシスト」に揃える（ZIP名・ルートフォルダ名とも）。
    $releaseName = 'PDF校正アシスト'
    if (-not $zipPath[0].Name.StartsWith($releaseName + '_', [System.StringComparison]::Ordinal)) { throw "ZIP name must start with ${releaseName}_: $($zipPath[0].Name)" }

    Add-Type -AssemblyName System.IO.Compression | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath[0].FullName)
    try {
        $names = @($zip.Entries | ForEach-Object { $_.FullName })
        if (@($names | Where-Object { -not $_.StartsWith($releaseName + '/', [System.StringComparison]::Ordinal) }).Count) { throw "every entry must be under the ${releaseName}/ root folder" }
        foreach ($need in @(
            '/_app/index.html',
            '/PDF校正アシスト起動.cmd',
            '/PDF校正アシスト_初回セットアップ.cmd',
            '/_app/Launch-KoseiAssist.ps1',
            '/_app/release-manifest.json',
            '/_app/Start-DropReview.ps1',
            '/_app/Setup-KoseiAssist.ps1',
            '/_app/VERSION',
            '/_app/src/DesktopUi.ps1',
            '/_app/src/SendToShortcut.ps1',
            '/_app/css/app.css',
            '/_app/js/app-ui.mjs',
            '/_app/js/report-exporter.mjs',
            '/_app/js/doc-loaders.mjs',
            '/_app/js/local-checks.mjs',
            '/_app/js/serial-planner.mjs',
            '/_app/js/engine-controller.mjs',
            '/_app/js/finding-quality.mjs',
            '/_app/js/heading-index.mjs',
            '/_app/src/ReviewJob.ps1',
            '/_app/pdfjs/build/pdf.worker.compat.mjs'
        )) {
            if (-not @($names | Where-Object { $_.EndsWith($need, [System.StringComparison]::Ordinal) }).Count) {
                throw "required entry missing: $need"
            }
        }
        if (@($names | Where-Object { $_ -match '/docs/benchmarks/' -or $_ -match '/tools/' -or $_ -match '\.(pdf|vbs)$' }).Count) {
            throw 'sensitive or development entry was packaged'
        }
        foreach ($entry in $zip.Entries) {
            $reader = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8, $true)
            try { if ($reader.ReadToEnd().Contains($marker)) { throw "secret marker leaked: $($entry.FullName)" } }
            finally { $reader.Dispose() }
        }
        # release-manifest.json は _app の配布ファイルをすべて、正しいハッシュで載せている（共有フォルダ配布の照合に使う）。
        . (Join-Path $repo 'app\_app\Launch-KoseiAssist.ps1')
        $manifestEntry = @($zip.Entries | Where-Object { $_.FullName.EndsWith('/_app/release-manifest.json', [System.StringComparison]::Ordinal) })[0]
        $reader = New-Object System.IO.StreamReader($manifestEntry.Open(), [System.Text.Encoding]::UTF8, $true)
        try { $manifest = ConvertFrom-KoseiReleaseManifest $reader.ReadToEnd() } finally { $reader.Dispose() }
        $appPrefix = $manifestEntry.FullName.Substring(0, $manifestEntry.FullName.Length - 'release-manifest.json'.Length)
        $appEntries = @($zip.Entries | Where-Object { $_.FullName.StartsWith($appPrefix, [System.StringComparison]::Ordinal) -and $_.FullName -ne $manifestEntry.FullName })
        if (@($manifest.files).Count -ne $appEntries.Count) { throw "manifest file count mismatch: $(@($manifest.files).Count) / $($appEntries.Count)" }
        $bridgeFiles=@($manifest.files | Where-Object { $_.path -match '^copilot-bridge/[^/]+\.(ps1|cs|js)$' })
        if ($bridgeFiles.Count -ne 17) { throw 'bridge file count' }
        $reader=[IO.StreamReader]::new($zip.GetEntry($appPrefix+'copilot-bridge/COPILOT_BRIDGE.SOURCE.txt').Open())
        try { $provenance=$reader.ReadToEnd() } finally { $reader.Dispose() }
        if (!$provenance.Contains('v0.3.5') -or !$provenance.Contains('0d00bc05c4b8285b89851d287e81909024b21267')) { throw 'bridge source revision' }
        $patched=@{}
        foreach ($line in ($provenance -split "`r?`n")) { if ($line -match '^(\S+) upstream ([0-9A-F]{64})$') { $patched[$Matches[1]]=$Matches[2] } }
        if ((@($patched.Keys) -join ',') -cne 'BridgeDom.js') { throw "unexpected bridge local patch: $(@($patched.Keys) -join ',')" }
        $upstream=Join-Path (Split-Path -Parent $repo) 'copilot-bridge'
        $revision='0d00bc05c4b8285b89851d287e81909024b21267'
        if (Test-Path -LiteralPath (Join-Path $upstream '.git')) {
            $sources=@(git -C $upstream ls-tree --name-only "${revision}:src")
            if ($LASTEXITCODE -or $sources.Count -ne 17) { throw 'cannot read pinned bridge tree' }
            $mismatches=foreach ($name in $sources) {
                $path="copilot-bridge/$name"
                $git=[Diagnostics.ProcessStartInfo]::new('git.exe',"cat-file blob ${revision}:src/$name")
                $git.WorkingDirectory=$upstream
                $git.UseShellExecute=$false
                $git.CreateNoWindow=$true
                $git.RedirectStandardOutput=$true
                $process=[Diagnostics.Process]::Start($git)
                try {
                    $expected=(Get-FileHash -Algorithm SHA256 -InputStream $process.StandardOutput.BaseStream).Hash
                    $process.WaitForExit()
                    if ($process.ExitCode) { throw "cannot read pinned blob $name" }
                } finally { $process.Dispose() }
                $local=(Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $repo "app/_app/$path")).Hash
                $stream=$zip.GetEntry($appPrefix+$path).Open()
                try { $packed=(Get-FileHash -Algorithm SHA256 -InputStream $stream).Hash } finally { $stream.Dispose() }
                # 上流から手を入れたファイルは、上流のハッシュと配布物のハッシュの両方が由来に記録されていることを求める。
                $shipped=$expected
                if ($patched.ContainsKey($name)) {
                    if ($patched[$name] -ne $expected) { $name; continue }
                    $shipped=$local
                    if ($shipped -eq $expected) { $name; continue }
                }
                if ($local -ne $shipped -or $packed -ne $shipped -or !$provenance.Contains("$shipped  $name")) { $name }
            }
            if ($mismatches) { throw "pinned bridge blob mismatch ($(@($mismatches).Count)/17): $($mismatches -join ', ')" }
            Write-Host 'PASS pinned bridge blobs, local files, ZIP and provenance 17/17'
        } else {
            $hashLines=@($provenance -split "`r?`n" | Where-Object { $_ -match '^([0-9A-F]{64})  (.+)$' })
            if ($hashLines.Count -ne 17) { throw "provenance hash count mismatch: $($hashLines.Count)" }
            foreach ($line in $hashLines) {
                $parts=$line -split '  ',2
                $expected=$parts[0]
                $name=$parts[1].Trim()
                $path="copilot-bridge/$name"
                $local=(Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $repo "app/_app/$path")).Hash
                $stream=$zip.GetEntry($appPrefix+$path).Open()
                try { $packed=(Get-FileHash -Algorithm SHA256 -InputStream $stream).Hash } finally { $stream.Dispose() }
                if ($local -ne $expected -or $packed -ne $expected) { throw "provenance bridge hash mismatch: $name" }
            }
            Write-Host 'PASS provenance bridge hashes, local files and ZIP 17/17'
        }
        foreach ($file in $bridgeFiles) {
            if (!$provenance.Contains($file.sha256.ToUpperInvariant()+'  '+[IO.Path]::GetFileName($file.path))) { throw "bridge source mismatch: $($file.path)" }
        }
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            foreach ($file in @($manifest.files)) {
                $entry = $zip.GetEntry($appPrefix + [string]$file.path)
                if (-not $entry) { throw "manifest lists a missing file: $($file.path)" }
                $stream = $entry.Open()
                try { $hash = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() } finally { $stream.Dispose() }
                if ($hash -ne [string]$file.sha256) { throw "manifest hash mismatch: $($file.path)" }
            }
        } finally { $sha.Dispose() }
        if ([string]$manifest.version -ne [IO.File]::ReadAllText((Join-Path $repo 'app\_app\VERSION')).Trim()) { throw 'manifest version mismatch' }
    } finally { $zip.Dispose() }

    # -DeployTo: 共有フォルダーへ直接配置する。管理者の config\settings.json はそのまま残す。
    New-Item -ItemType Directory -Path (Join-Path $share '_app\config') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $share '_app\config\settings.json'), '{"admin":true}')
    # Exercise the actual copy operation on an extracted test ZIP, without touching local evidence.
    . (Join-Path $PSScriptRoot 'Copy-KoseiReleaseFiles.ps1')
    $expanded = Join-Path $out 'expanded'
    [IO.Compression.ZipFile]::ExtractToDirectory($zipPath[0].FullName, $expanded)
    $copied = Copy-KoseiReleaseFiles -StageApp (Join-Path $expanded $releaseName) -DeployTo $share
    if ($copied -ne $names.Count) { throw 'Unexpected number of deployed files' }
    if ([IO.File]::ReadAllText((Join-Path $share '_app\config\settings.json')) -ne '{"admin":true}') { throw 'DeployTo overwrote the admin settings' }
    foreach ($need in @('PDF校正アシスト_初回セットアップ.cmd', '_app\Launch-KoseiAssist.ps1', '_app\index.html', '_app\js\engine-controller.mjs', '_app\css\app.css')) {
        if (-not (Test-Path -LiteralPath (Join-Path $share $need) -PathType Leaf)) { throw "DeployTo missing: $need" }
    }
    $null = Read-KoseiReleaseManifest -Source (Join-Path $share '_app')
    $vbsProbe=Join-Path $repo 'app/_app/pdfjs/release-rejection-probe.vbs'
    if(Test-Path -LiteralPath $vbsProbe){throw 'VBS probe path already exists'}
    try {
        [IO.File]::WriteAllText($vbsProbe,'test fixture')
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $package -Version reject-vbs -SkipVerify -SkipEvidenceGate -OutputDirectory $out
        if($LASTEXITCODE -eq 0){throw 'VBS contamination was not rejected'}
    }finally{[IO.File]::Delete($vbsProbe)}
    Write-Host 'Test-PackageRelease: PASS' -ForegroundColor Green
} finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force }
    if (Test-Path -LiteralPath $out) {
        $resolvedOut=[IO.Path]::GetFullPath($out)
        if($resolvedOut.StartsWith([IO.Path]::GetTempPath(),[StringComparison]::OrdinalIgnoreCase) -and [IO.Path]::GetFileName($resolvedOut) -match '^kosei-package-test-[0-9a-f]{32}$'){Remove-Item -LiteralPath $resolvedOut -Recurse -Force}
    }
}
