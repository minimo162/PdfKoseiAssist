# Test-ServerSecurityAndLifecycle.ps1 — H2/H3/H4/M3/M5/L4 の実動作テスト（実ブラウザ不要）

$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('kosei-sec-life-' + [guid]::NewGuid().ToString('N'))
$testDataDir = Join-Path $testRoot 'data'
$previousDataDir = [Environment]::GetEnvironmentVariable('PDF_KOSEI_DATA_DIR')

function Assert-Eq {
    param($Expected, $Actual, [string]$Message)
    if ($Expected -ne $Actual) { throw ("{0} (expected={1}, actual={2})" -f $Message, $Expected, $Actual) }
}

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

function New-MockResponse {
    $stream = New-Object PSObject -Property @{ Text = ''; Bytes = [byte[]]@(); Closed = $false }
    $stream | Add-Member ScriptMethod Write {
        param([byte[]]$Buffer, [int]$Offset, [int]$Count)
        $slice = New-Object byte[] $Count
        [Array]::Copy($Buffer, $Offset, $slice, 0, $Count)
        $this.Bytes = $slice
        $this.Text = [Text.Encoding]::UTF8.GetString($slice)
    }
    $stream | Add-Member ScriptMethod Close { $this.Closed = $true }
    return [pscustomobject]@{
        StatusCode      = 0
        Headers         = @{}
        ContentType     = ''
        ContentLength64 = 0L
        OutputStream    = $stream
    }
}

function New-MockRequest {
    param(
        [Parameter(Mandatory=$true)][string]$Method,
        [Parameter(Mandatory=$true)][string]$Path,
        [hashtable]$Headers = @{},
        [string]$Body = '',
        [string]$RemoteIp = '127.0.0.1',
        [switch]$Chunked,
        [byte[]]$RawBytes = $null
    )
    $bytes = if ($null -ne $RawBytes) { $RawBytes } else { [Text.Encoding]::UTF8.GetBytes([string]$Body) }
    $input = New-Object IO.MemoryStream
    if ($bytes.Length -gt 0) { $input.Write($bytes, 0, $bytes.Length); $input.Position = 0 }
    $contentLength = if ($Chunked) { -1L } else { [int64]$bytes.Length }
    $hasEntityBody = ($bytes.Length -gt 0) -or [bool]$Chunked
    $ip = [Net.IPAddress]::Parse($RemoteIp)
    return [pscustomobject]@{
        HttpMethod      = $Method
        Headers         = $Headers
        RemoteEndPoint  = [Net.IPEndPoint]::new($ip, 54321)
        Url             = [Uri]('http://127.0.0.1:8098' + $Path)
        RawUrl          = $Path
        ContentLength64 = $contentLength
        HasEntityBody   = $hasEntityBody
        InputStream     = $input
        IsLocal         = [Net.IPAddress]::IsLoopback($ip)
    }
}

function Invoke-MockRoute {
    param(
        [Parameter(Mandatory=$true)][string]$Method,
        [Parameter(Mandatory=$true)][string]$Path,
        [hashtable]$Headers = @{},
        [string]$Body = '',
        [string]$RemoteIp = '127.0.0.1',
        [switch]$Chunked,
        [byte[]]$RawBytes = $null
    )
    $req = New-MockRequest -Method $Method -Path $Path -Headers $Headers -Body $Body -RemoteIp $RemoteIp -Chunked:$Chunked -RawBytes $RawBytes
    $res = New-MockResponse
    $ctx = [pscustomobject]@{ Request = $req; Response = $res }
    try {
        Invoke-KoseiRoute -Context $ctx -Settings $script:TestSettings -ServerState $script:TestServerState
        return [pscustomobject]@{
            StatusCode     = [int]$res.StatusCode
            Bytes          = $res.OutputStream.Bytes
            Body           = [string]$res.OutputStream.Text
            StreamPosition = [int64]$req.InputStream.Position
        }
    } finally {
        $req.InputStream.Dispose()
    }
}

function Get-FreeTcpPort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return ([Net.IPEndPoint]$listener.LocalEndpoint).Port }
    finally { $listener.Stop() }
}

