#Requires -Version 5.1
param([Parameter(Mandatory=$true)][string]$Context)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$run = Get-Content -LiteralPath $Context -Raw -Encoding UTF8 | ConvertFrom-Json
$env:PDF_KOSEI_INSTALL_DIR = Join-Path $run.temp 'localappdata'
$env:PDF_KOSEI_DATA_DIR = Join-Path $run.temp 'data'
$env:PDF_KOSEI_EDGE_PROFILE_DIR = $run.profile
$env:PDF_KOSEI_VERIFY_MODE = $run.tier
$env:PDF_KOSEI_VERIFY_ORIGIN = $null
$mock = $null
$script:edgeStarted = $false
$seenDropTargets = [Collections.Generic.HashSet[string]]::new()
$features = [Collections.Generic.List[object]]::new()

function Quote-Argument([string]$Value) { return '"' + $Value + '"' }
function Get-FreePort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
    try { $listener.Start(); return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}
function Save-Png([string]$Target,[string]$Path) {
    $shot = Invoke-KoseiCdpMethod -WebSocketUrl $Target -Method 'Page.captureScreenshot' -Params @{format='png'} -TimeoutSeconds 4
    if (!$shot.result.data) { throw 'Browser returned no screenshot.' }
    [IO.File]::WriteAllBytes($Path,[Convert]::FromBase64String($shot.result.data))
}
function Close-RunEdge {
    $browser = $null
    try { $browser = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$cdpPort/json/version" -TimeoutSec 2 } catch {}
    if ($browser.webSocketDebuggerUrl) {
        $portArg = '(?:^|\s)--remote-debugging-port=' + $cdpPort + '(?:\s|$)'
        $profileArg = '(?:^|\s)"?--user-data-dir="?' + [regex]::Escape($run.profile) + '"?(?:\s|$)'
        $owners = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
            $_.CommandLine -match $portArg -and $_.CommandLine -match $profileArg -and $_.CommandLine -notmatch '\s--type='
        })
        if ($owners.Count -ne 1) { throw 'Cannot confirm exclusive Edge profile and port ownership.' }
        try { $null = Invoke-KoseiCdpMethod -WebSocketUrl $browser.webSocketDebuggerUrl -Method 'Browser.close' -TimeoutSeconds 5 } catch {}
    }
    # A cold, isolated profile can still have renderer and crashpad processes after 12 s.
    # Bound the wait and require the entire profile to exit without a forced stop.
    $timerClose = [Diagnostics.Stopwatch]::StartNew()
    $lastCount = -1
    do {
        $owned = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
            $_.CommandLine -and $_.CommandLine.IndexOf($run.profile,[StringComparison]::OrdinalIgnoreCase) -ge 0
        })
        if ($owned.Count -ne $lastCount) {
            $lastCount = $owned.Count
            Write-Host ("EDGE close elapsed_ms={0} remaining={1}" -f $timerClose.ElapsedMilliseconds,$lastCount)
        }
        if (!$owned.Count) { return }
        Start-Sleep -Milliseconds 250
    } while ($timerClose.Elapsed.TotalSeconds -lt 35)
    throw 'Dedicated Edge did not exit after Browser.close.'
}
function Get-PdfPayloadHash([string]$Folder,[string]$Prefix) {
    $chunks = @(Get-ChildItem -LiteralPath (Join-Path $Folder '_data\assets\pdf_chunks') -Filter ($Prefix + '_*.js') |
        Where-Object BaseName -Match '_\d{5}$' | Sort-Object Name)
    if (!$chunks.Count) { throw 'Missing source PDF chunks.' }
    $hash = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.MemoryStream]::new()
    try {
        foreach ($chunk in $chunks) {
            $text = [IO.File]::ReadAllText($chunk.FullName)
            if ($text -notmatch '\.push\("([a-zA-Z0-9+/=]+)"\)') { throw 'Malformed PDF chunk.' }
            $bytes = [Convert]::FromBase64String($Matches[1])
            $stream.Write($bytes,0,$bytes.Length)
        }
        $stream.Position = 0
        return ([BitConverter]::ToString($hash.ComputeHash($stream))).Replace('-','')
    } finally { $stream.Dispose(); $hash.Dispose() }
}
function Assert-Report([string]$Folder,[string]$Target,[string]$Reference,[string]$Label) {
    $launcher = Join-Path $Folder '指摘レポートを開く.cmd'
    $htmlFile = Join-Path $Folder '_data\指摘レポート.html'
    $jsonFile = Join-Path $Folder '_data\指摘.json'
    if (![IO.File]::Exists($launcher)) { throw 'Report opener missing.' }
    $html = [IO.File]::ReadAllText($htmlFile)
    $jsonText = [IO.File]::ReadAllText($jsonFile)
    $json = ConvertFrom-Json $jsonText
    $embedded = [regex]::Match($html,'(?s)<script type="application/json" id="report-data">(.*?)</script>')
    if (!$embedded.Success) { throw 'HTML report JSON missing.' }
    $model = ConvertFrom-Json $embedded.Groups[1].Value
    if (($model | ConvertTo-Json -Depth 60 -Compress) -cne ($json | ConvertTo-Json -Depth 60 -Compress)) {
        throw 'HTML payload differs from exported JSON.'
    }
    if ($json.file_name -cne [IO.Path]::GetFileName($Target) -or [int]$json.total_pages -ne 1 -or
        $json.findings -isnot [array] -or $json.reference_file_name -cne [IO.Path]::GetFileName($Reference)) {
        throw 'Report metadata does not describe the supplied fixture(s).'
    }
    if ((Get-PdfPayloadHash $Folder 'target') -cne (Get-FileHash -LiteralPath $Target).Hash) {
        throw 'Packaged target PDF differs from original.'
    }
    if ($Reference -and (Get-PdfPayloadHash $Folder 'ref1') -cne (Get-FileHash -LiteralPath $Reference).Hash) {
        throw 'Packaged reference PDF differs from original.'
    }
    [IO.File]::Copy($jsonFile,(Join-Path $run.dir "$Label.json"))
    [IO.File]::Copy($htmlFile,(Join-Path $run.dir "$Label.html"))
    $htmlHash = (Get-FileHash -LiteralPath $htmlFile).Hash
    $jsonHash = (Get-FileHash -LiteralPath $jsonFile).Hash
    Write-Output "REPORT $Label sha256=$htmlHash json_sha256=$jsonHash findings=$($json.findings.Count)" | Out-Host
    return $htmlHash
}
function Invoke-PackagedDrop([string]$Target,[string]$Reference,[string]$Label) {
    $launchArgs = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-STA','-File',
        (Quote-Argument (Join-Path $PSScriptRoot 'Start-PackagedDrop.ps1')),
        '-Launcher',(Quote-Argument $run.launcher),'-Target',(Quote-Argument $Target))
    if ($Reference) { $launchArgs += @('-Reference',(Quote-Argument $Reference)) }
    $responseEvidence = Join-Path $env:PDF_KOSEI_DATA_DIR 'runtime\verify-responses.json'
    if ([IO.File]::Exists($responseEvidence)) { [IO.File]::Delete($responseEvidence) }
    $job = Start-Process "$PSHOME\powershell.exe" -WindowStyle Hidden -PassThru -ArgumentList $launchArgs
    $script:edgeStarted = $true
    $healthObserved = $false
    $appObserved = $false
    $screenshot = Join-Path $run.dir "$Label-ui.png"
    $url = "http://127.0.0.1:$serverPort/"
    $runtimeLog = Join-Path $env:PDF_KOSEI_DATA_DIR 'logs\pdf-kosei.log'
    $lastLog = [datetime]::MinValue
    try {
        while (!$job.HasExited) {
            if (!$healthObserved) {
                try {
                    $health = Invoke-RestMethod -UseBasicParsing -Uri ($url + '__health') -TimeoutSec 1
                    $healthObserved = $health.ok -and $health.app -eq 'pdf-kosei-assist' -and $health.version -eq $run.version
                    if ($healthObserved) { Write-Output "HTTP $Label health app=pdf-kosei-assist version=$($health.version)" | Out-Host }
                } catch {}
            }
            if ($healthObserved -and !$appObserved) {
                try {
                    $tab = Get-KoseiCdpTargets -Port $cdpPort | Where-Object { $_.id -and !$seenDropTargets.Contains($_.id) -and $_.url.StartsWith($url + '?drop=') } | Select-Object -First 1
                    if ($tab -and (Invoke-KoseiCdpEval -WebSocketUrl $tab.webSocketDebuggerUrl -Expression 'window.__koseiAutomation?.status().total_pages === 1' -TimeoutSeconds 3)) {
                        Save-Png $tab.webSocketDebuggerUrl $screenshot
                        [void]$seenDropTargets.Add($tab.id)
                        $appObserved = $true
                        Write-Output "UI $Label Drop page initialized" | Out-Host
                    }
                } catch {}
            }
            if ([IO.File]::Exists($runtimeLog)) {
                $write = [IO.File]::GetLastWriteTimeUtc($runtimeLog)
                if ($write -gt $lastLog) {
                    $lastLog = $write
                    Write-Output "APP $Label log advanced" | Out-Host
                }
            }
            Start-Sleep -Milliseconds 300
        }
        if ($job.ExitCode -ne 0) {
            if ($run.tier -eq 'fast' -and [IO.File]::Exists($runtimeLog)) {
                Get-Content -LiteralPath $runtimeLog -Tail 25 -Encoding UTF8 | Out-Host
            }
            throw "Packaged Drop exited $($job.ExitCode) ($Label)."
        }
        if (!$healthObserved -or !$appObserved) { throw "Did not observe the HTTP/UI transition ($Label)." }
        $installed = @(Get-ChildItem -LiteralPath $env:PDF_KOSEI_INSTALL_DIR -Recurse -Filter 'release-manifest.json' -File)
        if (!$installed.Count) { throw 'The distribution did not create an installed version.' }
        $records = Get-Content -LiteralPath $responseEvidence -Raw -Encoding UTF8 | ConvertFrom-Json
        $responses = @($records | Where-Object { $null -ne $_ })
        if (!$responses.Count) { throw 'Copilot response evidence is empty.' }
        if ($run.tier -eq 'live' -and $responses.Count -ne 1) { throw 'Live must capture exactly one Copilot response.' }
        [IO.File]::Copy($responseEvidence,(Join-Path $run.dir "$Label-responses.json"))
    } finally { $job.Dispose() }
}
try {
    $fixture = Join-Path $run.temp 'fixtures'
    [void][IO.Directory]::CreateDirectory($fixture)
    $python = (Get-Command python.exe -ErrorAction Stop).Source
    & $python (Join-Path $run.skill 'fixtures\make_pdfs.py') $fixture
    if ($LASTEXITCODE) { throw 'Synthetic PDF generation failed.' }
    $target = Join-Path $fixture '架空 & 100% (1)_en.pdf'
    $reference = Join-Path $fixture '架空資料_ja.pdf'
    $serverPort = Get-FreePort
    do { $cdpPort = Get-FreePort } while ($serverPort -eq $cdpPort)
    $endpoint = 'https://copilot.cloud.microsoft/'
    if ($run.tier -eq 'fast') {
        $portFile = Join-Path $run.temp 'mock.port'
        $mock = Start-Process $python -WindowStyle Hidden -PassThru -ArgumentList @(
            (Quote-Argument (Join-Path $run.skill 'fixtures\mock_copilot.py')),(Quote-Argument $portFile))
        for ($poll=0; $poll -lt 40 -and ![IO.File]::Exists($portFile); $poll++) {
            if ($mock.HasExited) { throw 'Loopback mock failed to start.' }
            Start-Sleep -Milliseconds 250
        }
        $endpoint = 'http://127.0.0.1:' + [IO.File]::ReadAllText($portFile)
        $env:PDF_KOSEI_VERIFY_ORIGIN = $endpoint
        $endpoint += '/'
    }
    $settings = @{
        server_ports=@($serverPort);cdp_port=$cdpPort;copilot_url=$endpoint;copilot_model=''
        browser_display_mode='offscreen';drop_open_report=$false;review_max_workers=1
        copilot_attach_mode='masked-text'
        request_timeout=$(if ($run.tier -eq 'fast') {20} else {155})
    }
    if ($run.tier -eq 'live') {
        $settings.review_engine = 'legacy'
        $settings.review_gap_pass = $false
    }
    $config = Join-Path $run.distribution '_app\config\settings.json'
    [IO.File]::WriteAllText($config,($settings | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
    . (Join-Path $run.distribution '_app\src\Paths.ps1')
    . (Join-Path $run.distribution '_app\src\CopilotClient.ps1')
    Set-KoseiRoot (Join-Path $run.distribution '_app')
    $folder = Join-Path $fixture '架空 & 100% (1)_en_校正結果'
    if ($run.tier -eq 'fast') {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Invoke-PackagedDrop $target '' 'standalone'
        $firstHash = Assert-Report $folder $target '' 'standalone'
        $lockedFile = Join-Path $folder '_data\指摘レポート.html'
        $lock = [IO.File]::Open($lockedFile,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        try { Invoke-PackagedDrop $target '' 'numbered' } finally { $lock.Dispose() }
        $numberedHash = Assert-Report ($folder + ' (2)') $target '' 'numbered'
        if ((Get-FileHash -LiteralPath $lockedFile).Hash -cne $firstHash) { throw 'Locked first report changed.' }
        $features.Add(@{id='F-01';name='配布版 Drop・英語単体・ロック中の連番保存';status='PASS'
            duration_ms=$timer.ElapsedMilliseconds;assertions_passed=12
            evidence_files=@('drive.log','standalone-ui.png','numbered-ui.png','standalone.json','numbered.json','standalone-responses.json','numbered-responses.json')
            output_sha256=@{'standalone.html'=$firstHash;'numbered.html'=$numberedHash}})
        $folder += ' (3)'
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Invoke-PackagedDrop $target $reference 'paired'
    # Keep the isolated browser warm across independent launcher invocations.
    # Each Drop must present a distinct page. Close before recording a pass.
    $script:edgeStarted = $false
    Close-RunEdge
    $pairedHash = Assert-Report $folder $target $reference 'paired'
    $features.Add(@{id='F-02';name='日英照合とレポート保存';status='PASS';duration_ms=$timer.ElapsedMilliseconds
        assertions_passed=8;evidence_files=@('drive.log','paired-ui.png','paired.json','paired-responses.json');output_sha256=@{'paired.html'=$pairedHash}})
    [IO.File]::WriteAllText((Join-Path $run.dir 'features.json'),(ConvertTo-Json -InputObject $features.ToArray() -Depth 12),[Text.UTF8Encoding]::new($false))
} catch {
    Write-Output ('[DRIVE_ASSERT_FAILED] ' + $_.Exception.Message)
    exit 30
} finally {
    if ($mock) {
        if (!$mock.HasExited) { $mock.Kill(); $mock.WaitForExit() }
        $mock.Dispose()
    }
    if ($script:edgeStarted) { Close-RunEdge }
}
exit 0
