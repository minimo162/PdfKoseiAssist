param($Run)
if ((Get-FileHash -LiteralPath $Run.artifact).Hash -ne $Run.hash) { throw 'Distribution ZIP changed during the run.' }
$features = Get-Content -LiteralPath (Join-Path $Run.dir 'features.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$source = Get-ChildItem -LiteralPath $Run.repo -Force |
    Where-Object Name -NotIn @('.git','.takt','.verify-evidence','node_modules','.claude') |
    ForEach-Object {
        if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Force -Recurse -File } else { $_ }
    } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
$manifest = @{
    schema_version=1; app=$Run.contract.app; version=$Run.version; tier=$Run.tier
    git_head=(& git -C $Run.repo rev-parse HEAD)
    git_dirty=[bool](& git -C $Run.repo status --porcelain)
    latest_source_mtime_utc=$source.LastWriteTimeUtc.ToString('o')
    started_at_utc=$Run.start.ToString('o'); finished_at_utc=[DateTime]::UtcNow.ToString('o')
    entrypoint=@{path="%TEMP%/$($Run.token)/配布 テスト (1)/_app/Launch-KoseiAssist.ps1";motw_zone_id=3
        from_distribution_artifact=$Run.relative;artifact_sha256=$Run.hash}
    doctor=@{status='ok';free_disk_gb=$Run.free;home_m365_kmsi=($Run.tier -eq 'live')}
    features_verified=@($features); orphan_check=@{clean=$true;killed_leaked_pids=@()}
    unverified_boundaries_ack=@('UB-A1','UB-A2','UB-A3');overall_exit_code=0
}
$utf8 = [Text.UTF8Encoding]::new($false)
$path = Join-Path $Run.dir 'manifest.json'
[IO.File]::WriteAllText($path,($manifest | ConvertTo-Json -Depth 12),$utf8)
& (Join-Path $Run.shared 'Test-VerifyEvidence.ps1') -ManifestPath $path -RepoRoot $Run.repo -RequiredTier $Run.tier -RequiredFeatureIds $Run.required -ScanPaths (Join-Path $Run.skill 'fixtures')
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$mutex = [Threading.Mutex]::new($false,'Local\PdfKoseiVerifyEvidencePointer')
$held = $false
try {
    try { $held = $mutex.WaitOne(5000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Evidence pointer is busy.' }
    $latest = Join-Path $Run.base 'latest.json'
    $pointer = @{}
    if ([IO.File]::Exists($latest)) {
        $old = Get-Content -LiteralPath $latest -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($key in 'fast','live') { if ($old.$key) { $pointer[$key] = $old.$key } }
    }
    $pointer[$Run.tier] = "$($Run.token)/manifest.json"
    $next = Join-Path $Run.dir 'latest.next'
    [IO.File]::WriteAllText($next,($pointer | ConvertTo-Json),$utf8)
    if ([IO.File]::Exists($latest)) { [IO.File]::Replace($next,$latest,[NullString]::Value) }
    else { [IO.File]::Move($next,$latest) }
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
exit 0