function Start-MockHealthServer {
    param([int]$Port, [int]$StatusCode, [string]$JsonBody)
    $ps = [powershell]::Create()
    $ready = [hashtable]::Synchronized(@{ Started = $false; Error = ''; Hits = 0 })
    $null = $ps.AddScript({
        param($Port, $StatusCode, $JsonBody, $Ready)
        $l = [System.Net.HttpListener]::new()
        try {
            $l.Prefixes.Add("http://127.0.0.1:$Port/")
            $l.Start()
            $Ready.Started = $true
            $deadline = (Get-Date).AddSeconds(30)
            while ((Get-Date) -lt $deadline) {
                $t = $l.GetContextAsync()
                while (-not $t.Wait(150)) {
                    if ((Get-Date) -ge $deadline) { break }
                }
                if (-not $t.IsCompleted) { break }
                $ctx = $t.GetAwaiter().GetResult()
                $Ready.Hits = [int]$Ready.Hits + 1
                $bytes = [Text.Encoding]::UTF8.GetBytes($JsonBody)
                $ctx.Response.StatusCode = $StatusCode
                $ctx.Response.ContentType = 'application/json; charset=utf-8'
                $ctx.Response.ContentLength64 = $bytes.Length
                $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
                $ctx.Response.OutputStream.Close()
            }
        } catch {
            $Ready.Error = $_.Exception.Message
        } finally {
            try { $l.Stop(); $l.Close() } catch {}
        }
    }).AddArgument($Port).AddArgument($StatusCode).AddArgument($JsonBody).AddArgument($ready)
    $async = $ps.BeginInvoke()
    $deadline = (Get-Date).AddSeconds(5)
    while (-not $ready.Started -and [string]::IsNullOrEmpty($ready.Error) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 30
    }
    if (-not $ready.Started) {
        try { $ps.Stop() } catch {}
        try { $ps.Dispose() } catch {}
        throw ("Mock health server failed on port ${Port}: " + $ready.Error)
    }
    return [pscustomobject]@{ PowerShell = $ps; Async = $async; Ready = $ready; Port = $Port }
}

function Stop-MockHealthServer {
    param($Server)
    if ($null -eq $Server) { return }
    try { $Server.PowerShell.Stop() } catch {}
    try { $Server.PowerShell.Dispose() } catch {}
}

