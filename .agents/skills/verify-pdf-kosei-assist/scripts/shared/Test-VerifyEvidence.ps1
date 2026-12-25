#Requires -Version 5.1
<#
    検証の証跡（manifest.json と、それが指すファイル）を配布物そのものと突き合わせる。
    manifest の自己申告だけでは合格にしない。ZIP・レポート・画面・応答・ログを読み直して確かめる。
    0 = 合格 / 60 = 不合格（理由を [EVIDENCE_INVALID] の行ですべて示す）。
#>
[CmdletBinding()]
param(
    [string]$ManifestPath = '',
    [Parameter(Mandatory=$true)][string]$RepoRoot,
    [Parameter(Mandatory=$true)][ValidateSet('fast','live')][string]$RequiredTier,
    [Parameter(Mandatory=$true)][string[]]$RequiredFeatureIds,
    [string[]]$ScanPaths = @()
)
$ErrorActionPreference = 'Stop'
$problems = [Collections.Generic.List[string]]::new()
function Assert-That([bool]$Condition,[string]$Message) { if (!$Condition) { $problems.Add($Message) } }
function Read-Json([string]$Path) { return ([IO.File]::ReadAllText($Path) | ConvertFrom-Json) }
function ConvertTo-Utc($Value) {
    if ($Value -is [datetime]) { return $Value.ToUniversalTime() }
    return [datetime]::Parse([string]$Value,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
}
function Get-LeakReason([string]$Path) {
    $text = [IO.File]::ReadAllText($Path)
    if ($text -match '(?i)[a-z]:(?:\\\\|[\\/])users(?:\\\\|[\\/])(?!%|<)[^\\/"''\s]+') { return 'a user profile path' }
    if ($text -match '(?i)\b[\w-]+\.(?:sharepoint|onmicrosoft)\.com\b') { return 'a tenant host name' }
    if ($text -match '(?i)\b[\w.%+-]+@(?!example\.(?:com|org|net)\b)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b') { return 'an email address' }
    if ($text -match '(?i)\beyJ[\w-]{10,}\.[\w-]{10,}\.|\bBearer\s+[\w.-]{20,}') { return 'a credential' }
    return ''
}

try {
    $repo = (Resolve-Path -LiteralPath $RepoRoot).Path.TrimEnd('\')
    $evidenceRoot = Join-Path $repo '.verify-evidence'
    if (!$ManifestPath) {
        $pointer = [string](Read-Json (Join-Path $evidenceRoot 'latest.json')).$RequiredTier
        if (!$pointer) { throw "latest.json has no $RequiredTier run." }
        $ManifestPath = Join-Path $evidenceRoot $pointer
    }
    $manifestFile = [IO.Path]::GetFullPath($ManifestPath)
    if (!$manifestFile.StartsWith($evidenceRoot + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'The manifest is outside .verify-evidence.' }
    $directory = Split-Path -Parent $manifestFile
    $manifest = Read-Json $manifestFile

    # 何を検証した記録か
    $version = [IO.File]::ReadAllText((Join-Path $repo 'app\_app\VERSION')).Trim()
    Assert-That ([int]$manifest.schema_version -eq 1) 'schema_version must be 1.'
    Assert-That ($manifest.app -ceq 'pdf-kosei-assist') 'The manifest describes another app.'
    Assert-That ($manifest.tier -ceq $RequiredTier) "The manifest tier is not $RequiredTier."
    Assert-That ($manifest.version -ceq $version) "The verified version ($($manifest.version)) is not the source version ($version)."
    $started = ConvertTo-Utc $manifest.started_at_utc
    $finished = ConvertTo-Utc $manifest.finished_at_utc
    Assert-That ($started -le $finished -and $finished -le [DateTime]::UtcNow.AddMinutes(1)) 'The run times are inconsistent.'
    $newest = Get-ChildItem -LiteralPath (Join-Path $repo 'app') -Recurse -File -Force | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
    Assert-That ($newest.LastWriteTimeUtc -le $started) 'app\ was changed after the verification started.'
    if (Test-Path -LiteralPath (Join-Path $repo '.git')) {
        $head = [string](& git -C $repo rev-parse HEAD)
        Assert-That ($manifest.git_head -ceq $head) 'The evidence belongs to another commit.'
    }
    Assert-That ([int]$manifest.overall_exit_code -eq 0) 'The run did not finish successfully.'
    Assert-That ($manifest.doctor.status -ceq 'ok') 'The preflight did not pass.'
    Assert-That ($manifest.orphan_check.clean -eq $true -and !@($manifest.orphan_check.killed_leaked_pids).Count) 'The run left processes behind.'

    # 配布 ZIP そのもの
    $artifact = [IO.Path]::GetFullPath((Join-Path $repo ([string]$manifest.entrypoint.from_distribution_artifact)))
    Assert-That ($artifact.StartsWith($repo + '\',[StringComparison]::OrdinalIgnoreCase) -and [IO.File]::Exists($artifact)) 'The verified ZIP is missing.'
    if ([IO.File]::Exists($artifact)) {
        Assert-That ((Get-FileHash -LiteralPath $artifact).Hash -eq [string]$manifest.entrypoint.artifact_sha256) 'The ZIP differs from the one that was verified.'
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($artifact)
        try {
            $entry = @($zip.Entries | Where-Object { $_.FullName -match '^[^/]+/_app/release-manifest\.json$' })
            Assert-That ($entry.Count -eq 1) 'The ZIP has no release-manifest.json.'
            if ($entry.Count -eq 1) {
                $reader = [IO.StreamReader]::new($entry[0].Open(),[Text.Encoding]::UTF8)
                try { $release = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                Assert-That ($release.version -ceq $version) 'The ZIP contains another version.'
            }
        } finally { $zip.Dispose() }
    }
    Assert-That ([string]$manifest.entrypoint.path -match '/_app/Launch-KoseiAssist\.ps1$' -and [int]$manifest.entrypoint.motw_zone_id -eq 3) 'The run did not use the distributed entry point with the downloaded-file mark.'

    # 機能ごとの証拠
    $features = @($manifest.features_verified)
    $ids = @($features | ForEach-Object { [string]$_.id })
    Assert-That ($ids.Count -eq @($ids | Select-Object -Unique).Count) 'A feature is recorded twice.'
    foreach ($id in @($RequiredFeatureIds | ForEach-Object { $_ -split ',' })) { Assert-That ($ids -ccontains $id) "Feature $id was not verified." }
    $logPath = Join-Path $directory 'drive.log'
    $log = if ([IO.File]::Exists($logPath)) { [IO.File]::ReadAllText($logPath) } else { '' }
    Assert-That ($log -notmatch '\[DRIVE_ASSERT_FAILED\]|\[WATCHDOG_|(?m)^ORPHAN ') 'drive.log records a failure.'
    foreach ($feature in $features) {
        $id = [string]$feature.id
        Assert-That ($feature.status -ceq 'PASS') "Feature $id is $($feature.status)."
        Assert-That ([int]$feature.assertions_passed -gt 0 -and [double]$feature.duration_ms -gt 0) "Feature $id records no work."
        $files = @($feature.evidence_files | ForEach-Object { [string]$_ })
        foreach ($kind in '^drive\.log$','-ui\.png$','-responses\.json$','(?<!-responses)\.json$') { Assert-That ([bool]@($files -match $kind).Count) "Feature $id lacks evidence matching $kind." }
        foreach ($name in $files) {
            $path = Join-Path $directory $name
            if ($name -match '[\\/:]' -or ![IO.File]::Exists($path) -or !(Get-Item -LiteralPath $path).Length) { $problems.Add("Evidence file $name is missing or empty."); continue }
            if ($name -like '*.png') {
                $head = [byte[]]::new(8)
                $stream = [IO.File]::OpenRead($path)
                try { $null = $stream.Read($head,0,8) } finally { $stream.Dispose() }
                Assert-That (([BitConverter]::ToString($head)) -eq '89-50-4E-47-0D-0A-1A-0A') "$name is not a PNG."
            } elseif ($name -like '*-responses.json') {
                $answers = @(Read-Json $path | ForEach-Object { $_ })
                Assert-That ($answers.Count -gt 0 -and !@($answers | Where-Object { [string]$_.sha256 -notmatch '^[0-9a-fA-F]{64}$' -or ![string]$_.packet_id }).Count) "$name has no usable Copilot response."
            } elseif ($name -like '*.json') {
                $report = Read-Json $path
                Assert-That ([string]$report.file_name -and [int]$report.total_pages -ge 1 -and $report.findings -is [array]) "$name is not a review report."
            }
        }
        $outputs = @($feature.output_sha256.PSObject.Properties)
        Assert-That ($outputs.Count -gt 0) "Feature $id has no report hash."
        foreach ($output in $outputs) {
            $path = Join-Path $directory $output.Name
            $same = $output.Name -notmatch '[\\/:]' -and [IO.File]::Exists($path) -and (Get-FileHash -LiteralPath $path).Hash -eq [string]$output.Value
            Assert-That $same "$($output.Name) does not match its recorded hash."
            $label = [IO.Path]::GetFileNameWithoutExtension($output.Name)
            Assert-That ($log -match ('(?m)^REPORT ' + [regex]::Escape($label) + ' sha256=' + [regex]::Escape([string]$output.Value) + '\b')) "drive.log does not record $($output.Name)."
        }
    }

    # 確かめていない範囲を明示していること、個人情報が残っていないこと
    $boundaries = [IO.File]::ReadAllText((Join-Path $repo '.agents\skills\verify-pdf-kosei-assist\boundaries\UNVERIFIED_BOUNDARIES.md'))
    $known = @([regex]::Matches($boundaries,'UB-[A-Z]\d+') | ForEach-Object Value | Select-Object -Unique)
    foreach ($id in $known) { Assert-That (@($manifest.unverified_boundaries_ack) -ccontains $id) "Boundary $id is not acknowledged." }
    $scan = @(Get-ChildItem -LiteralPath $directory -File) + @(foreach ($path in $ScanPaths) { Get-ChildItem -LiteralPath $path -Recurse -File })
    foreach ($file in $scan | Where-Object Extension -In '.json','.log','.jsonl','.txt','.py','.md') {
        $leak = Get-LeakReason $file.FullName
        if ($leak) { $problems.Add("$($file.Name) contains $leak.") }
    }
} catch { $problems.Add($_.Exception.Message) }

if ($problems.Count) {
    foreach ($problem in $problems) { Write-Output ('[EVIDENCE_INVALID] ' + ($problem -replace '(?i)[a-z]:[\\/]users[\\/][^\\/\s]+','%USERPROFILE%')) }
    exit 60
}
Write-Output "EVIDENCE ok tier=$RequiredTier features=$($RequiredFeatureIds -join ',') version=$version"
exit 0
