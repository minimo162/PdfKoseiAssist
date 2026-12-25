#Requires -Version 5.1
# 検証の関門（証跡の照合・見張り・事前確認）が、正しい証跡だけを通し、作り替えた証跡を必ず止めること。Edge は起動しない。
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$shared = Join-Path $repo '.agents\skills\verify-pdf-kosei-assist\scripts\shared'
$utf8 = [Text.UTF8Encoding]::new($false)
$temp = Join-Path ([IO.Path]::GetTempPath()) ('kosei-gate-' + [guid]::NewGuid().ToString('N'))
function Assert-Kosei([bool]$Condition,[string]$Message) { if (!$Condition) { throw $Message } }
function Write-Text([string]$Path,[string]$Text) { $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $Path)); [IO.File]::WriteAllText($Path,$Text,$utf8) }
function Invoke-Script([string]$Name,[hashtable]$Parameters) {
    $global:LASTEXITCODE = 0
    $output = @(& (Join-Path $shared $Name) @Parameters) -join "`n"
    return [pscustomobject]@{ code=$LASTEXITCODE; output=$output }
}
# 合成リポジトリ1つ分の、正しい証跡を作る。
function New-Fixture([string]$Root) {
    Write-Text (Join-Path $Root 'app\_app\VERSION') "96.0`n"
    Write-Text (Join-Path $Root '.agents\skills\verify-pdf-kosei-assist\boundaries\UNVERIFIED_BOUNDARIES.md') "UB-A1`nUB-A2`n"
    $stage = Join-Path $Root 'stage'
    Write-Text (Join-Path $stage 'kosei\_app\release-manifest.json') '{"version":"96.0"}'
    $zip = Join-Path $Root 'dist\kosei.zip'
    $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $zip))
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::Open($zip,'Create')
    try { $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,(Join-Path $stage 'kosei\_app\release-manifest.json'),'kosei/_app/release-manifest.json') } finally { $archive.Dispose() }
    $old = [DateTime]::UtcNow.AddMinutes(-30)
    Get-ChildItem -LiteralPath (Join-Path $Root 'app') -Recurse -File | ForEach-Object { $_.LastWriteTimeUtc = $old }
    $run = Join-Path $Root '.verify-evidence\run'
    $null = [IO.Directory]::CreateDirectory($run)
    [IO.File]::WriteAllBytes((Join-Path $run 'paired-ui.png'),[byte[]](0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A,0,0))
    Write-Text (Join-Path $run 'paired.html') '<html>report</html>'
    Write-Text (Join-Path $run 'paired.json') '{"file_name":"a_en.pdf","total_pages":1,"findings":[]}'
    Write-Text (Join-Path $run 'paired-responses.json') ('[{"packet_id":"KOSEI_P001","findings_count":0,"sha256":"' + ('a' * 64) + '"}]')
    $hash = (Get-FileHash -LiteralPath (Join-Path $run 'paired.html')).Hash
    Write-Text (Join-Path $run 'drive.log') "REPORT paired sha256=$hash bytes=19`n"
    $manifest = [ordered]@{
        schema_version=1; app='pdf-kosei-assist'; version='96.0'; tier='fast'; git_head=''
        started_at_utc=[DateTime]::UtcNow.AddMinutes(-5).ToString('o'); finished_at_utc=[DateTime]::UtcNow.AddMinutes(-1).ToString('o')
        entrypoint=@{ path='%TEMP%/run/kosei/_app/Launch-KoseiAssist.ps1'; motw_zone_id=3; from_distribution_artifact='dist/kosei.zip'; artifact_sha256=(Get-FileHash -LiteralPath $zip).Hash }
        doctor=@{ status='ok' }; orphan_check=@{ clean=$true; killed_leaked_pids=@() }; unverified_boundaries_ack=@('UB-A1','UB-A2'); overall_exit_code=0
        features_verified=@(@{ id='F-02'; name='paired'; status='PASS'; duration_ms=1200; assertions_passed=8; evidence_files=@('drive.log','paired-ui.png','paired.json','paired-responses.json'); output_sha256=@{ 'paired.html'=$hash } })
    }
    Write-Text (Join-Path $run 'manifest.json') ($manifest | ConvertTo-Json -Depth 12)
    Write-Text (Join-Path $Root '.verify-evidence\latest.json') '{"fast":"run/manifest.json"}'
    return $run
}
function Edit-Manifest([string]$Run,[scriptblock]$Change) {
    $path = Join-Path $Run 'manifest.json'
    $manifest = [IO.File]::ReadAllText($path) | ConvertFrom-Json
    . $Change
    Write-Text $path ($manifest | ConvertTo-Json -Depth 12)
}
try {
    $root = Join-Path $temp 'good'
    $null = New-Fixture $root
    $gate = @{ RepoRoot=$root; RequiredTier='fast'; RequiredFeatureIds=@('F-02') }
    $good = Invoke-Script 'Test-VerifyEvidence.ps1' $gate
    Assert-Kosei ($good.code -eq 0) ('正しい証跡を止めています: ' + $good.output)

    $cases = [ordered]@{
        '必要な機能が無い' = { param($r) $gate.RequiredFeatureIds = @('F-01','F-02') }
        '段階が違う' = { param($r) Edit-Manifest $r { $manifest.tier = 'live' } }
        '別の版' = { param($r) Edit-Manifest $r { $manifest.version = '95.6' } }
        '途中で失敗' = { param($r) Edit-Manifest $r { $manifest.overall_exit_code = 30 } }
        '機能が不合格' = { param($r) Edit-Manifest $r { $manifest.features_verified[0].status = 'FAIL' } }
        '何も確かめていない' = { param($r) Edit-Manifest $r { $manifest.features_verified[0].assertions_passed = 0 } }
        '応答の証拠が無い' = { param($r) Edit-Manifest $r { $manifest.features_verified[0].evidence_files = @('drive.log','paired-ui.png','paired.json') } }
        '残ったプロセス' = { param($r) Edit-Manifest $r { $manifest.orphan_check.clean = $false } }
        '未確認の範囲を示していない' = { param($r) Edit-Manifest $r { $manifest.unverified_boundaries_ack = @('UB-A1') } }
        '入口が違う' = { param($r) Edit-Manifest $r { $manifest.entrypoint.motw_zone_id = 0 } }
        'ZIP の差し替え' = { param($r) [IO.File]::AppendAllText((Join-Path $gate.RepoRoot 'dist\kosei.zip'),'x') }
        'レポートの書き換え' = { param($r) Write-Text (Join-Path $r 'paired.html') '<html>changed</html>' }
        '画面の画像が偽物' = { param($r) Write-Text (Join-Path $r 'paired-ui.png') 'not a png' }
        '応答が空' = { param($r) Write-Text (Join-Path $r 'paired-responses.json') '[]' }
        '応答の要約値が不正' = { param($r) Write-Text (Join-Path $r 'paired-responses.json') '[{"packet_id":"KOSEI_P001","sha256":"abc"}]' }
        'レポートの中身が違う' = { param($r) Write-Text (Join-Path $r 'paired.json') '{"file_name":"","total_pages":0}' }
        '失敗の記録' = { param($r) [IO.File]::AppendAllText((Join-Path $r 'drive.log'),"[DRIVE_ASSERT_FAILED] x`n") }
        '検証後にソースを変更' = { param($r) (Get-Item -LiteralPath (Join-Path $gate.RepoRoot 'app\_app\VERSION')).LastWriteTimeUtc = [DateTime]::UtcNow }
        '利用者名の混入' = { param($r) [IO.File]::AppendAllText((Join-Path $r 'drive.log'),('C:\Us' + "ers\someone\file.txt`n")) }
        '証跡の外のファイル' = { param($r) $gate.ManifestPath = Join-Path $gate.RepoRoot 'dist\kosei.zip' }
    }
    $index = 0
    foreach ($name in $cases.Keys) {
        $index++
        $root = Join-Path $temp ('bad' + $index)
        $run = New-Fixture $root
        $gate = @{ RepoRoot=$root; RequiredTier='fast'; RequiredFeatureIds=@('F-02') }
        . $cases[$name] $run
        $result = Invoke-Script 'Test-VerifyEvidence.ps1' $gate
        Assert-Kosei ($result.code -eq 60 -and $result.output -match '\[EVIDENCE_INVALID\]') ("通してはいけない証跡を通しました: $name code=" + $result.code + ' ' + $result.output)
    }

    # 見張り: 終了コードはそのまま返し、時間切れと無音は止めて 40 にする。
    $logs = Join-Path $temp 'logs'
    $child = Join-Path $temp 'child.ps1'
    Write-Text $child 'param([string]$Mode,[string]$Text) if($Mode -eq "exit"){Write-Output ("got:" + $Text); exit 7}; if($Mode -eq "quiet"){Start-Sleep 60}; while($true){Write-Output "tick"; Start-Sleep -Milliseconds 200}'
    function Watch([string]$Mode,[int]$Limit,[int]$Stall) {
        return Invoke-Script 'Invoke-WatchdogProcess.ps1' @{ FilePath="$PSHOME\powershell.exe"; ArgumentList=@('-NoProfile','-ExecutionPolicy','Bypass','-File',$child,$Mode,'a b (1)'); WorkingDirectory=$temp; LogDirectory=$logs; StepName=('step-' + $Mode); RunToken='test'; StepTimeoutSec=$Limit; StallTimeoutSec=$Stall }
    }
    $exit = Watch 'exit' 60 60
    Assert-Kosei ($exit.code -eq 7) ('子の終了コードを返していません: ' + $exit.code)
    Assert-Kosei ([IO.File]::ReadAllText((Join-Path $logs 'step-exit.out.log')).Contains('got:a b (1)')) '引数が崩れています。'
    $quiet = Watch 'quiet' 60 3
    Assert-Kosei ($quiet.code -eq 40 -and $quiet.output -match 'STALLED') ('無音を止めていません: ' + $quiet.output)
    $loop = Watch 'loop' 5 60
    Assert-Kosei ($loop.code -eq 40 -and $loop.output -match 'STEP_TIMEOUT') ('時間切れを止めていません: ' + $loop.output)
    Assert-Kosei (!@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($child) }).Count) '止めたはずのプロセスが残っています。'

    # 事前確認: プロファイルの形が無ければ止める。
    $doctor = @{ EdgeProfileDir=(Join-Path $temp 'profile'); MutexName=('Local\KoseiGate' + [guid]::NewGuid().ToString('N')); SkipLiveNetwork=$true }
    $blocked = Invoke-Script 'Test-HomeM365VerifyEnv.ps1' $doctor
    Assert-Kosei ($blocked.code -eq 10 -and $blocked.output -match 'Local State') '足りないプロファイルを通しています。'
    Write-Text (Join-Path $temp 'profile\Local State') '{}'
    $null = [IO.Directory]::CreateDirectory((Join-Path $temp 'profile\Default'))
    $ready = Invoke-Script 'Test-HomeM365VerifyEnv.ps1' $doctor
    Assert-Kosei ($ready.output -notmatch 'Edge profile') ('そろったプロファイルを止めています: ' + $ready.output)
    Write-Host ('PASS VerifyEvidenceGate (' + $cases.Count + ' mutations)')
} finally {
    # このテストが作った一時フォルダーだけを消す。
    if ($temp -match 'kosei-gate-[0-9a-f]{32}$' -and [IO.Directory]::Exists($temp)) { [IO.Directory]::Delete($temp,$true) }
}