try {
    New-Item -ItemType Directory -Path $testDataDir -Force | Out-Null
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_DATA_DIR', $testDataDir)

    . (Join-Path $appRoot 'src\Paths.ps1')
    Set-KoseiRoot -Root $appRoot
    . (Join-Path $appRoot 'src\Settings.ps1')
    . (Join-Path $appRoot 'src\CopilotClient.ps1')
    . (Join-Path $appRoot 'src\ReviewJob.ps1')
    . (Join-Path $appRoot 'src\Server.ps1')

    $script:TestSettings = Get-KoseiDefaultSettings
    $script:TestServerState = [pscustomobject]@{
        Url = 'http://127.0.0.1:8098/'
        HasBrowserHeartbeat = $false
        LastHeartbeat = Get-Date
        CloseAt = $null
        CloseRequested = $false
        DeferredClose = $false
        DeferredCloseAt = $null
        ShouldStop = $false
        StartedAt = Get-Date
    }

    # Stub Copilot UI/Job execution so H2/H3 tests run without touching Edge.
    $script:OpenCopilotCalled = 0
    $script:StartedJobCount = 0
    function Start-KoseiOpenCopilotAsync { param($Settings) $script:OpenCopilotCalled++ }

    # =========================================================================
    # 1. H2: State-changing POST Origin / Host / Sec-Fetch-Site / Loopback guard
    # =========================================================================
    $sampleJobId = '0123456789abcdef0123456789abcdef'
    $mutationRoutes = @(
        @{ Path = '/api/pdf/session'; Body = 'invalid' },
        @{ Path = '/api/pdf/render'; Body = '{}' },
        @{ Path = '/api/review/jobs'; Body = '{"packets":[]}' },
        @{ Path = '/api/review/cancel'; Body = '{}' },
        @{ Path = '/api/review/recoverable/ack'; Body = '{}' },
        @{ Path = "/api/review/jobs/$sampleJobId/ack"; Body = '{}' },
        @{ Path = "/api/review/jobs/$sampleJobId/purge"; Body = '{}' },
        @{ Path = '/api/open-copilot'; Body = '' },
        @{ Path = '/api/show-copilot'; Body = '' },
        @{ Path = '/api/review/pass-stats'; Body = '{}' },
        @{ Path = '/__page-closed'; Body = '' },
        @{ Path = '/__heartbeat'; Body = '' }
    )

    foreach ($route in $mutationRoutes) {
        # 1a. External Origin -> 403
        foreach ($badOrigin in @('https://evil.example', 'http://127.0.0.1:9999', 'null', '')) {
            $r = Invoke-MockRoute -Method 'POST' -Path $route.Path -Body $route.Body -Headers @{ Host = '127.0.0.1:8098'; Origin = $badOrigin }
            Assert-Eq 403 $r.StatusCode ("H2 external Origin '$badOrigin' must be 403 on $($route.Path)")
        }
        # 1b. Invalid Host (DNS rebinding) -> 403
        foreach ($badHost in @('evil.example:8098', '127.0.0.1:9999', '')) {
            $r = Invoke-MockRoute -Method 'POST' -Path $route.Path -Body $route.Body -Headers @{ Host = $badHost; Origin = 'http://127.0.0.1:8098' }
            Assert-Eq 403 $r.StatusCode ("H2 bad Host '$badHost' must be 403 on $($route.Path)")
        }
        # 1c. Cross-site Sec-Fetch-Site -> 403
        foreach ($badSfs in @('cross-site', 'same-site')) {
            $r = Invoke-MockRoute -Method 'POST' -Path $route.Path -Body $route.Body -Headers @{ Host = '127.0.0.1:8098'; 'Sec-Fetch-Site' = $badSfs }
            Assert-Eq 403 $r.StatusCode ("H2 Sec-Fetch-Site '$badSfs' must be 403 on $($route.Path)")
        }
        # 1d. Non-loopback client -> 403
        $r = Invoke-MockRoute -Method 'POST' -Path $route.Path -Body $route.Body -RemoteIp '192.0.2.10' -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098' }
        Assert-Eq 403 $r.StatusCode ("H2 non-loopback IP must be 403 on $($route.Path)")
    }

    # 1e. Local client without Origin (e.g. PowerShell Invoke-RestMethod) -> ALLOWED on APIs, still 403 on /__shutdown
    $passStatBody = '{"job_id":"j1","packet_id":"p1","pass_id":"1","lens":"broad","status":"done","findings_new":0,"findings_exact_dup":0,"finding_groups":0,"pages_checked":1,"coverage":1,"elapsed_ms":10}'
    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/pass-stats' -Body $passStatBody -Headers @{ Host = '127.0.0.1:8098' }
    Assert-Eq 200 $r.StatusCode 'H2 local client without Origin should pass /api/review/pass-stats'

    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/cancel' -Body '{}' -Headers @{ Host = '127.0.0.1:8098' }
    Assert-Eq 404 $r.StatusCode 'H2 local client without Origin should reach /api/review/cancel handler (404 no active job, not 403)'

    $r = Invoke-MockRoute -Method 'POST' -Path '/api/open-copilot' -Headers @{ Host = '127.0.0.1:8098' }
    Assert-Eq 200 $r.StatusCode 'H2 local client without Origin should pass /api/open-copilot'

    $r = Invoke-MockRoute -Method 'POST' -Path '/__shutdown' -Body '{}' -Headers @{ Host = '127.0.0.1:8098' }
    Assert-Eq 403 $r.StatusCode 'H2 /__shutdown must still reject missing Origin'

    # 1f. Valid same-origin browser request (Host 127.0.0.1:8098 or localhost:8098, Origin match, Sec-Fetch-Site same-origin/none)
    foreach ($validHost in @('127.0.0.1:8098', 'localhost:8098')) {
        foreach ($validSfs in @('same-origin', 'none')) {
            $r = Invoke-MockRoute -Method 'POST' -Path '/api/show-copilot' -Headers @{ Host = $validHost; Origin = 'http://127.0.0.1:8098'; 'Sec-Fetch-Site' = $validSfs }
            Assert-Eq 200 $r.StatusCode ("H2 valid Host='$validHost' SFS='$validSfs' should pass /api/show-copilot")
        }
    }

    # 1g. /__health exposes app identifier for H4
    $r = Invoke-MockRoute -Method 'GET' -Path '/__health'
    Assert-Eq 200 $r.StatusCode 'GET /__health should return 200'
    $healthObj = $r.Body | ConvertFrom-Json
    Assert-True ($healthObj.ok -eq $true -and [string]$healthObj.app -eq 'pdf-kosei-assist') 'GET /__health must include ok=true and app=pdf-kosei-assist'

    # =========================================================================
    # 2. H3: POST /api/review/jobs does not block when warmup is 'preparing'
    # =========================================================================
    function Start-KoseiReviewJob {
        param($Settings, $Packets, $AttachMode, $TargetFileName, $TargetPageCount, $TargetPdfSha256, $RecoveryMetadata, $RecoveryChainId, $RecoveryParentJobId, $RecoveryAncestorJobIds)
        $script:StartedJobCount++
        return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    }
    Write-KoseiWarmupStatus -State 'preparing' -Detail 'Edge起動中'
    $stopWatch=[Diagnostics.Stopwatch]::StartNew()
    $r=Invoke-MockRoute -Method 'POST' -Path '/__shutdown' -Body '{}' -Headers @{Host='127.0.0.1:8098';Origin='http://127.0.0.1:8098'}
    Assert-Eq 200 $r.StatusCode 'shutdown during preparing'
    Assert-True ($script:TestServerState.ShouldStop -and $stopWatch.ElapsedMilliseconds -lt 5000) 'warmup must not block shutdown'
    $script:TestServerState.ShouldStop=$false
    $jobPayload = @{
        attach_mode = 'masked-text'
        packets = @(@{ packet_id = 'P001'; prompt = 'check this'; text = 'body text'; target_pages = @(1) })
    } | ConvertTo-Json -Depth 10 -Compress
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/jobs' -Body $jobPayload -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098'; 'Sec-Fetch-Site' = 'same-origin' }
    $sw.Stop()
    Assert-Eq 200 $r.StatusCode ('H3 POST /api/review/jobs during preparing should accept immediately: ' + $r.Body)
    Assert-True ($sw.ElapsedMilliseconds -lt 5000) ("H3 POST /api/review/jobs blocked for $($sw.ElapsedMilliseconds)ms during preparing")
    Assert-Eq 1 $script:StartedJobCount 'H3 Start-KoseiReviewJob should have been invoked'

    Write-KoseiWarmupStatus -State 'signin_required' -Detail 'sign in'
    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/jobs' -Body $jobPayload -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098' }
    Assert-Eq 428 $r.StatusCode 'H3 signin_required must still return 428 immediately'

    Write-KoseiWarmupStatus -State 'error' -Detail 'failed'
    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/jobs' -Body $jobPayload -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098' }
    Assert-Eq 503 $r.StatusCode 'H3 warmup error must still return 503 immediately'

    # =========================================================================
    # 3. M5: Chunked transfer body size limit returns 413 and aborts early
    # =========================================================================
    $oversizedBytes = New-Object byte[] (512 * 1024) # 512 KB (> 65536 limit)
    for ($i = 0; $i -lt $oversizedBytes.Length; $i++) { $oversizedBytes[$i] = 65 }

    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/pass-stats' -Chunked -RawBytes $oversizedBytes -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098' }
    Assert-Eq 413 $r.StatusCode 'M5 oversized chunked body on /api/review/pass-stats must return 413'
    Assert-True ($r.StreamPosition -le 131072) ("M5 stream read did not abort early (read=$($r.StreamPosition) bytes of 524288)")

    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/recoverable/ack' -Chunked -RawBytes $oversizedBytes -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098' }
    Assert-Eq 413 $r.StatusCode 'M5 oversized chunked body on /api/review/recoverable/ack must return 413'

    $r = Invoke-MockRoute -Method 'POST' -Path '/__shutdown' -Chunked -RawBytes $oversizedBytes -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098' }
    Assert-Eq 413 $r.StatusCode 'M5 oversized chunked body on /__shutdown must return 413'

    $r = Invoke-MockRoute -Method 'POST' -Path '/api/review/pass-stats' -Chunked -Body $passStatBody -Headers @{ Host = '127.0.0.1:8098'; Origin = 'http://127.0.0.1:8098' }
    Assert-Eq 200 $r.StatusCode 'M5 valid chunked body within limit must succeed'

    # =========================================================================
    # 4. L4: Static file serving uses strict whitelist
    # =========================================================================
    $headers = @{Host='127.0.0.1:8098';Origin='http://127.0.0.1:8098'}
    $binary = [IO.File]::ReadAllBytes((Join-Path $appRoot 'tools/fixtures/native-pdf/Stream.pdf'))
    $r = Invoke-MockRoute POST /api/pdf/session $headers -RawBytes $binary -Chunked
    Assert-Eq 200 $r.StatusCode $r.Body
    $info = $r.Body | ConvertFrom-Json
    Assert-Eq 90 $info.pages[0].rotation 'PDF rotation'
    Assert-Eq 792 $info.pages[0].widthPt 'PDF width in points'
    Assert-Eq 612 $info.pages[0].heightPt 'PDF height in points'
    foreach ($format in 'png','jpeg','jpg') {
        $body = @{sha256=$info.sha256;pageNumber=1;destinationWidth=100;format=$format} | ConvertTo-Json
        $r = Invoke-MockRoute POST /api/pdf/render $headers $body
        Assert-Eq 200 $r.StatusCode 'PDF render'
        $magic = if ($format -eq 'png') { '89-50-4E-47' } else { 'FF-D8-FF' }
        Assert-True ([BitConverter]::ToString($r.Bytes,0,4).StartsWith($magic)) 'PDF image header'
    }
    $invalid = @{sha256=$info.sha256;pageNumber=2} | ConvertTo-Json
    Assert-Eq 400 (Invoke-MockRoute POST /api/pdf/render $headers $invalid).StatusCode 'invalid page'
    Assert-Eq 422 (Invoke-MockRoute POST /api/pdf/session $headers 'bad').StatusCode 'unreadable PDF'
    Assert-Eq 400 (Invoke-MockRoute POST /api/pdf/session $headers).StatusCode 'empty PDF'
    $badHash = $headers + @{'X-Pdf-Sha256'='0'*64}
    Assert-Eq 400 (Invoke-MockRoute POST /api/pdf/session $badHash -RawBytes $binary).StatusCode 'PDF hash mismatch'
    Clear-KoseiPdfSessions
    Assert-Eq 404 (Invoke-MockRoute POST /api/pdf/render $headers $body).StatusCode 'session cleared'

    $allowedStaticPaths = @(
        '/',
        '/index.html',
        '/VERSION',
        '/js/review-merge.mjs',
        '/js/review-merge.mjs?v=78',
        '/js/native-pdf.mjs'
    )
    foreach ($p in $allowedStaticPaths) {
        $resolved = Resolve-KoseiStaticPath -UrlPath $p
        Assert-True (-not [string]::IsNullOrWhiteSpace($resolved)) ("L4 allowed static path was rejected: $p")
        $r = Invoke-MockRoute -Method 'GET' -Path ($p.Split('?')[0])
        Assert-Eq 200 $r.StatusCode ("L4 allowed static path failed GET 200: $p")
    }
    foreach ($bp in @('/docs/benchmarks/fixtures/aoi-long_en_TARGET.pdf', '/docs/benchmarks/real/sample.pdf')) {
        $resolved = Resolve-KoseiStaticPath -UrlPath $bp
        Assert-True (-not [string]::IsNullOrWhiteSpace($resolved)) ("L4 dev benchmark PDF path should be allowed: $bp")
    }

    $blockedStaticPaths = @(
        '/Start-KoseiAssist.ps1',
        '/Launch-KoseiAssist.ps1',
        '/Setup-KoseiAssist.ps1',
        '/Start-DropReview.ps1',
        '/debug-start-visible-console.cmd',
        '/README.txt',
        '/.gitignore',
        '/docs/COMPLEX_LAYOUT_SPEC.md',
        '/docs/benchmarks/README.md',
        '/docs/benchmarks/runs/raw/sample.json',
        '/src/Server.ps1',
        '/config/settings.template.json',
        '/tools/Test-Launcher.ps1',
        '/js/../Start-KoseiAssist.ps1',
        '/js/..%2fStart-KoseiAssist.ps1',
        '/pdfjs/build/pdf.min.mjs',
        '/pdflib/pdf-lib.esm.min.js',
        '/pdfjs/LICENSE'
    )
    foreach ($p in $blockedStaticPaths) {
        $resolved = Resolve-KoseiStaticPath -UrlPath $p
        Assert-True ($null -eq $resolved) ("L4 blocked static path was resolved: $p -> $resolved")
        $r = Invoke-MockRoute -Method 'GET' -Path $p
        Assert-Eq 403 $r.StatusCode ("L4 blocked static path did not return 403: $p")
    }

    # =========================================================================
    # 5. M3: Expired-lease worker catch must not overwrite shared $Packet
    # =========================================================================
    $m3Packet = [hashtable]::Synchronized(@{
        packet_id    = 'P_M3'
        prompt_path  = (Join-Path $testRoot 'nonexistent-prompt.txt')
        prompt_sha256 = '0' * 64
        text_path    = ''
        text_sha256  = ''
        pdf_path     = ''
        pdf_sha256   = ''
        status       = 'done'
        error        = ''
        completed_at = '2026-01-01T00:00:00'
    })
    $m3State = [hashtable]::Synchronized(@{
        id = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        attach_mode = 'masked-text'
        packets_done = 1
        error = ''
        needs_user_visibility = $false
        input_retained_for_resume = $false
        per_packet = @($m3Packet)
    })
    $m3Fatal = Invoke-KoseiPacket -Packet $m3Packet -State $m3State -Settings $script:TestSettings -ReviewFlags ([pscustomobject]@{}) -AnswersDir $testRoot -PacketIndex 0 -Touch {} -CanCommit { $false }
    Assert-True $m3Fatal 'M3 expired-lease worker should return fatal=true to exit loop'
    Assert-Eq 'done' ([string]$m3Packet.status) 'M3 expired-lease catch must not overwrite Packet.status'
    Assert-Eq '' ([string]$m3Packet.error) 'M3 expired-lease catch must not overwrite Packet.error'
    Assert-Eq 1 ([int]$m3State.packets_done) 'M3 expired-lease catch must not increment State.packets_done'
    Assert-Eq '' ([string]$m3State.error) 'M3 expired-lease catch must not overwrite State.error'

    # =========================================================================
    # 6. H4: Start-KoseiAssist.ps1 double launch preserves active files & verifies /__health JSON
    # =========================================================================
    $fakeAppRoot = Join-Path $testRoot 'fake-app'
    $fakeConfigDir = Join-Path $fakeAppRoot 'config'
    $fakeSrcDir = Join-Path $fakeAppRoot 'src'
    $fakeDataDir = Join-Path $testRoot 'fake-data'
    New-Item -ItemType Directory -Path $fakeConfigDir, $fakeSrcDir, (Join-Path $fakeDataDir 'runtime'), (Join-Path $fakeDataDir 'uploads\job-active'), (Join-Path $fakeDataDir 'jobs'), (Join-Path $fakeDataDir 'logs') -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $appRoot 'Start-KoseiAssist.ps1') -Destination $fakeAppRoot
    Copy-Item -LiteralPath (Join-Path $appRoot 'VERSION') -Destination $fakeAppRoot
    Copy-Item -Path (Join-Path $appRoot 'src\*.ps1') -Destination $fakeSrcDir
    Copy-Item -LiteralPath (Join-Path $appRoot 'copilot-bridge') -Destination $fakeAppRoot -Recurse

    $portOther404 = Get-FreeTcpPort
    $portOther200 = Get-FreeTcpPort
    $portReal = Get-FreeTcpPort
    $version = [IO.File]::ReadAllText((Join-Path $appRoot 'VERSION'), [Text.Encoding]::UTF8).Trim()

    $settingsJson = (@{ server_ports = @($portOther404, $portOther200, $portReal); retention_days = 0 } | ConvertTo-Json -Compress)
    [IO.File]::WriteAllText((Join-Path $fakeConfigDir 'settings.json'), $settingsJson, (New-Object Text.UTF8Encoding($false)))

    # Pre-seed active runtime/upload/job files with old timestamps so retention sweep would delete them if it ran!
    $sentinelUrl = Join-Path $fakeDataDir 'runtime\local-app.url'
    $sentinelUpload = Join-Path $fakeDataDir 'uploads\job-active\keep.txt'
    $sentinelJob = Join-Path $fakeDataDir 'jobs\cccccccccccccccccccccccccccccccc.json'
    [IO.File]::WriteAllText($sentinelUrl, "http://127.0.0.1:$portReal/", (New-Object Text.UTF8Encoding($false)))
    [IO.File]::WriteAllText($sentinelUpload, 'active-upload', (New-Object Text.UTF8Encoding($false)))
    [IO.File]::WriteAllText($sentinelJob, '{"corrupt-if-swept":true}', (New-Object Text.UTF8Encoding($false)))
    $oldTime = (Get-Date).AddDays(-30)
    [IO.File]::SetLastWriteTime($sentinelUpload, $oldTime)
    [IO.File]::SetLastWriteTime($sentinelJob, $oldTime)

    $srv404 = $null; $srvOther = $null; $srvReal = $null
    try {
        $srv404 = Start-MockHealthServer -Port $portOther404 -StatusCode 404 -JsonBody '{"error":"not found"}'
        $srvOther = Start-MockHealthServer -Port $portOther200 -StatusCode 200 -JsonBody '{"ok":true,"app":"other-app"}'
        $srvReal = Start-MockHealthServer -Port $portReal -StatusCode 200 -JsonBody ("{`"ok`":true,`"app`":`"pdf-kosei-assist`",`"version`":`"$version`"}")

        $psi = New-Object Diagnostics.ProcessStartInfo
        $psi.FileName = (Get-Process -Id $PID).Path
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.EnvironmentVariables['PDF_KOSEI_DATA_DIR'] = $fakeDataDir
        $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $fakeAppRoot 'Start-KoseiAssist.ps1') + '" -NoBrowser -NoWarmup'
        $proc = [Diagnostics.Process]::Start($psi)
        $exited = $proc.WaitForExit(30000)
        if (-not $exited) {
            try { $proc.Kill() } catch {}
            throw 'H4 Start-KoseiAssist.ps1 did not exit when existing server was running'
        }
        Assert-Eq 0 $proc.ExitCode ('H4 Start-KoseiAssist.ps1 exit code was non-zero: ' + $proc.StandardError.ReadToEnd())
        Assert-True (Test-Path -LiteralPath $sentinelUrl -PathType Leaf) 'H4 double launch deleted runtime/local-app.url'
        Assert-True (Test-Path -LiteralPath $sentinelUpload -PathType Leaf) 'H4 double launch ran retention sweep and deleted active upload'
        Assert-True (Test-Path -LiteralPath $sentinelJob -PathType Leaf) 'H4 double launch ran job recovery and deleted active job journal'
        $startupLogText = [IO.File]::ReadAllText((Join-Path $fakeDataDir 'logs\startup-log.txt'), [Text.Encoding]::UTF8)
        Assert-True ($startupLogText.Contains("already running: http://127.0.0.1:$portReal/")) ('H4 did not skip unrelated 404/other-app servers to detect real server. log=' + $startupLogText)
        Assert-True ($srv404.Ready.Hits -ge 1 -and $srvOther.Ready.Hits -ge 1 -and $srvReal.Ready.Hits -ge 1) 'H4 expected probe to inspect ports in order and skip non-matching apps'
    } finally {
        Stop-MockHealthServer $srv404
        Stop-MockHealthServer $srvOther
        Stop-MockHealthServer $srvReal
    }

    Write-Output 'Test-ServerSecurityAndLifecycle: PASS'
    exit 0
} catch {
    Write-Error ('Test-ServerSecurityAndLifecycle: FAIL — ' + $_.Exception.Message)
    exit 1
} finally {
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_DATA_DIR', $previousDataDir)
    if (Test-Path -LiteralPath $testRoot) {
        for ($i = 0; $i -lt 10; $i++) {
            try { Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction Stop; break }
            catch { Start-Sleep -Milliseconds 150 }
        }
    }
}
